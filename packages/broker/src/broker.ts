import type { EventEmitter } from "node:events";
import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { RuntimeManager, runtimeIdFor, type AppServerRuntime } from "./app-server.js";
import {
  defaultConfigPath,
  defaultCredentialsPath,
  loadConfig,
  loadCredentialEnvironment,
  requireAccess,
  requireRoute,
  resolveWorkspace,
  routeView,
  validateWorkspace,
} from "./config.js";
import { BrokerError } from "./errors.js";
import { resolveInteraction, type Elicitor } from "./interactions.js";
import { inheritedWorkspace } from "./permissions.js";
import type {
  AgentSnapshot,
  BrokerConfig,
  HostPermissions,
  ProcessSpec,
  RouteView,
  WaitResult,
} from "./types.js";

interface BrokerOptions {
  configPath?: string;
  environment?: NodeJS.ProcessEnv;
  processOverride?: ProcessSpec;
}

interface WaitTarget {
  runtime: Awaited<ReturnType<RuntimeManager["forAgent"]>>["runtime"];
  threadId: string;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BrokerError("invalid_input", `${label} must be a non-empty string`);
  }
  return value;
}

const MAX_WAIT_MS = 120_000;

function waitTimeout(value: unknown): number {
  if (value === undefined) {
    return 30_000;
  }
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new BrokerError("invalid_input", "timeoutMs must be a non-negative integer");
  }
  if ((value as number) > MAX_WAIT_MS) {
    throw new BrokerError("invalid_input", `timeoutMs must be at most ${MAX_WAIT_MS}`);
  }
  return value as number;
}

// Another process's App Server sends this one no notifications, so a wait on
// a thread owned elsewhere re-reads it on this interval.
const FOREIGN_POLL_INTERVAL_MS = 500;
const LIST_READ_CONCURRENCY = 8;

function isTerminalStatus(status: AgentSnapshot["status"]): boolean {
  return status !== "running" && status !== "starting";
}

async function waitForRuntimeUpdate(
  runtimes: Array<EventEmitter & { revision: number }>,
  baselines: Map<EventEmitter & { revision: number }, number>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<"update" | "timeout" | "aborted"> {
  if (timeoutMs <= 0) {
    return "timeout";
  }
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: "update" | "timeout" | "aborted") => {
      for (const runtime of runtimes) {
        runtime.off("update", onUpdate);
      }
      signal?.removeEventListener("abort", onAbort);
      if (timer) {
        clearTimeout(timer);
      }
      resolve(outcome);
    };
    const onUpdate = () => finish("update");
    const onAbort = () => finish("aborted");
    for (const runtime of runtimes) {
      runtime.once("update", onUpdate);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (runtimes.some((runtime) => runtime.revision !== baselines.get(runtime))) {
      finish("update");
      return;
    }
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref();
  });
}

async function fileSignature(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.mode}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "missing" : `error:${code ?? "unknown"}`;
  }
}

async function configFingerprint(
  configPath: string,
  baseEnvironment: NodeJS.ProcessEnv,
): Promise<string> {
  const credentials = defaultCredentialsPath(configPath, baseEnvironment);
  const [configSig, credSig] = await Promise.all([
    fileSignature(configPath),
    fileSignature(credentials.path),
  ]);
  return `${configPath}|${configSig}|${credentials.path}|${credSig}`;
}

export class Broker {
  #config: BrokerConfig;
  readonly #configPath: string;
  readonly #baseEnvironment: NodeJS.ProcessEnv;
  #environment: NodeJS.ProcessEnv;
  #fingerprint: string;
  readonly #runtimes: RuntimeManager;

  private constructor(
    config: BrokerConfig,
    configPath: string,
    baseEnvironment: NodeJS.ProcessEnv,
    environment: NodeJS.ProcessEnv,
    fingerprint: string,
    options: BrokerOptions,
  ) {
    this.#config = config;
    this.#configPath = configPath;
    this.#baseEnvironment = baseEnvironment;
    this.#environment = environment;
    this.#fingerprint = fingerprint;
    this.#runtimes = new RuntimeManager(
      config.dataDir,
      config.codexBin,
      this.#environment,
      options.processOverride,
    );
  }

  get config(): BrokerConfig {
    return this.#config;
  }

  static async create(options: BrokerOptions = {}): Promise<Broker> {
    const baseEnvironment = options.environment ?? process.env;
    const configPath = options.configPath ?? defaultConfigPath(baseEnvironment);
    const fingerprint = await configFingerprint(configPath, baseEnvironment);
    const environment = await loadCredentialEnvironment(configPath, baseEnvironment);
    const config = await loadConfig(configPath, environment);
    return new Broker(
      config,
      configPath,
      baseEnvironment,
      environment,
      fingerprint,
      options,
    );
  }

  async reload(): Promise<boolean> {
    const fingerprint = await configFingerprint(
      this.#configPath,
      this.#baseEnvironment,
    );
    if (fingerprint === this.#fingerprint) {
      return false;
    }
    const environment = await loadCredentialEnvironment(
      this.#configPath,
      this.#baseEnvironment,
    );
    const config = await loadConfig(this.#configPath, environment);
    this.#config = config;
    this.#environment = environment;
    this.#fingerprint = fingerprint;
    await this.#runtimes.updateConfiguration(
      config.dataDir,
      config.codexBin,
      environment,
    );
    return true;
  }

  routes(host?: HostPermissions): RouteView[] {
    return this.config.routes.map((route) => {
      const view = routeView(route, this.config, this.#environment);
      if (route.maxAccess === "inherit") {
        if (host) view.effectiveAccess = host.access;
        else {
          view.available = false;
          view.permissionError = "inheritance_unavailable";
        }
      }
      return view;
    });
  }

  // Looking up a foreign worker can trigger thread/resume, even in wait/list.
  // Check both cached and on-disk runtimes before starting any process.
  #allowed(runtime: AppServerRuntime, host?: HostPermissions): boolean {
    const { inherited } = runtime.spec.metadata;
    const route = this.config.routes.find((r) => r.id === runtime.route.id);
    if (!inherited) return route?.maxAccess !== "inherit";
    if (!host || route?.maxAccess !== "inherit" || !isDeepStrictEqual(host, inherited)) return false;
    if (runtime.access === "danger-full-access" && host.access !== runtime.access) return false;
    if (host.access === "read-only" && runtime.access !== host.access) return false;
    return runtime.runtimeId === runtimeIdFor(route, runtime.access, host);
  }

  async #forAgent(agentId: string, host?: HostPermissions) {
    const target = await this.#runtimes.forAgent(agentId);
    if (!this.#allowed(target.runtime, host)) {
      throw new BrokerError("access_denied", "Worker belongs to a different session or permission profile");
    }
    return target;
  }

  async spawnAgent(input: {
    route: unknown;
    task: unknown;
    cwd: unknown;
    access?: unknown;
    clientRoots?: string[];
  }, host?: HostPermissions): Promise<AgentSnapshot> {
    const routeId = nonEmptyString(input.route, "route");
    const task = nonEmptyString(input.task, "task");
    const cwdInput = nonEmptyString(input.cwd, "cwd");
    const route = requireRoute(this.config, routeId);
    const view = routeView(route, this.config, this.#environment);
    if (!view.available) {
      throw new BrokerError(
        "credential_missing",
        `Route ${route.id} is missing environment variables: ${view.missingEnvironment.join(", ")}`,
      );
    }
    const inherited = route.maxAccess === "inherit" ? host : undefined;
    const access = requireAccess(route, input.access, inherited);
    const cwd = inherited
      ? await inheritedWorkspace(cwdInput, inherited)
      : access === "read-only"
        ? await resolveWorkspace(cwdInput)
        : await validateWorkspace(
            cwdInput,
            this.config.workspaceRoots,
            input.clientRoots ?? [],
          );
    const runtime = await this.#runtimes.forRoute(route, access, inherited);
    return runtime.startAgent(task, cwd);
  }

  async send(agentIdInput: unknown, messageInput: unknown, host?: HostPermissions): Promise<AgentSnapshot> {
    const agentId = nonEmptyString(agentIdInput, "agentId");
    const message = nonEmptyString(messageInput, "message");
    const { runtime, threadId } = await this.#forAgent(agentId, host);
    return runtime.send(threadId, message);
  }

  async interruptAgent(agentIdInput: unknown, host?: HostPermissions): Promise<{
    previousStatus: AgentSnapshot["status"];
    agent: AgentSnapshot;
    providerMayContinue: boolean;
  }> {
    const agentId = nonEmptyString(agentIdInput, "agentId");
    const { runtime, threadId } = await this.#forAgent(agentId, host);
    let interaction = runtime.takeInteraction(threadId);
    while (interaction) {
      await resolveInteraction(interaction);
      interaction = runtime.takeInteraction(threadId);
    }
    const result = await runtime.interrupt(threadId);
    return {
      ...result,
      providerMayContinue: result.previousStatus === "running",
    };
  }

  async waitAgents(
    agentIdsInput: unknown,
    timeoutInput: unknown,
    options: { elicit?: Elicitor; signal?: AbortSignal } = {},
    host?: HostPermissions,
  ): Promise<WaitResult> {
    if (
      !Array.isArray(agentIdsInput) ||
      agentIdsInput.length < 1 ||
      agentIdsInput.length > 8 ||
      !agentIdsInput.every((id) => typeof id === "string" && id.trim() !== "")
    ) {
      throw new BrokerError("invalid_input", "agentIds must contain one to eight ids");
    }
    const agentIds = [...new Set(agentIdsInput as string[])];
    const timeoutMs = waitTimeout(timeoutInput);
    const targets: WaitTarget[] = await Promise.all(
      agentIds.map(async (agentId) => this.#forAgent(agentId, host)),
    );
    const deadline = Date.now() + timeoutMs;
    const liveOwners = new Set<string>();

    while (true) {
      let handledInteraction = false;
      for (const target of targets) {
        let interaction = target.runtime.takeInteraction(target.threadId);
        while (interaction) {
          handledInteraction = true;
          await resolveInteraction(interaction, options.elicit);
          interaction = target.runtime.takeInteraction(target.threadId);
        }
      }

      const runtimes = [...new Set(targets.map((target) => target.runtime))];
      const baselines = new Map(runtimes.map((runtime) => [runtime, runtime.revision]));
      const agents = await Promise.all(
        targets.map((target) => target.runtime.snapshotFor(target.threadId, liveOwners)),
      );
      if (agents.some((agent) => isTerminalStatus(agent.status))) {
        return { timedOut: false, agents };
      }
      if (options.signal?.aborted) {
        throw new BrokerError("wait_cancelled", "wait_agent was cancelled");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { timedOut: true, agents };
      }
      if (handledInteraction) {
        continue;
      }
      const hasForeignTarget = targets.some(
        (target) => !target.runtime.isAgentOwned(target.threadId),
      );
      const waitMs = hasForeignTarget
        ? Math.min(remaining, FOREIGN_POLL_INTERVAL_MS)
        : remaining;
      const outcome = await waitForRuntimeUpdate(
        runtimes,
        baselines,
        waitMs,
        options.signal,
      );
      if (outcome === "aborted") {
        throw new BrokerError("wait_cancelled", "wait_agent was cancelled");
      }
      // Loop and re-read; the snapshot at the top is also the deadline re-read
      // that tells a just-completed agent from a real timeout.
    }
  }

  async listAgents(host?: HostPermissions): Promise<AgentSnapshot[]> {
    const runtimes = (await this.#runtimes.all()).filter((r) => this.#allowed(r, host));
    const groups = await Promise.all(
      runtimes.map(async (runtime) =>
        (await runtime.listThreads()).map((thread) => ({ runtime, threadId: thread.id })),
      ),
    );
    const targets = groups.flat();
    const agents: AgentSnapshot[] = new Array(targets.length);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const index = next++;
        const target = targets[index]!;
        agents[index] = await target.runtime.snapshotFor(target.threadId);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(LIST_READ_CONCURRENCY, targets.length) }, worker),
    );
    return agents;
  }

  async close(): Promise<void> {
    await this.#runtimes.close();
  }
}
