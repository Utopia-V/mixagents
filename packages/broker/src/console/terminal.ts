import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  filteredChildEnvironment,
  renderRuntimeConfig,
  runtimeIdFor,
  RuntimeManager,
} from "../app-server.js";
import {
  materializeCredentialEnvironment,
  requireAccess,
  requireRoute,
  resolveWorkspace,
  validateWorkspace,
} from "../config.js";
import { BrokerError } from "../errors.js";
import type { BrokerConfig } from "../types.js";
import type { CredentialStore } from "./index.js";
import type { Session } from "./sessions.js";

const run = promisify(execFile);

function unavailable() {
  return new BrokerError("terminal_unavailable", "Cannot open Codex in a new terminal.");
}

async function resumeHelp(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await run(command, ["resume", "--help"], {
      env,
      windowsHide: true,
      timeout: 8_000,
    });
    return stdout;
  } catch {
    throw unavailable();
  }
}

async function workspace(config: BrokerConfig, session: Session) {
  if (session.cwd && !path.isAbsolute(session.cwd)) {
    throw new BrokerError("workspace_unavailable", "Invalid original workspace.");
  }
  const fallback = path.join(config.dataDir, "resume-workspace");
  if (session.cwd && path.relative(fallback, session.cwd) !== "") {
    const info = await stat(session.cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info?.isDirectory()) {
      const cwd = config.workspaceRoots.length
        ? await validateWorkspace(session.cwd, config.workspaceRoots, [])
        : await resolveWorkspace(session.cwd);
      return { cwd, access: session.access };
    }
  }
  // A temporary project may have been removed. Never recreate it or grant
  // writes elsewhere, even if a later resume records the fallback as cwd.
  await mkdir(fallback, { recursive: true, mode: 0o700 });
  if (!(await lstat(fallback)).isDirectory() || (await readdir(fallback)).length) {
    throw new BrokerError("workspace_unavailable", "Cannot safely open a temporary workspace.");
  }
  return { cwd: fallback, access: "read-only" };
}

// Codex appends UI preferences and project trust to the shared runtime home.
// Compare every Broker-owned byte first, then consume only known two-line
// entries. Never edit the live config or skip an entire TOML section.
function matchesRuntimeConfig(text: string, expected: string): boolean {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith(expected)) return false;
  const lines = normalized.slice(expected.length).split("\n").filter(Boolean);
  if (lines.length % 2) return false;
  let seenTui = false;
  const projects = new Set<string>();
  for (let i = 0; i < lines.length; i += 2) {
    const header = lines[i]!;
    const setting = lines[i + 1]!;
    if (header === "[tui]") {
      if (seenTui || !/^screen_reader_detection_done = (true|false)$/.test(setting)) return false;
      seenTui = true;
      continue;
    }
    const project = /^\[projects\.(?:'([^']+)'|"((?:[^"\\]|\\["\\])+)")\]$/.exec(header);
    const dir = project?.[1] ?? project?.[2]?.replace(/\\(["\\])/g, "$1");
    if (
      !dir ||
      !path.isAbsolute(dir) ||
      /\p{Cc}/u.test(dir) ||
      projects.has(dir) ||
      !/^trust_level = "(trusted|untrusted)"$/.test(setting)
    ) {
      return false;
    }
    projects.add(dir);
  }
  return true;
}

// A standalone CLI has no parent session. Only fixed sandbox policies
// can authorize writes here, both at creation and at the time of resume.
function fixedPolicy(policy: string): boolean {
  return policy === "read-only" || policy === "workspace-write";
}

// Only accept a session selected by the server from its own fresh listing.
// Reading the metadata does not start a worker or rewrite the runtime home.
export async function buildResume(
  config: BrokerConfig,
  session: Session,
  credentials?: CredentialStore,
  environment = process.env,
  help = resumeHelp,
) {
  if (session.status === "unknown" || session.status === "not_found") {
    throw new BrokerError("session_unavailable", "Cannot determine session status.");
  }
  const route = requireRoute(config, session.route);
  const manager = new RuntimeManager(config.dataDir, config.codexBin, environment, undefined, "observer");
  const { runtime, threadId } = await manager.forAgent(session.agentId);
  const { directory, process: spec } = runtime.spec;
  const viewOnly = !fixedPolicy(route.maxAccess) || !fixedPolicy(runtime.route.maxAccess);
  if (!viewOnly) requireAccess(route, session.access);
  // forAgent already authenticated the stored runtime ID against its complete
  // metadata. Compare the two route configurations at the same access level.
  const configText = await readFile(path.join(directory, "config.toml"), "utf8");
  if (
    runtime.access !== session.access ||
    runtimeIdFor(runtime.route, runtime.access) !== runtimeIdFor(route, runtime.access) ||
    session.provider !== route.provider ||
    session.model !== route.model ||
    !matchesRuntimeConfig(configText, renderRuntimeConfig(runtime.route))
  ) {
    throw new BrokerError("runtime_changed", "Session no longer matches its configured route.");
  }
  const target = await workspace(config, session);
  const command = spec.command.includes(path.sep) ? path.resolve(spec.command) : spec.command;
  const native = path.isAbsolute(command) && path.extname(command).toLowerCase() === ".exe";
  if (spec.launcher || (process.platform === "win32" && !native)) {
    throw new BrokerError("terminal_unavailable", "Configure the full path to codex.exe.");
  }
  const flags = await help(command, filteredChildEnvironment(route, directory, environment, true));
  const args = [
    "resume",
    ...(/(?:^|\s)--no-daemon\b/.test(flags) ? ["--no-daemon"] : []),
    "--no-alt-screen",
    "--cd",
    target.cwd,
    "--sandbox",
    viewOnly ? "read-only" : target.access,
    ...(viewOnly ? ["--ask-for-approval", "never"] : []),
    "--model",
    route.model,
    "-c",
    "model_provider=" + JSON.stringify(route.provider),
    threadId,
  ];

  // Resolve only the chosen route's aliases, after checking its endpoint.
  // Never include a credential store's diagnostics in the HTTP response.
  try {
    const managed = await credentials?.environment?.({ routes: { [route.id]: route } });
    const source = materializeCredentialEnvironment(environment);
    const keys = [...Object.values(route.envHttpHeaders), ...(route.envKey ? [route.envKey] : [])];
    const env = filteredChildEnvironment(route, directory, environment);
    for (const name of keys) {
      const value = managed?.[name] ?? source[name] ?? env[name];
      if (!value || /^(CODEX_HOME|MIXAGENTS_(BROKER_CREDENTIALS_JSON|EXE|ARGS))$/i.test(name)) {
        throw new Error();
      }
      env[name] = value;
    }
    return { command, args, cwd: target.cwd, env };
  } catch {
    throw new BrokerError("credential_unavailable", "Check the credentials for this route.");
  }
}

// Start-Process takes a single Windows command line. Escape for native argv
// parsing, including backslashes immediately before quotes and at the end.
export function windowsArgument(value: string): string {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

// libuv's detached flag sets DETACHED_PROCESS on Windows. Use a hidden,
// short-lived launcher so Codex gets a new console with real TTY handles.
// No session data is interpolated into the PowerShell program.
const launch = [
  "$ErrorActionPreference = 'Stop'",
  "$exe = $env:MIXAGENTS_EXE",
  "$argv = $env:MIXAGENTS_ARGS",
  "$env:MIXAGENTS_EXE = $env:MIXAGENTS_ARGS = $null",
  "Start-Process -FilePath $exe -ArgumentList $argv -WorkingDirectory ([Environment]::CurrentDirectory) -WindowStyle Normal",
].join("; ");

export async function openSession(
  config: BrokerConfig,
  session: Session,
  credentials?: CredentialStore,
  environment = process.env,
): Promise<void> {
  const { command, args, cwd, env } = await buildResume(config, session, credentials, environment);
  if (process.platform === "win32") {
    if (!env.SystemRoot) throw unavailable();
    const shell = path.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    env.MIXAGENTS_EXE = command;
    env.MIXAGENTS_ARGS = args.map(windowsArgument).join(" ");
    try {
      await run(shell, ["-NoProfile", "-NonInteractive", "-Command", launch], {
        cwd,
        env,
        windowsHide: true,
        timeout: 12_000,
      });
    } catch {
      throw unavailable();
    }
    return;
  }

  // A direct -e executable preserves argv and the private environment.
  // Terminal.app's "do script" would put a shell command in user history.
  const candidates =
    process.platform === "darwin"
      ? ["/Applications/Alacritty.app/Contents/MacOS/alacritty"]
      : ["/usr/bin/alacritty", "/usr/bin/xterm"];
  const terminal = candidates.find((file) => existsSync(file));
  if (!terminal) throw unavailable();
  for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]) {
    if (environment[name]) env[name] = environment[name];
  }
  if (process.platform !== "darwin" && !env.DISPLAY && (!env.WAYLAND_DISPLAY || terminal.endsWith("xterm"))) {
    throw unavailable();
  }
  try {
    const child = spawn(terminal, ["-e", command, ...args], {
      cwd,
      env,
      detached: true,
      stdio: "ignore",
    });
    await once(child, "spawn");
    child.unref();
  } catch {
    throw unavailable();
  }
}
