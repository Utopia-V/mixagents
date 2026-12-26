# MixAgents Broker security

[README](README.md) · [简体中文 README](README.zh-CN.md) · [Design](docs/design.md)

## Provider traffic

Each route pins one provider and model. When you call `spawn_agent`, that provider receives the `task` text, any files the worker reads, and tool outputs, billed to your account with that provider just like any Codex session. The parent chat history is not copied automatically. If a route cannot run on its exact provider and model, Broker fails rather than falling back to another route.

## Credentials

Routes reference credentials by environment-variable name, never inline values. Broker loads them in memory with this precedence:

1. Direct environment variables or `MIXAGENTS_BROKER_CREDENTIALS_JSON` (a JSON object mapping variable names to secrets) passed to the process starting Codex.
2. An optional `credentials.json` file in the same format beside `broker.json` (or at `MIXAGENTS_BROKER_CREDENTIALS_FILE`). On POSIX systems, Broker refuses to read the file if group or others have any access (`chmod 600` required).

Each App Server process gets only the keys its route references. Credentials never enter tool arguments, prompts, or stored runtime metadata, and the worker's `shell_environment_policy` strips route keys, credential-like names, and proxy variables from model-run shell commands.

The two sources differ on disk isolation:

- **Environment variables** stay off disk and are stripped from worker shell commands. Exclude `MIXAGENTS_BROKER_CREDENTIALS_JSON` from the parent Codex session's `shell_environment_policy` and inject it from a launcher or secret manager rather than shell history.
- **`credentials.json`** sits on disk in the same threat surface as `~/.codex/auth.json`. Codex's `read-only` sandbox does not block reads outside `cwd`, so on a multi-route setup a worker on one provider could read another route's key from disk. Use environment injection if cross-route key isolation matters.

## Workspace access

For `workspace-write` on fixed routes, Broker only starts a worker inside a directory allowed by `workspaceRoots`, MCP client roots, or a per-connection user approval prompt (held in memory only). Declining starts no worker.

Read-only dispatches run in any readable absolute directory without a prompt, because Codex's `read-only` sandbox already allows reads outside `cwd`. Use a container, separate OS user, or dedicated machine if other local files must stay unreachable.

## Sandbox and approvals

Fixed routes run workers in Codex's `read-only` sandbox unless the call requests `workspace-write` and the route's `maxAccess` permits it. When a worker asks to run a command or change a file outside its sandbox, Broker relays an approval prompt during `wait_agent`; approving runs that action once outside the sandbox with your OS user's permissions. Requests for extra permissions or network access, file changes on read-only workers, and secret user-input questions are always rejected without prompting.

On routes with `maxAccess: "inherit"`, Broker delegates the calling Codex session's built-in sandbox metadata to the worker. Enable this only for trusted local stdio clients and trusted providers:

- Sandboxed inherited modes (`read-only` and `workspace-write`) use `approvalPolicy: "never"` and reject all approval requests so workers cannot ask for sandbox escapes.
- Full-access inherited sessions (`danger-full-access`) run unsandboxed with `approvalPolicy: "untrusted"`, so untrusted commands and writes still require user approval (and are declined when the host has no elicitation). That keeps a child from bypassing the parent's approval policy.
- Inherited workers stay bound to the calling thread, launcher, and sandbox state; another thread or a downgraded sandbox cannot resume or control them through Broker.

On Linux, Codex's sandbox needs unprivileged user namespaces; see [README](README.md#linux-sandbox) when those are restricted.

## Stored data

Broker's state directory (`~/.local/state/mixagents-broker`, `%LOCALAPPDATA%\MixAgents\Broker`, or `MIXAGENTS_BROKER_DATA_DIR`) stores each worker's App Server thread history (assignments, read files, command outputs, and replies) with `0700`/`0600` permissions on POSIX. Treat it as private local data.

## Interruption

`interrupt_agent` stops the local turn immediately, but an in-flight provider request may still finish and be billed.

## Reporting

See the repository's [SECURITY.md](../../SECURITY.md).
