import { stat } from "node:fs/promises";
import { type AppServerRuntime, encodeAgentId, parseAgentId, RuntimeManager } from "../app-server.js";
import type { Access, AgentStatus, BrokerConfig, ProcessSpec, ThreadRecord } from "../types.js";

export interface Session {
  agentId: string;
  route: string;
  provider: string;
  model: string;
  access: Access;
  status: AgentStatus | "unknown";
  title: string;
  cwd: string;
  cwdMissing?: true;
  updatedAt: number;
}

interface SessionList {
  sessions: Session[];
  warnings: string[];
}

function titleFor(thread: ThreadRecord): string {
  for (const text of [thread.name, thread.preview]) {
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return thread.id;
}

async function each<T>(items: T[], limit: number, visit: (item: T) => Promise<void>): Promise<void> {
  const pending = items.values();
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (const item of pending) await visit(item);
    }),
  );
}

export class SessionReader {
  readonly #runtimes: RuntimeManager;
  readonly #settled = new Map<string, { status: AgentStatus; updatedAt: number; expires: number }>();
  #listing: Promise<SessionList> | undefined;
  #closed = false;

  constructor(
    config: BrokerConfig,
    options: { environment?: NodeJS.ProcessEnv; processOverride?: ProcessSpec } = {},
  ) {
    this.#runtimes = new RuntimeManager(
      config.dataDir,
      config.codexBin,
      options.environment,
      options.processOverride,
      "observer",
    );
  }

  async list(): Promise<SessionList> {
    if (this.#closed) throw new Error("Session reader closed");
    this.#listing ??= this.#list().finally(() => {
      this.#listing = undefined;
    });
    return this.#listing;
  }

  async #status(
    runtime: AppServerRuntime,
    threadId: string,
    session: Session,
    cacheable: boolean,
  ): Promise<AgentStatus> {
    const { agentId, updatedAt } = session;
    const cached = this.#settled.get(agentId);
    if (cacheable && cached?.updatedAt === updatedAt) return cached.status;
    this.#settled.delete(agentId);
    const { status } = await runtime.snapshotFor(threadId);
    if (cacheable && (status === "completed" || status === "interrupted" || status === "failed")) {
      this.#settled.set(agentId, { status, updatedAt, expires: Date.now() + 30_000 });
    }
    return status;
  }

  async #list(): Promise<SessionList> {
    const sessions: Session[] = [];
    const warnings: string[] = [];
    const now = Date.now();
    for (const [id, cached] of this.#settled) {
      if (cached.expires <= now) this.#settled.delete(id);
    }
    // Discover new runtime identities on every refresh. Bound both startup
    // and history reads, including any short-lived writer-lock probes.
    await each(await this.#runtimes.all(), 2, async (runtime) => {
      if (this.#closed) return;
      let threads: ThreadRecord[];
      try {
        threads = await runtime.listThreads();
      } catch {
        warnings.push(`Cannot list sessions for ${runtime.runtimeId}`);
        return;
      }
      // A follow-up can advance recencyAt without changing updatedAt.
      // Both have second precision. Recheck the newest threads every time.
      const recent = new Set(threads.slice(0, 8));
      await each(threads, 4, async (thread) => {
        if (this.#closed) return;
        let agentId: string;
        try {
          agentId = encodeAgentId(runtime.runtimeId, thread.id);
          parseAgentId(agentId);
        } catch {
          warnings.push(`Invalid session in ${runtime.runtimeId}`);
          return;
        }
        if (thread.modelProvider !== runtime.route.provider) return;
        const updatedAt = Math.max(thread.updatedAt ?? 0, thread.recencyAt ?? 0) * 1000;
        const session: Session = {
          agentId,
          route: runtime.route.id,
          provider: runtime.route.provider,
          model: runtime.route.model,
          access: runtime.access,
          title: titleFor(thread),
          cwd: typeof thread.cwd === "string" ? thread.cwd : "",
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          status: "unknown",
        };
        if (!session.cwd || !(await stat(session.cwd).then((info) => info.isDirectory(), () => false))) {
          session.cwdMissing = true;
        }
        const cacheable = !recent.has(thread) && !!thread.recencyAt && now - updatedAt > 2_000;
        try {
          session.status = await this.#status(runtime, thread.id, session, cacheable);
        } catch {
          warnings.push(`Cannot read status for ${agentId}`);
        }
        sessions.push(session);
      });
    });
    sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.agentId.localeCompare(b.agentId));
    return { sessions, warnings };
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#runtimes.close();
    await this.#listing;
    this.#settled.clear();
  }
}
