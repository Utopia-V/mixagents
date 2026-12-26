# MixAgents Broker security

[README](README.md) · [简体中文](README.zh-CN.md) · [Design](docs/design.md)

## What is sent to the provider

Each route fixes a provider and a model. `spawn_agent` sends that provider the
assignment the controller wrote, including any context it chose to put there;
the rest of the controller's conversation is not copied. While the worker runs,
the provider also receives the files it reads and the results of the commands
it runs, as with any Codex session. The provider bills that usage under your
account with it.

The controller names the route's provider and model before it dispatches.
Broker never moves a worker to another route or model; when the configured one
cannot be used, the call fails.

## Credentials

Routes refer to credentials by environment-variable name. Broker loads them in
memory from two optional sources, with environment variables taking precedence:

1. Direct environment variables or `MIXAGENTS_BROKER_CREDENTIALS_JSON` (a JSON
   object mapping variable names to secrets) passed to the process that starts
   Codex.
2. An optional `credentials.json` file in the same format beside `broker.json`
   (or at `MIXAGENTS_BROKER_CREDENTIALS_FILE`). On POSIX systems, Broker
   refuses to read a credentials file accessible to group or others (`chmod 600`
   is required).

Broker gives each App Server process only the variables its route references.
Tool arguments, assignments and Broker's stored metadata never carry
credentials, and a worker's shell commands run without the route credential,
other credential-like variables or proxy variables.

There is a real isolation difference between the two sources. Environment
variables stay out of the filesystem and are filtered out of worker shell
commands (still exclude `MIXAGENTS_BROKER_CREDENTIALS_JSON` from the
controller's own `shell_environment_policy` and inject it via a launcher or
secret manager rather than shell history). A `credentials.json` file sits on
disk in the same threat surface as `~/.codex/auth.json`: Codex's `read-only`
sandbox does not guarantee files outside `cwd` are unreadable, so a worker on
one provider could read another route's key from disk if you configure multiple
routes. Prefer environment injection when cross-route key isolation matters.

## Workspace authorisation

For fixed routes with `workspace-write` dispatches, Broker starts a worker only
in a directory the user has allowed: a root the MCP client advertises, a
`workspaceRoots` entry in `broker.json`, or a directory the user approves when
Broker asks. That approval covers the directory's canonical path and its
descendants for the current MCP connection, and is kept only in memory.
Declining starts no worker.

Read-only dispatches accept any readable absolute directory without a directory
prompt, because Codex's `read-only` sandbox does not prevent reads outside
`cwd` anyway. Use a container, a separate user account or a dedicated workspace
when other local files must stay out of the provider's reach.

## Sandbox and approvals

An operator who sets `maxAccess` to `inherit` on a route delegates the
calling Codex sandbox to that provider. Only use this with trusted local
stdio clients and trusted providers. A full-access caller starts an
unsandboxed worker with `approvalPolicy: "untrusted"`, so untrusted commands
and file writes still go through host approval (and are declined when the host
cannot show approvals) instead of bypassing the parent's approval gate. The
built-in read-only profile still allows reads outside the workspace.

The local MCP client supplies authority on each tool call. A client that can
forge the transport can impersonate the host. Do not expose the server to
untrusted clients. Sandboxed inherited workers (`read-only` and
`workspace-write`) use `approvalPolicy: "never"` and cannot request sandbox
exceptions. Another thread or a changed sandbox cannot resume or control
inherited workers through Broker. Other programs running as the same OS user
can still access local history.

Workers on fixed routes run in Codex's `read-only` sandbox unless the call asks for
`workspace-write` and the route's `maxAccess` allows it. A `workspace-write`
worker edits the workspace directly; Broker does not merge or revert its
changes.

When a worker wants to run a command or change a file that its sandbox does not
allow, Broker shows the user an approval prompt. Approving runs that command or
change once outside the sandbox, with your user account's permissions, whatever
the worker's access level. The prompt is where you decide that. Requests for
extra permissions or network access, and file changes on a read-only worker,
are declined without a prompt. Questions marked secret are never relayed, so a
worker cannot collect a password or key through Broker.

On Linux, Codex's sandbox needs unprivileged user namespaces; where they are
restricted, workers cannot run commands at all. See the
[README](README.md#linux-sandbox) for the symptom and the fixes OpenAI
documents.

## Stored data

Broker's data directory (`~/.local/state/mixagents-broker` on Linux and macOS,
`%LOCALAPPDATA%\MixAgents\Broker` on Windows, or `MIXAGENTS_BROKER_DATA_DIR`)
holds each worker's App Server history: the assignment, what the worker read
and ran, and its replies. Broker restricts the directory to your user where the
platform has POSIX permissions. Treat it as private user data.

## Interruption

`interrupt_agent` stops the worker's turn on your machine. The request already
sent to the provider may run to completion and be billed.

## Reporting

Report problems as described in the repository's [SECURITY.md](../../SECURITY.md).
