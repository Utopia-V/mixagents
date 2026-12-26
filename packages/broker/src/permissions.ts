import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { resolveWorkspace, validateWorkspace } from "./config.js";
import { BrokerError } from "./errors.js";
import type { HostPermissions } from "./types.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The provider client must retain its network connection and private CODEX_HOME.
// Use App Server's native sandbox for the worker tools. Only accept exact
// built-in profiles we can express there. Never discard a custom deny rule.
function managedRoots(profile: Record<string, unknown>): string[] | undefined {
  if (
    Object.keys(profile).length !== 3 ||
    profile.type !== "managed" ||
    profile.network !== "restricted" ||
    !record(profile.file_system) ||
    Object.keys(profile.file_system).length !== 2 ||
    profile.file_system.type !== "restricted" ||
    !Array.isArray(profile.file_system.entries)
  ) {
    return;
  }
  const entries = profile.file_system.entries;
  const special = (kind: string) => ({ type: "special", value: { kind } });
  const absolute = (name: string) => ({ type: "path", path: name });
  if (
    entries.length === 0 ||
    !isDeepStrictEqual(entries[0], { path: special("root"), access: "read" })
  ) {
    return;
  }

  const roots: string[] = [];
  const rootSet = new Set<string>();
  let hasSlashTmp = false;
  let hasTmpdir = false;
  const protectedSeen = new Set<string>();

  for (let i = 1; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!record(entry)) return;
    if (isDeepStrictEqual(entry, { path: special("slash_tmp"), access: "write" })) {
      hasSlashTmp = true;
      continue;
    }
    if (isDeepStrictEqual(entry, { path: special("tmpdir"), access: "write" })) {
      hasTmpdir = true;
      continue;
    }
    const entryPath = record(entry.path) ? entry.path.path : undefined;
    if (
      typeof entryPath === "string" &&
      path.isAbsolute(entryPath) &&
      isDeepStrictEqual(entry, { path: absolute(entryPath), access: "write" })
    ) {
      if (!rootSet.has(entryPath)) {
        rootSet.add(entryPath);
        roots.push(entryPath);
      }
      continue;
    }
    if (
      typeof entryPath === "string" &&
      path.isAbsolute(entryPath) &&
      isDeepStrictEqual(entry, {
        path: absolute(entryPath),
        access: "read",
        missing_path_behavior: "skip",
      })
    ) {
      protectedSeen.add(entryPath);
      continue;
    }
    return;
  }

  if (roots.length === 0) {
    return !hasSlashTmp && !hasTmpdir && protectedSeen.size === 0 ? [] : undefined;
  }
  if (!hasSlashTmp || !hasTmpdir) return;

  const expectedProtected = new Set<string>();
  for (const dir of [".git", ".agents", ".codex", ".aws"]) {
    for (const root of roots) {
      expectedProtected.add(path.join(root, dir));
    }
  }
  if (protectedSeen.size !== expectedProtected.size) return;
  for (const expectedPath of expectedProtected) {
    if (!protectedSeen.has(expectedPath)) return;
  }
  return roots;
}

const stateFields = new Set([
  "permissionProfile", "sandboxCwd", "codexLinuxSandboxExe", "useLegacyLandlock", "useMxc",
]);

/** The client supplies _meta on every tools/call, including follow-ups. */
export function hostPermissions(meta: unknown): HostPermissions | undefined {
  if (!record(meta) || typeof meta.threadId !== "string" || !meta.threadId) return;
  const state = meta["codex/sandbox-state"] ?? meta["codex/sandbox-state-meta"];
  const launcher = meta["codex/sandbox-launcher"];
  if (
    !record(launcher) ||
    typeof launcher.codexExecutable !== "string" ||
    !path.isAbsolute(launcher.codexExecutable) ||
    !record(state) ||
    !record(state.permissionProfile) ||
    typeof state.sandboxCwd !== "string" ||
    !state.sandboxCwd.startsWith("file:") ||
    Object.keys(state).some((key) => !stateFields.has(key)) ||
    (meta["codex/sandbox-state-meta"] !== undefined &&
      !isDeepStrictEqual(meta["codex/sandbox-state-meta"], state))
  ) return;

  // Bind the original state, launcher and calling thread, not only the inferred
  // mode. Store a digest so unrelated host metadata never enters worker prompts.
  const binding = createHash("sha256")
    .update(JSON.stringify([meta.threadId, launcher, state])).digest("hex");
  if (isDeepStrictEqual(state.permissionProfile, { type: "disabled" })) {
    return { binding, access: "danger-full-access", workspaceRoots: [] };
  }
  const workspaceRoots = managedRoots(state.permissionProfile);
  if (!workspaceRoots) return;
  return { binding, access: workspaceRoots.length ? "workspace-write" : "read-only", workspaceRoots };
}

export async function inheritedWorkspace(input: string, host: HostPermissions) {
  // Both the built-in read-only profile and disabled sandbox allow global reads.
  if (!host.workspaceRoots.length) return resolveWorkspace(input);
  try {
    return await validateWorkspace(input, host.workspaceRoots, []);
  } catch (error) {
    if (error instanceof BrokerError && error.code === "invalid_workspace") throw error;
    // Never let a missing root or an out-of-scope cwd reach the approval path.
    throw new BrokerError("access_denied", "Workspace outside the calling session's writable roots");
  }
}
