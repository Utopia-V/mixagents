import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { parseConfig, parseConfigDraft, requireRoute } from "../config.js";
import { BrokerError } from "../errors.js";
import type { BrokerConfig, RouteConfig } from "../types.js";

export interface RouteDraft {
  id: string;
  description: string;
  provider: string;
  providerName: string;
  model: string;
  baseUrl: string;
  envKey: string;
  reasoningEffort: string;
  maxAccess: string;
  contextWindow: string;
  tags: string;
}

export function draftFor(route?: RouteConfig): RouteDraft {
  return {
    id: route?.id ?? "",
    description: route?.description ?? "",
    provider: route?.provider ?? "",
    providerName: route?.providerName ?? "",
    model: route?.model ?? "",
    baseUrl: route?.baseUrl ?? "",
    envKey: route?.envKey ?? "",
    reasoningEffort: route?.reasoningEffort ?? "",
    maxAccess: route?.maxAccess ?? "read-only",
    contextWindow: route?.contextWindow?.toString() ?? "",
    tags: route?.tags.join(", ") ?? "",
  };
}

type Document = {
  routes: Record<string, Record<string, unknown>>;
  defaultRoute?: string;
};

function isEmptyObject(value: unknown): boolean {
  return (
    value !== null && typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length
  );
}

async function read(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) {
      throw new BrokerError("invalid_config", "Expected a regular configuration file");
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export class RouteStore {
  private constructor(
    private readonly environment: NodeJS.ProcessEnv,
    private source: string | undefined,
    private document: Document,
    private current: BrokerConfig,
  ) {}

  static async open(path: string, environment = process.env): Promise<RouteStore> {
    path = resolve(path);
    const source = await read(path);
    try {
      const document = source?.trim() ? JSON.parse(source) : {};
      if (isEmptyObject(document)) {
        document.routes = {};
      }
      const config = parseConfigDraft(document, path, environment);
      return new RouteStore(environment, source, document, config);
    } catch {
      // JSON.parse and parseConfig can include fragments of the input in errors.
      throw new BrokerError(
        "invalid_config",
        "Invalid broker configuration. Check the JSON and route settings.",
      );
    }
  }

  get config(): BrokerConfig {
    return this.current;
  }

  async assertUnchanged(expected = this.source) {
    if ((await read(this.current.path)) !== expected) {
      throw new BrokerError("config_changed", "Configuration changed on disk. Reopen the console.");
    }
  }

  // Serialize key and route changes across console processes. Check the file
  // inside this lock before consulting any key bindings.
  async withLock(change: () => Promise<void>) {
    const { path } = this.current;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const lock = path + ".lock";
    const file = await open(lock, "wx", 0o600).catch((error) => {
      if (error.code === "EEXIST") throw new BrokerError("config_changed", "Configuration is busy");
      throw error;
    });
    try {
      await this.assertUnchanged();
      await change();
    } finally {
      await file.close();
      await unlink(lock);
    }
  }

  async save(draft: RouteDraft, originalId?: string, copy = false): Promise<void> {
    const id = draft.id.trim();
    const previous = originalId === undefined ? undefined : requireRoute(this.current, originalId);
    const routes = { ...this.document.routes };
    if ((copy || id !== originalId) && Object.hasOwn(routes, id)) {
      throw new BrokerError("duplicate_route", "Route ID already exists");
    }
    const baseUrl = draft.baseUrl.trim();
    if (/[?#]/.test(baseUrl)) {
      throw new BrokerError("invalid_config", "baseUrl must not include a query or fragment");
    }
    const original = previous && routes[previous.id];
    if (previous && Object.keys(original?.envHttpHeaders ?? {}).length && previous.baseUrl !== baseUrl) {
      throw new BrokerError(
        "invalid_config",
        "Review envHttpHeaders in the configuration file before changing baseUrl",
      );
    }
    const context = draft.contextWindow.trim();
    if (context && !/^\d+$/.test(context)) {
      throw new BrokerError("invalid_config", "contextWindow must be a positive integer");
    }
    if (!copy && previous && previous.id !== id) delete routes[previous.id];
    // Allowlist editable fields. Header aliases and extension fields stay in the raw document.
    const route = {
      ...original,
      description: draft.description.trim(),
      provider: draft.provider.trim(),
      providerName: draft.providerName.trim() || undefined,
      model: draft.model.trim(),
      baseUrl,
      envKey: draft.envKey.trim() || undefined,
      reasoningEffort: draft.reasoningEffort.trim() || undefined,
      maxAccess: draft.maxAccess.trim() || "read-only",
      contextWindow: context ? Number(context) : undefined,
      tags:
        previous && draft.tags === previous.tags.join(", ")
          ? original?.tags
          : draft.tags
              .split(",")
              .map((tag) => tag.trim())
              .filter(Boolean),
    };
    const next = { ...this.document, routes: { ...routes, [id]: route } };
    if (
      !this.current.routes.length ||
      (!copy && previous && this.current.defaultRoute === previous.id)
    ) {
      next.defaultRoute = id;
    }
    await this.commit(next);
  }

  async remove(id: string): Promise<void> {
    requireRoute(this.current, id);
    const next = { ...this.document, routes: { ...this.document.routes } };
    delete next.routes[id];
    if (this.current.defaultRoute === id) delete next.defaultRoute;
    await this.commit(next);
  }

  async setDefault(id: string): Promise<void> {
    requireRoute(this.current, id);
    await this.commit({ ...this.document, defaultRoute: id });
  }

  private async commit(next: Document): Promise<void> {
    const { path } = this.current;
    const expected = this.source;
    let config: BrokerConfig;
    try {
      config = parseConfig(next, path, this.environment);
    } catch (error) {
      if (error instanceof BrokerError && error.message.startsWith("route id ")) {
        throw new BrokerError("invalid_config", "Invalid route ID");
      }
      throw error;
    }
    const text = JSON.stringify(next, null, 2) + "\n";
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // An exclusive sibling serializes console writers and permits atomic replacement.
    const temporary = path + ".tmp";
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await this.assertUnchanged(expected);
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary);
      throw error;
    }
    this.current = config;
    this.source = text;
    this.document = next;
  }
}
