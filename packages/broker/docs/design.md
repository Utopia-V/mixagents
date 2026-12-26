[README](../README.md) · [简体中文 README](../README.zh-CN.md) · [Security](../SECURITY.md)

# Broker design

## Why workers run as separate App Server processes

Codex pins native subagents to the parent session's model provider ([openai/codex#39299](https://github.com/openai/codex/pull/39299), shipped in Codex 0.149.0; [subagents docs](https://learn.chatgpt.com/docs/agent-configuration/subagents)). A custom role can override the model name, but the request still goes to the parent's provider (confirmed across 13 configurations in our [2026-11-20 probe on Codex 0.166](app-server-backend-probe-2026-09-03.md#re-run-on-codex-0166-2026-11-20)). [openai/codex#40858](https://github.com/openai/codex/issues/40858) requests per-child providers and remains open.

To run a worker on another provider, Broker starts a separate Codex App Server process configured for that route and delegates the model loop, tool execution, sandboxing, thread history, interruption, and recovery to App Server. Broker only routes calls, injects the route's credentials, enforces workspace/permission rules, and exposes six MCP tools. If Codex adds native per-child providers upstream, users can drop Broker altogether.

## Tools

| Tool | Purpose |
| --- | --- |
| `routes` | Lists configured routes (id, description, provider, model, tags, access limit, credential availability, default flag, and `effectiveAccess` for `inherit` routes). Offline. |
| `spawn_agent` | Creates a worker thread on one route with `task`, absolute `cwd`, and optional `access`, then starts its first turn. |
| `send` | Steers an active turn, or starts a follow-up turn on the same thread once the previous turn finishes. |
| `wait_agent` | Waits for 1–8 agents and returns `{ timedOut, agents }`. |
| `interrupt_agent` | Calls `turn/interrupt` on the active turn while keeping the thread reusable. |
| `list_agents` | Lists workers stored in Broker's local runtimes for post-restart recovery. |

Tool arguments accept a configured route id (never endpoints, headers, credentials, or provider definitions), so a model cannot redirect traffic to an unconfigured host. If a route cannot satisfy its configured provider, model, workspace, or access boundary, the call fails instead of falling back to another route. Edits to `broker.json` or `credentials.json` reload automatically on `routes` and `spawn_agent` without interrupting running workers.

### Snapshots and statuses

Every agent-returning tool produces:

| Field | Present |
| --- | --- |
| `agentId` | always (`broker:<runtimeId>:<threadId>`) |
| `route`, `provider`, `model` | always |
| `status` | `starting`, `running`, `completed`, `failed`, `interrupted`, or `not_found` |
| `output` | when `completed` (latest turn's final assistant text) |
| `error` | when `failed` |
| `idleMs` | when `starting` or `running` and owned by this process (ms since last App Server message for the thread) |

`completed`, `failed`, and `interrupted` describe the latest turn, not the lifetime of the thread: `send` can always start another turn. `idleMs` is a raw measurement with no built-in timeout; the controller decides whether silence is normal for the task.

`wait_agent` returns immediately if any target is already terminal; otherwise it waits until a target changes state or `timeoutMs` expires (default `30000`, rejected above `120000`). `interrupt_agent` ignores subsequent notifications from the interrupted turn and sets `providerMayContinue: true` when the turn was active, because the upstream HTTP request may continue billing.

## Cross-chat sharing and writer locks

Each Codex chat runs its own Broker process, and multiple Brokers can share one data directory. App Server allows only one writer per thread: the owning process holds the thread's writer lock until exit, and `thread/resume` from another process fails with an active-writer error.

To avoid stealing ownership, `list_agents` and `wait_agent` read threads owned by other chats via `thread/read` without resuming them (`wait_agent` polls every 500 ms and omits `idleMs`). Because App Server reports both a live foreign turn and a dead owner's unfinished turn identically (`notLoaded`, latest turn `interrupted`, no `completedAt`), Broker probes the lock once with `thread/resume` in that case only: an active-writer error confirms a live owner (`running`), while success confirms the old owner died and transfers ownership to this process. `send` and `interrupt_agent` fail with `agent_owned_elsewhere` while a live owner holds the lock and resume the thread once that owner exits.

## Approvals and inherited permissions

### Inherited routes (`maxAccess: "inherit"`)

Inherited routes read Codex's experimental [sandbox request metadata](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/codex-mcp/README.md#sandbox-request-metadata) from MCP `tools/call` `_meta`, separate from model arguments. Broker accepts only exact built-in local profiles (`disabled` or standard `managed` restricted profiles, including extra `writable_roots` / `--add-dir` entries); custom deny rules or unknown fields make the route report `inheritance_unavailable`.

Broker passes the matching native sandbox and writable roots to App Server on both `thread/start` and `thread/resume`, and verifies the returned sandbox and approval policy before calling `turn/start`. Because MCP `_meta` does not include the parent's approval policy:

- `read-only` and `workspace-write` run with `approvalPolicy: "never"` and reject any approval request so workers cannot escalate out of their sandbox.
- `danger-full-access` runs with `approvalPolicy: "untrusted"` (while keeping `config.toml` at `approval_policy = "on-request"` for `--strict-config` compatibility), relaying untrusted command and file-change approvals through `wait_agent` (and declining them if the host has no elicitation).

The runtime identity hashes the route, chosen access, and a digest of the calling `threadId`, launcher, and full sandbox state. Every operation (including `list_agents` and `wait_agent`) checks that binding before starting or resuming a runtime.

### Fixed routes

Fixed routes run with `approval_policy = "on-request"` in either `read-only` (default) or `workspace-write`. When App Server sends an approval or user-input request, Broker queues it and relays it via MCP elicitation during `wait_agent`:

- Command and file-change approvals show the command/directory/reason and warn that approving executes once outside the sandbox.
- Requests for extra permissions, network access, read-only file edits, new writable roots (`grantRoot`), and secret user-input questions are rejected without prompting.
- If the host does not support elicitation, or `interrupt_agent` runs while a request is pending, Broker declines the request. `send` rejects new input while an interaction is pending.

## Workspace access

`cwd` is resolved to its canonical realpath.

- **Inherited routes**: `read-only` and `danger-full-access` accept any readable directory; `workspace-write` restricts `cwd` to the calling profile's writable roots.
- **Fixed routes**: `read-only` accepts any readable directory (since Codex's `read-only` sandbox does not isolate reads to `cwd`). `workspace-write` requires `cwd` to fall inside an MCP client root, a configured `workspaceRoots` entry, or a directory approved via elicitation for the current connection.

Workers edit the workspace directly; Broker never creates worktrees or merges changes.

## Runtime isolation, credentials, and recovery

Broker starts one App Server process per runtime identity, each with its own `CODEX_HOME`, `wire_api = "responses"`, and `multi_agent` / `multi_agent_v2` / `plugins` disabled so workers cannot recurse into Broker or subagents. Project instructions and skills in the workspace still apply.

The plugin launcher forwards `MIXAGENTS_BROKER_CREDENTIALS_JSON` and `MIXAGENTS_BROKER_CREDENTIALS_FILE`. Broker loads credentials in memory (direct env > `MIXAGENTS_BROKER_CREDENTIALS_JSON` > optional `0600` `credentials.json` beside `broker.json`), passes each runtime only the keys its route references plus an allowlisted OS/toolchain environment, and strips those keys and proxy variables from worker shell commands via `shell_environment_policy`.

App Server owns all conversation persistence; Broker stores only a small non-secret `runtime.json` beside each runtime's `config.toml`. Changing a route's provider, model, endpoint, credential names, or access produces a new runtime id for future workers while keeping existing agents recoverable under their original runtime id.

## Upstream Codex behavior Broker depends on

| Behavior | Covered by |
| --- | --- |
| Native subagents cannot override the parent's provider | [Backend probe](app-server-backend-probe-2026-09-03.md), re-run manually |
| Per-process provider, model, and `wire_api = "responses"` | `npm run test:codex` |
| `thread/start`, `turn/start`, `turn/steer`, `turn/interrupt`, `thread/list`, and notifications | `npm run test:codex` |
| Single-writer lock refusing `thread/resume` from another process | `npm run test:codex` (two Brokers on one data dir) |
| Sandbox escalations arriving as `item/commandExecution/requestApproval` | `npm run test:codex` |
| `shell_environment_policy` stripping route credentials from worker commands | `npm run test:codex` |
| `thread/read` (`includeTurns`) and `thread/resume` hydration | `npm run test:codex` (marked deprecated upstream in favor of `thread/turns/list`; see #15) |
| `codex/sandbox-state` MCP metadata and `approvalPolicy: "untrusted"` on `thread/start` / `thread/resume` | `npm run test:codex` (inherited route checks) |

Weekly CI runs `npm run test:codex` against the latest stable Codex build so upstream breaks surface quickly.

## Sources

- [OpenAI: Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [OpenAI: Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [OpenAI: Build plugins](https://learn.chatgpt.com/docs/build-plugins)
- [OpenAI: MCP](https://learn.chatgpt.com/docs/extend/mcp)
- [openai/codex#39299](https://github.com/openai/codex/pull/39299)
- [openai/codex#40858](https://github.com/openai/codex/issues/40858)
