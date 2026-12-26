import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmod, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { buildProcessInvocation, resolveCodexProcess } from "./codex-process.js";
import { BrokerError, errorMessage } from "./errors.js";
import { JsonLinePeer, JsonRpcRemoteError } from "./jsonrpc.js";
import { BROKER_VERSION } from "./version.js";
import type {
  Access,
  AgentSnapshot,
  HostPermissions,
  PendingInteraction,
  ProcessSpec,
  RouteConfig,
  RuntimeMetadata,
  ThreadRecord,
  ThreadTurn,
} from "./types.js";

const RUNTIME_METADATA_FILE = "runtime.json";
const RUNTIME_CONFIG_FILE = "config.toml";
const AGENT_PREFIX = "broker";

interface RuntimeSpec {
  metadata: RuntimeMetadata;
  directory: string;
  process: ProcessSpec;
}

interface InternalAgent {
  threadId: string;
  cwd: string;
  status: AgentSnapshot["status"];
  activeTurnId?: string;
  output?: string;
  error?: string;
  ignoredTurnIds: Set<string>;
  interactions: PendingInteraction[];
  // When App Server last sent this process anything about the thread. Only
  // threads owned by this process receive notifications, so only they set it.
  lastHeardAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function environmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (environment[name] || process.platform !== "win32") {
    return environment[name];
  }
  return Object.entries(environment).find(
    ([key, value]) => key.toLowerCase() === name.toLowerCase() && value,
  )?.[1];
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlInlineStringMap(values: Record<string, string>): string {
  const entries = Object.entries(values).map(
    ([key, value]) => `${tomlString(key)} = ${tomlString(value)}`,
  );
  return `{ ${entries.join(", ")} }`;
}

export function renderRuntimeConfig(route: RouteConfig, access?: Access): string {
  const approvalPolicy =
    route.maxAccess === "inherit" && access !== "danger-full-access"
      ? "never"
      : "on-request";
  const lines = [
    `model = ${tomlString(route.model)}`,
    `model_provider = ${tomlString(route.provider)}`,
    `approval_policy = ${tomlString(approvalPolicy)}`,
  ];
  if (route.reasoningEffort) {
    lines.push(`model_reasoning_effort = ${tomlString(route.reasoningEffort)}`);
  }
  if (route.contextWindow !== undefined) {
    lines.push(`model_context_window = ${route.contextWindow}`);
  }
  lines.push(
    "",
    "[features]",
    "multi_agent = false",
    "multi_agent_v2 = false",
    "plugins = false",
    "",
    `[model_providers.${route.provider}]`,
    `name = ${tomlString(route.providerName)}`,
    `base_url = ${tomlString(route.baseUrl)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
  );
  if (route.envKey) {
    lines.push(`env_key = ${tomlString(route.envKey)}`);
    lines.push(
      `env_key_instructions = ${tomlString(`Set ${route.envKey} outside Codex before starting Broker.`)}`,
    );
  }
  if (Object.keys(route.envHttpHeaders).length > 0) {
    lines.push(`env_http_headers = ${tomlInlineStringMap(route.envHttpHeaders)}`);
  }
  lines.push(
    "",
    "[shell_environment_policy]",
    'inherit = "core"',
    "ignore_default_excludes = false",
  );
  const secretNames = [
    ...(route.envKey ? [route.envKey] : []),
    ...Object.values(route.envHttpHeaders),
  ];
  const shellExcludes = [...secretNames, "*_PROXY", "NO_PROXY"];
  if (shellExcludes.length > 0) {
    lines.push("", "[shell_environment_policy.filters]");
    for (const name of [...new Set(shellExcludes)].sort()) {
      lines.push(`${tomlString(name)} = "exclude"`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function runtimeIdFor(route: RouteConfig, access: Access, inherited?: HostPermissions): string {
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        stableValue({
          provider: route.provider,
          model: route.model,
          contextWindow: route.contextWindow ?? null,
          baseUrl: route.baseUrl,
          envKey: route.envKey ?? null,
          envHttpHeaders: route.envHttpHeaders,
          reasoningEffort: route.reasoningEffort ?? null,
          access,
          inherited,
        }),
      ),
    )
    .digest("hex")
    .slice(0, 16);
  const accessName = access === "danger-full-access" ? "full" : access === "read-only" ? "ro" : "rw";
  return `${route.id}-${accessName}-${fingerprint}`;
}

export function encodeAgentId(runtimeId: string, threadId: string): string {
  if (runtimeId.includes(":") || threadId.includes(":")) {
    throw new BrokerError("invalid_agent", "runtime and thread ids must not contain colons");
  }
  return `${AGENT_PREFIX}:${runtimeId}:${threadId}`;
}

export function parseAgentId(agentId: string): { runtimeId: string; threadId: string } {
  const parts = agentId.split(":");
  if (
    parts.length !== 3 ||
    parts[0] !== AGENT_PREFIX ||
    !parts[1] ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(parts[1]) ||
    !parts[2] ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(parts[2])
  ) {
    throw new BrokerError("invalid_agent", `Invalid Broker agent id ${agentId}`);
  }
  return { runtimeId: parts[1], threadId: parts[2] };
}

function filteredChildEnvironment(
  route: RouteConfig,
  runtimeDirectory: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { CODEX_HOME: runtimeDirectory };
  const safeNames = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_RUNTIME_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "JAVA_HOME",
    "GOPATH",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "NVM_BIN",
    "NVM_DIR",
    "PYENV_ROOT",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "PKG_CONFIG_PATH",
    "CODEX_MANAGED_PACKAGE_ROOT",
  ];
  for (const name of safeNames) {
    const value = environmentValue(environment, name);
    if (value) {
      result[name] = value;
    }
  }
  const credentialNames = [
    ...(route.envKey ? [route.envKey] : []),
    ...Object.values(route.envHttpHeaders),
  ];
  for (const name of credentialNames) {
    const value = environmentValue(environment, name);
    if (value) {
      result[name] = value;
    }
  }
  return result;
}

async function atomicWrite(filePath: string, contents: string, mode = 0o600): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode });
  await rename(temporaryPath, filePath);
}

function extractTurnOutput(turn: ThreadTurn | undefined): string | undefined {
  if (!turn?.items || !Array.isArray(turn.items)) {
    return undefined;
  }
  const messages = turn.items.filter(
    (item): item is Record<string, unknown> =>
      isRecord(item) && item.type === "agentMessage" && typeof item.text === "string",
  );
  const finalMessage = [...messages]
    .reverse()
    .find((item) => item.phase === "final_answer");
  const selected = finalMessage ?? messages.at(-1);
  return typeof selected?.text === "string" ? selected.text : undefined;
}

function extractTurnError(turn: ThreadTurn | undefined): string | undefined {
  if (!turn?.error) {
    return undefined;
  }
  if (typeof turn.error === "string") {
    return turn.error;
  }
  if (isRecord(turn.error) && typeof turn.error.message === "string") {
    return turn.error.message;
  }
  return errorMessage(turn.error);
}

function statusFromTurn(turn: ThreadTurn | undefined): AgentSnapshot["status"] {
  switch (turn?.status) {
    case "inProgress":
      return "running";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "completed":
      return "completed";
    default:
      return "starting";
  }
}

function isValidTimestamp(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

// App Server cannot see the live state of a thread loaded in another process.
// It reports that thread as notLoaded and its unfinished turn as interrupted
// with no completion time, which is also how a turn whose owner died looks.
// Only the thread's writer lock tells the two apart.
function hasUnsettledTurn(thread: ThreadRecord): boolean {
  if (!isRecord(thread.status) || thread.status.type !== "notLoaded") {
    return false;
  }
  const latest = Array.isArray(thread.turns) ? thread.turns.at(-1) : undefined;
  return latest?.status === "interrupted" && !isValidTimestamp(latest.completedAt);
}

function isActiveWriterError(error: unknown): boolean {
  return /already has an active writer/i.test(errorMessage(error));
}

function agentOwnedElsewhere(threadId: string): BrokerError {
  return new BrokerError(
    "agent_owned_elsewhere",
    `Thread ${threadId} is owned by another Broker session; no takeover attempted`,
    { threadId },
  );
}

function threadFromResult(result: unknown): ThreadRecord {
  if (!isRecord(result) || !isRecord(result.thread) || typeof result.thread.id !== "string") {
    throw new BrokerError("app_server_protocol", "App Server returned no thread identity");
  }
  return result.thread as unknown as ThreadRecord;
}

function turnFromResult(result: unknown): ThreadTurn {
  if (!isRecord(result) || !isRecord(result.turn) || typeof result.turn.id !== "string") {
    throw new BrokerError("app_server_protocol", "App Server returned no turn identity");
  }
  return result.turn as unknown as ThreadTurn;
}

export class AppServerRuntime extends EventEmitter {
  readonly spec: RuntimeSpec;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #agents = new Map<string, InternalAgent>();
  #child: ChildProcessWithoutNullStreams | undefined;
  #peer: JsonLinePeer | undefined;
  #starting: Promise<void> | undefined;
  #stopping = false;
  #revision = 0;

  constructor(spec: RuntimeSpec, environment = process.env) {
    super();
    this.spec = spec;
    this.#environment = environment;
  }

  get runtimeId(): string {
    return this.spec.metadata.runtimeId;
  }

  get route(): RouteConfig {
    return this.spec.metadata.route;
  }

  get access(): Access {
    return this.spec.metadata.access;
  }

  get revision(): number {
    return this.#revision;
  }

  #updated(): void {
    this.#revision += 1;
    this.emit("update");
  }

  async start(): Promise<void> {
    if (this.#peer) {
      return;
    }
    if (this.#starting) {
      return this.#starting;
    }
    this.#starting = this.#startProcess();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #startProcess(): Promise<void> {
    await mkdir(this.spec.directory, { recursive: true, mode: 0o700 });
    await chmod(this.spec.directory, 0o700).catch(() => undefined);
    await atomicWrite(
      path.join(this.spec.directory, RUNTIME_CONFIG_FILE),
      renderRuntimeConfig(this.route, this.access),
    );
    await atomicWrite(
      path.join(this.spec.directory, RUNTIME_METADATA_FILE),
      `${JSON.stringify(this.spec.metadata, null, 2)}\n`,
    );
    await chmod(path.join(this.spec.directory, RUNTIME_CONFIG_FILE), 0o600).catch(
      () => undefined,
    );
    await chmod(path.join(this.spec.directory, RUNTIME_METADATA_FILE), 0o600).catch(
      () => undefined,
    );

    const args = [
      ...this.spec.process.prefixArgs,
      "app-server",
      "--stdio",
      "--strict-config",
      "--disable",
      "multi_agent",
      "--disable",
      "multi_agent_v2",
      "--disable",
      "plugins",
    ];
    const invocation = buildProcessInvocation(
      this.spec.process,
      args,
      this.#environment,
    );
    const child = spawn(invocation.command, invocation.args, {
      env: filteredChildEnvironment(this.route, this.spec.directory, this.#environment),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    this.#child = child;
    try {
      await once(child, "spawn");
    } catch (error) {
      this.#child = undefined;
      const windowsHint =
        process.platform === "win32"
          ? " Configure codexBin in broker.json or MIXAGENTS_BROKER_CODEX_BIN with the full path to codex.exe."
          : "";
      throw new BrokerError(
        "runtime_start_failed",
        `Cannot launch App Server for route ${this.route.id}: ${errorMessage(error)}.${windowsHint}`,
      );
    }
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.#environment.MIXAGENTS_BROKER_DEBUG === "1") {
        process.stderr.write(`[broker:${this.runtimeId}] ${chunk}`);
      }
    });
    child.once("exit", (code, signal) => {
      const reason = new Error(
        `App Server ${this.runtimeId} exited (${code ?? signal ?? "unknown"})`,
      );
      this.#peer?.close(reason);
      this.#peer = undefined;
      this.#child = undefined;
      if (!this.#stopping) {
        for (const agent of this.#agents.values()) {
          for (const interaction of agent.interactions.splice(0)) {
            interaction.reject(reason);
          }
        }
        this.#agents.clear();
        this.#updated();
      }
    });

    const peer = new JsonLinePeer(child.stdout, child.stdin, `app-${this.runtimeId}`, {
      bareMessages: true,
    });
    peer.setRequestHandler((method, params) => this.#queueServerRequest(method, params));
    peer.setNotificationHandler((method, params) => this.#handleNotification(method, params));
    peer.start();
    this.#peer = peer;

    try {
      await peer.request(
        "initialize",
        {
          clientInfo: {
            name: "mixagents_broker",
            title: "MixAgents Broker",
            version: BROKER_VERSION,
          },
          capabilities: this.spec.metadata.inherited ? { experimentalApi: true } : null,
        },
        15_000,
      );
      peer.notify("initialized", {});
    } catch (error) {
      child.kill();
      this.#peer = undefined;
      this.#child = undefined;
      throw new BrokerError(
        "runtime_start_failed",
        `Cannot start App Server for route ${this.route.id}: ${errorMessage(error)}`,
      );
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#peer?.close(new Error("Broker is stopping"));
    this.#peer = undefined;
    if (this.#child && this.#child.exitCode === null) {
      this.#child.kill();
    }
    this.#child = undefined;
  }

  #request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.#peer) {
      throw new BrokerError("runtime_unavailable", `Runtime ${this.runtimeId} is not running`);
    }
    return this.#peer.request(method, params, timeoutMs);
  }

  #permissionParams() {
    const { inherited } = this.spec.metadata;
    if (!inherited) return { approvalPolicy: "on-request", sandbox: this.access };
    // MCP conveys the sandbox, not the parent's approval policy. Under
    // danger-full-access, require approval for untrusted commands and writes so
    // an inherited worker cannot silently bypass a parent's approval gate; under
    // sandboxed modes, set "never" so the worker cannot request sandbox escapes.
    return {
      approvalPolicy: this.access === "danger-full-access" ? "untrusted" : "never",
      sandbox: this.access,
      ...(this.access === "workspace-write" && inherited.workspaceRoots.length
        ? { runtimeWorkspaceRoots: inherited.workspaceRoots }
        : {}),
      ...(process.platform === "win32" && this.access !== "danger-full-access"
        ? { config: { "windows.sandbox": "unelevated" } }
        : {}),
    };
  }

  #verifyPermissions(response: unknown) {
    const { inherited } = this.spec.metadata;
    if (!inherited) return;
    const expected = {
      "danger-full-access": "dangerFullAccess",
      "workspace-write": "workspaceWrite",
      "read-only": "readOnly",
    }[this.access];
    const expectedApproval =
      this.access === "danger-full-access" ? "untrusted" : "never";
    const sandbox = isRecord(response) ? response.sandbox : null;
    if (isRecord(response) && response.approvalPolicy === expectedApproval &&
        isRecord(sandbox) && sandbox.type === expected) {
      if (this.access === "danger-full-access") return;
      if (sandbox.networkAccess === false) {
        if (this.access === "read-only") return;
        const roots = inherited.workspaceRoots.length ? inherited.workspaceRoots : [response.cwd];
        const within = (value: unknown) => typeof value === "string" &&
          roots.some((root) => typeof root === "string" && path.relative(root, value) === "");
        if (Array.isArray(response.runtimeWorkspaceRoots) &&
            response.runtimeWorkspaceRoots.length === roots.length &&
            response.runtimeWorkspaceRoots.every(within) &&
            Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.every(within)) return;
      }
    }
    throw new BrokerError("permission_mismatch", "App Server did not apply the inherited sandbox");
  }

  async startAgent(task: string, cwd: string): Promise<AgentSnapshot> {
    await this.start();
    const response = await this.#request("thread/start", {
      model: this.route.model,
      modelProvider: this.route.provider,
      allowProviderModelFallback: false,
      cwd,
      ...this.#permissionParams(),
      serviceName: "mixagents_broker",
      developerInstructions:
        "You are a Broker-managed worker. Complete the assigned task in the supplied workspace and return a concise final result to the controller. Do not spawn subagents or invoke Broker.",
      ephemeral: false,
    });
    this.#verifyPermissions(response);
    const thread = threadFromResult(response);
    const effectiveProvider =
      isRecord(response) && typeof response.modelProvider === "string"
        ? response.modelProvider
        : thread.modelProvider;
    const effectiveModel =
      isRecord(response) && typeof response.model === "string" ? response.model : undefined;
    if (effectiveProvider !== this.route.provider || effectiveModel !== this.route.model) {
      throw new BrokerError(
        "route_mismatch",
        `App Server created ${effectiveProvider ?? "unknown"}/${effectiveModel ?? "unknown"}, expected ${this.route.provider}/${this.route.model}`,
      );
    }

    const agent: InternalAgent = {
      threadId: thread.id,
      cwd,
      status: "starting",
      ignoredTurnIds: new Set(),
      interactions: [],
      lastHeardAt: Date.now(),
    };
    this.#agents.set(thread.id, agent);
    this.#updated();

    try {
      const turnResponse = await this.#request("turn/start", {
        threadId: thread.id,
        input: [{ type: "text", text: task }],
      });
      const turn = turnFromResult(turnResponse);
      agent.lastHeardAt = Date.now();
      agent.activeTurnId = turn.id;
      agent.status = statusFromTurn(turn);
      if (agent.status === "starting") {
        agent.status = "running";
      }
    } catch (error) {
      agent.status = "failed";
      agent.error = errorMessage(error);
    }
    this.#updated();
    return this.snapshot(agent);
  }

  #applyLatestTurn(agent: InternalAgent, latest: ThreadTurn): void {
    agent.status = statusFromTurn(latest);
    if (latest.status === "inProgress") {
      agent.activeTurnId = latest.id;
    }
    const output = extractTurnOutput(latest);
    const turnError = extractTurnError(latest);
    if (output !== undefined) {
      agent.output = output;
    }
    if (turnError !== undefined) {
      agent.error = turnError;
    }
  }

  #agentFromThread(threadId: string, thread: ThreadRecord): InternalAgent {
    const latest = Array.isArray(thread.turns) ? thread.turns.at(-1) : undefined;
    const agent: InternalAgent = {
      threadId,
      cwd: typeof thread.cwd === "string" ? thread.cwd : "",
      status: "starting",
      ignoredTurnIds: new Set(),
      interactions: [],
    };
    if (latest) {
      this.#applyLatestTurn(agent, latest);
    }
    return agent;
  }

  async recover(threadId: string): Promise<InternalAgent> {
    const existing = this.#agents.get(threadId);
    if (existing) {
      return existing;
    }
    await this.start();
    try {
      const response = await this.#request("thread/resume", {
        threadId,
        model: this.route.model,
        modelProvider: this.route.provider,
        ...(this.spec.metadata.inherited ? this.#permissionParams() : {}),
      });
      this.#verifyPermissions(response);
      const thread = threadFromResult(response);
      if (thread.modelProvider && thread.modelProvider !== this.route.provider) {
        throw new BrokerError(
          "route_mismatch",
          `Stored thread uses ${thread.modelProvider}, expected ${this.route.provider}`,
        );
      }
      const agent = this.#agentFromThread(threadId, thread);
      agent.lastHeardAt = Date.now();
      this.#agents.set(threadId, agent);
      return agent;
    } catch (error) {
      if (isActiveWriterError(error)) {
        throw agentOwnedElsewhere(threadId);
      }
      if (
        error instanceof JsonRpcRemoteError &&
        /not found|unknown thread/i.test(error.message)
      ) {
        const missing: InternalAgent = {
          threadId,
          cwd: "",
          status: "not_found",
          ignoredTurnIds: new Set(),
          interactions: [],
        };
        this.#agents.set(threadId, missing);
        return missing;
      }
      throw error;
    }
  }

  async send(threadId: string, message: string): Promise<AgentSnapshot> {
    const agent = await this.recover(threadId);
    if (agent.status === "not_found") {
      return this.snapshot(agent);
    }
    if (agent.interactions.length > 0) {
      throw new BrokerError(
        "interaction_pending",
        "The worker is waiting for host interaction; call wait_agent first",
      );
    }
    delete agent.output;
    delete agent.error;
    try {
      if (agent.status === "running" && agent.activeTurnId) {
        await this.#request("turn/steer", {
          threadId,
          input: [{ type: "text", text: message }],
          expectedTurnId: agent.activeTurnId,
        });
      } else {
        const response = await this.#request("turn/start", {
          threadId,
          input: [{ type: "text", text: message }],
        });
        const turn = turnFromResult(response);
        agent.activeTurnId = turn.id;
      }
      agent.lastHeardAt = Date.now();
      agent.status = "running";
    } catch (error) {
      agent.status = "failed";
      agent.error = errorMessage(error);
    }
    this.#updated();
    return this.snapshot(agent);
  }

  async interrupt(threadId: string): Promise<{ previousStatus: AgentSnapshot["status"]; agent: AgentSnapshot }> {
    const agent = await this.recover(threadId);
    const previousStatus = agent.status;
    if (agent.status === "running" && agent.activeTurnId) {
      const interruptedTurnId = agent.activeTurnId;
      await this.#request("turn/interrupt", {
        threadId,
        turnId: interruptedTurnId,
      });
      agent.ignoredTurnIds.add(interruptedTurnId);
      delete agent.activeTurnId;
      agent.status = "interrupted";
      delete agent.output;
      delete agent.error;
      this.#updated();
    }
    return { previousStatus, agent: this.snapshot(agent) };
  }

  snapshot(agent: InternalAgent): AgentSnapshot {
    const snapshot: AgentSnapshot = {
      agentId: encodeAgentId(this.runtimeId, agent.threadId),
      route: this.route.id,
      provider: this.route.provider,
      model: this.route.model,
      status: agent.status,
    };
    if (agent.output !== undefined && agent.status === "completed") {
      snapshot.output = agent.output;
    }
    if (agent.error !== undefined && agent.status === "failed") {
      snapshot.error = agent.error;
    }
    if (
      agent.lastHeardAt !== undefined &&
      (agent.status === "starting" || agent.status === "running")
    ) {
      snapshot.idleMs = Math.max(0, Date.now() - agent.lastHeardAt);
    }
    return snapshot;
  }

  /**
   * Observes a thread without taking writer control from a live owner. A
   * thread this process does not own is read, not resumed. Only an unsettled
   * turn is probed with thread/resume: a live owner refuses it, and otherwise
   * the owner is gone and this process takes over the thread. `liveOwners`
   * keeps the threads found owned elsewhere during one tool call, so a polling
   * wait probes each of them once.
   */
  async snapshotFor(
    threadId: string,
    liveOwners = new Set<string>(),
  ): Promise<AgentSnapshot> {
    const owned = this.#agents.get(threadId);
    if (owned) {
      return this.snapshot(owned);
    }
    await this.start();
    let thread: ThreadRecord;
    try {
      const response = await this.#request("thread/read", {
        threadId,
        includeTurns: true,
      });
      thread = threadFromResult(response);
    } catch (error) {
      if (
        error instanceof JsonRpcRemoteError &&
        /not found|unknown thread/i.test(error.message)
      ) {
        return this.snapshot({
          threadId,
          cwd: "",
          status: "not_found",
          ignoredTurnIds: new Set(),
          interactions: [],
        });
      }
      throw error;
    }
    if (thread.modelProvider !== this.route.provider) {
      throw new BrokerError(
        "route_mismatch",
        `Stored thread uses ${thread.modelProvider ?? "unknown"}, expected ${this.route.provider}`,
      );
    }
    const agent = this.#agentFromThread(threadId, thread);
    if (!hasUnsettledTurn(thread)) {
      return this.snapshot(agent);
    }
    const key = encodeAgentId(this.runtimeId, threadId);
    if (!liveOwners.has(key)) {
      try {
        return this.snapshot(await this.recover(threadId));
      } catch (error) {
        if (!(error instanceof BrokerError) || error.code !== "agent_owned_elsewhere") {
          throw error;
        }
        liveOwners.add(key);
      }
    }
    agent.status = "running";
    return this.snapshot(agent);
  }

  isAgentOwned(threadId: string): boolean {
    return this.#agents.has(threadId);
  }

  hasActiveTurn(): boolean {
    for (const agent of this.#agents.values()) {
      if (agent.status === "starting" || agent.status === "running") {
        return true;
      }
    }
    return false;
  }

  credentialsDifferFrom(environment: NodeJS.ProcessEnv): boolean {
    const names = [
      ...(this.route.envKey ? [this.route.envKey] : []),
      ...Object.values(this.route.envHttpHeaders),
    ];
    for (const name of names) {
      if (
        environmentValue(this.#environment, name) !==
        environmentValue(environment, name)
      ) {
        return true;
      }
    }
    return false;
  }

  takeInteraction(threadId: string): PendingInteraction | undefined {
    return this.#agents.get(threadId)?.interactions.shift();
  }

  async listThreads(): Promise<ThreadRecord[]> {
    await this.start();
    const threads: ThreadRecord[] = [];
    let cursor: string | null = null;
    do {
      const response = await this.#request("thread/list", {
        cursor,
        limit: 100,
        sortKey: "updated_at",
        sortDirection: "desc",
        modelProviders: [this.route.provider],
      });
      if (!isRecord(response) || !Array.isArray(response.data)) {
        throw new BrokerError("app_server_protocol", "Invalid thread/list response");
      }
      for (const item of response.data) {
        if (isRecord(item) && typeof item.id === "string") {
          threads.push(item as unknown as ThreadRecord);
        }
      }
      cursor = typeof response.nextCursor === "string" ? response.nextCursor : null;
    } while (cursor);
    return threads;
  }

  #queueServerRequest(method: string, params: unknown): Promise<unknown> {
    if (!isRecord(params) || typeof params.threadId !== "string") {
      throw new BrokerError(
        "unsupported_interaction",
        `App Server request ${method} has no worker thread identity`,
      );
    }
    const agent = this.#agents.get(params.threadId);
    if (!agent) {
      throw new BrokerError(
        "unknown_interaction",
        `App Server requested ${method} for an unknown Broker thread`,
      );
    }
    agent.lastHeardAt = Date.now();
    if (this.spec.metadata.inherited && this.access !== "danger-full-access" && (
      method.endsWith("/requestApproval") || method === "execCommandApproval" ||
      method === "applyPatchApproval"
    )) {
      throw new BrokerError("access_denied", "Inherited workers cannot request sandbox exceptions");
    }
    return new Promise((resolve, reject) => {
      agent.interactions.push({
        method,
        params,
        access: this.access,
        resolve,
        reject,
      });
      this.#updated();
    });
  }

  #handleNotification(method: string, params: unknown): void {
    if (!isRecord(params) || typeof params.threadId !== "string") {
      return;
    }
    const agent = this.#agents.get(params.threadId);
    if (!agent) {
      return;
    }
    agent.lastHeardAt = Date.now();
    if (method === "turn/started" && isRecord(params.turn) && typeof params.turn.id === "string") {
      agent.activeTurnId = params.turn.id;
      agent.status = "running";
      delete agent.output;
      delete agent.error;
      this.#updated();
      return;
    }
    if (method === "item/completed" && isRecord(params.item)) {
      const item = params.item;
      if (item.type === "agentMessage" && typeof item.text === "string") {
        agent.output = item.text;
      }
      return;
    }
    if (method === "turn/completed" && isRecord(params.turn) && typeof params.turn.id === "string") {
      const turn = params.turn as unknown as ThreadTurn;
      if (agent.ignoredTurnIds.has(turn.id)) {
        return;
      }
      delete agent.activeTurnId;
      agent.status = statusFromTurn(turn);
      const output = extractTurnOutput(turn) ?? agent.output;
      const turnError = extractTurnError(turn);
      if (output !== undefined) {
        agent.output = output;
      }
      if (turnError !== undefined) {
        agent.error = turnError;
      }
      this.#updated();
    }
  }
}

export class RuntimeManager {
  #dataDir: string;
  #codexBin: string;
  #process: ProcessSpec;
  readonly #processOverride: ProcessSpec | undefined;
  #environment: NodeJS.ProcessEnv;
  readonly #runtimes = new Map<string, AppServerRuntime>();
  readonly #loading = new Map<string, Promise<AppServerRuntime>>();

  constructor(
    dataDir: string,
    codexBin: string,
    environment = process.env,
    processOverride?: ProcessSpec,
  ) {
    this.#dataDir = dataDir;
    this.#codexBin = codexBin;
    this.#processOverride = processOverride;
    this.#process = processOverride ?? resolveCodexProcess(codexBin, environment);
    this.#environment = environment;
  }

  async updateConfiguration(
    dataDir: string,
    codexBin: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<void> {
    const locationChanged = dataDir !== this.#dataDir || codexBin !== this.#codexBin;
    this.#dataDir = dataDir;
    this.#codexBin = codexBin;
    this.#environment = environment;
    if (!this.#processOverride) {
      this.#process = resolveCodexProcess(codexBin, environment);
    }

    const evictions: Promise<void>[] = [];
    for (const [runtimeId, runtime] of this.#runtimes) {
      if (
        !runtime.hasActiveTurn() &&
        (locationChanged || runtime.credentialsDifferFrom(environment))
      ) {
        this.#runtimes.delete(runtimeId);
        evictions.push(runtime.stop());
      }
    }
    await Promise.all(evictions);
  }

  async forRoute(route: RouteConfig, access: Access, inherited?: HostPermissions): Promise<AppServerRuntime> {
    const runtimeId = runtimeIdFor(route, access, inherited);
    const existing = this.#runtimes.get(runtimeId);
    if (existing) {
      return existing;
    }
    const directory = path.join(this.#dataDir, "runtimes", runtimeId);
    const metadata: RuntimeMetadata = {
      version: 1,
      runtimeId,
      access,
      ...(inherited ? { inherited } : {}),
      route,
      createdAt: new Date().toISOString(),
    };
    const runtime = new AppServerRuntime(
      { metadata, directory, process: this.#process },
      this.#environment,
    );
    this.#runtimes.set(runtimeId, runtime);
    return runtime;
  }

  async forAgent(agentId: string): Promise<{ runtime: AppServerRuntime; threadId: string }> {
    const { runtimeId, threadId } = parseAgentId(agentId);
    return { runtime: await this.#runtimeById(runtimeId), threadId };
  }

  async all(): Promise<AppServerRuntime[]> {
    const root = path.join(this.#dataDir, "runtimes");
    let entries: string[] = [];
    try {
      entries = await readdir(root);
    } catch {
      return [...this.#runtimes.values()];
    }
    for (const runtimeId of entries) {
      if (this.#runtimes.has(runtimeId)) {
        continue;
      }
      try {
        await this.#runtimeById(runtimeId);
      } catch {
        // Ignore incomplete or foreign directories rather than granting them authority.
      }
    }
    return [...this.#runtimes.values()];
  }

  // Concurrent lookups share one load, so one runtime id never gets two
  // runtime objects racing on the same directory and App Server process.
  async #runtimeById(runtimeId: string): Promise<AppServerRuntime> {
    const existing = this.#runtimes.get(runtimeId);
    if (existing) {
      return existing;
    }
    const loading = this.#loading.get(runtimeId);
    if (loading) {
      return loading;
    }
    const pending = this.#loadRuntime(runtimeId)
      .then((runtime) => {
        const current = this.#runtimes.get(runtimeId);
        if (current) {
          return current;
        }
        this.#runtimes.set(runtimeId, runtime);
        return runtime;
      })
      .finally(() => {
        this.#loading.delete(runtimeId);
      });
    this.#loading.set(runtimeId, pending);
    return pending;
  }

  async #loadRuntime(runtimeId: string): Promise<AppServerRuntime> {
    const directory = path.join(this.#dataDir, "runtimes", runtimeId);
    const metadataPath = path.join(directory, RUNTIME_METADATA_FILE);
    let metadata: RuntimeMetadata;
    try {
      metadata = JSON.parse(await readFile(metadataPath, "utf8")) as RuntimeMetadata;
    } catch (error) {
      throw new BrokerError(
        "runtime_not_found",
        `Cannot read runtime ${runtimeId}: ${errorMessage(error)}`,
      );
    }
    if (
      metadata.version !== 1 ||
      metadata.runtimeId !== runtimeId ||
      (metadata.access !== "read-only" && metadata.access !== "workspace-write" &&
        !(metadata.access === "danger-full-access" && metadata.inherited?.access === metadata.access)) ||
      !metadata.route ||
      (metadata.route.maxAccess === "inherit") !== !!metadata.inherited ||
      runtimeIdFor(metadata.route, metadata.access, metadata.inherited) !== runtimeId
    ) {
      throw new BrokerError("invalid_runtime", `Runtime metadata ${runtimeId} is invalid`);
    }
    return new AppServerRuntime(
      { metadata, directory, process: this.#process },
      this.#environment,
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.#runtimes.values()].map((runtime) => runtime.stop()));
    this.#runtimes.clear();
  }
}
