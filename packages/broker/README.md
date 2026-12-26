[简体中文](README.zh-CN.md) · [Security](SECURITY.md) · [Design](docs/design.md)

# MixAgents Broker

MixAgents Broker lets a Codex session delegate subtasks to workers on other model providers while keeping the main chat on its original provider. You define routes in JSON; the `$broker` Skill picks one, and the local MCP server runs a separate Codex App Server process on that route and returns its final reply.

## Alternatives

Codex native subagents always inherit the parent's provider ([subagents docs](https://learn.chatgpt.com/docs/agent-configuration/subagents)). If you want multiple providers in Codex, there are three common setups:

- **Broker**: the main session talks directly to your primary provider with no proxy in front, and each delegated task runs in its own Codex App Server process on another provider.
- **Local gateway**: puts multiple providers behind one Codex provider entry so native subagents can switch by model name, at the cost of routing main-session traffic through the gateway too.
- **Whole-session switching**: swap providers manually or with a tool like cc-switch so the entire session uses one provider at a time (see [Coexisting with cc-switch](#coexisting-with-cc-switch)).

## Requirements

- Codex `0.149.0+` (plugins and App Server)
- Node.js `22.19.0+`
- Provider endpoints compatible with the OpenAI Responses API, plus API keys

Weekly CI runs Broker against the latest stable Codex with a local mock provider to catch upstream App Server protocol changes.

## Install

Add the marketplace and install the plugin (or install **MixAgents Broker** from the **MixAgents** source in the Codex Plugins UI), then open a new Codex task:

```bash
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

### Coexisting with cc-switch

Whenever cc-switch changes your Codex provider, it regenerates `~/.codex/config.toml` and drops plugin registrations that are not in its common config snippet. Add both blocks below to your cc-switch Codex common config and enable "apply common config" (应用通用配置) on each provider:

```toml
[marketplaces.mixagents]
source_type = "git"
source = "https://github.com/Utopia-V/mixagents.git"

[plugins."mixagents-broker@mixagents"]
enabled = true
```

Check `codex plugin list` after switching. If the plugin was already dropped, reinstall in this order (the first line clears any stale marketplace entry that causes `already added from a different source`):

```bash
codex plugin marketplace remove mixagents
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

Restart Codex if `$broker` still does not show up.

## Configure routes

Create your config file (or override its path with `MIXAGENTS_BROKER_CONFIG`):

- Linux / macOS: `~/.config/mixagents/broker.json`
- Windows: `%APPDATA%\MixAgents\broker.json`

Example (see [examples/broker.example.json](examples/broker.example.json)):

```json
{
  "defaultRoute": "opencode-deepseek-flash",
  "routes": {
    "opencode-deepseek-flash": {
      "description": "Fast worker for review, extraction, and coding tasks.",
      "provider": "opencode_go",
      "providerName": "OpenCode Go",
      "model": "deepseek-v4.1-flash",
      "contextWindow": 1000000,
      "baseUrl": "https://opencode.ai/inference/go/openai/v1",
      "envKey": "OPENCODE_API_KEY",
      "tags": ["fast", "low-cost", "coding"],
      "maxAccess": "workspace-write",
      "reasoningEffort": "high"
    }
  }
}
```

This example points at [OpenCode Go's Codex Responses endpoint](https://opencode.ai/docs/console/harnesses/codex), which translates Responses requests for models like DeepSeek V4.1 Flash. DeepSeek's direct API currently documents Chat Completions and Anthropic endpoints only, and has not been verified here.

Edits to `broker.json` or `credentials.json` take effect on the next `routes` or `spawn_agent` call without restarting Codex.

`read-only` tasks run in any readable absolute directory with no prompt. `workspace-write` tasks check `workspaceRoots` and MCP client roots first, then prompt once per connection for unlisted directories (never saved to disk); clients without elicitation need `workspaceRoots` set explicitly for `workspace-write`.

Runtime state lives in `~/.local/state/mixagents-broker` (`%LOCALAPPDATA%\MixAgents\Broker` on Windows), overridable via `MIXAGENTS_BROKER_DATA_DIR`. Broker resolves `codex` automatically (including the native `codex.exe` inside npm installations on Windows); set top-level `codexBin` or `MIXAGENTS_BROKER_CODEX_BIN` if auto-detection fails.

### Access modes and inheriting the host sandbox

Fixed routes default to `read-only`; set `"maxAccess": "workspace-write"` to allow explicit write requests.

On a trusted route, setting `"maxAccess": "inherit"` follows the calling Codex session's built-in sandbox metadata (Codex `0.179+`) so you don't need `workspaceRoots` or directory prompts for nested worktrees:

| Calling session | Worker when `access` is omitted |
| --- | --- |
| Read-only | Read-only, no writes (`approvalPolicy: "never"`) |
| Workspace-write | Uses the parent's writable roots, including nested worktrees (`approvalPolicy: "never"`) |
| Full access | Unsandboxed, with `approvalPolicy: "untrusted"` so untrusted commands and writes still ask for approval |

You can narrow any single call with `access: "read-only"` or `"workspace-write"`, and tool arguments can never request full access. Because Codex MCP metadata does not carry the parent's approval policy, sandboxed modes use `never` to block sandbox escapes, while full access uses `untrusted` so a worker cannot bypass a parent's approval gate. Inherited workers stay bound to their calling thread and sandbox profile; if either changes, spawn a new worker. If the host sends no metadata or an unrecognized sandbox policy, `routes` reports `inheritance_unavailable` and blocks dispatch.

## Configure credentials

Credentials map route environment-variable names to secrets in a JSON object (see [examples/credentials.example.json](examples/credentials.example.json)):

```json
{
  "OPENCODE_API_KEY": "<secret>",
  "ANOTHER_PROVIDER_KEY": "<secret>"
}
```

Choose whichever fits your setup (precedence when both exist: direct env vars > `MIXAGENTS_BROKER_CREDENTIALS_JSON` > `credentials.json`):

- **Credentials file** (easiest on Codex Desktop): save `credentials.json` beside `broker.json`, or point `MIXAGENTS_BROKER_CREDENTIALS_FILE` at it. On Linux and macOS it must be owner-only (`chmod 600`), or Broker refuses to load it.
- **Environment variables** (stronger cross-route isolation): pass `MIXAGENTS_BROKER_CREDENTIALS_JSON` or individual variables from your launcher or secret manager.

Keep secrets out of `broker.json`, prompts, shell history, and git. Broker expands credentials in memory, passes each runtime only its own route's keys, and filters them out of worker shell commands. Disk-stored `credentials.json` shares the same local read surface as `~/.codex/auth.json`; see [SECURITY.md](SECURITY.md#credentials) for the tradeoff.

## Use

Target a specific route:

```text
$broker Use opencode-deepseek-flash to review this module and return the three most important findings.
```

Or let Broker choose from descriptions and tags:

```text
$broker Delegate this extraction task to a configured low-cost worker.
```

Before dispatch, the controller prints the chosen provider and model. Only the assignment and whatever files the worker reads go to that provider; the parent chat is not copied. Workers edit the supplied `cwd` directly without creating worktrees. See [SECURITY.md](SECURITY.md) for data and permission boundaries, and [docs/design.md](docs/design.md) for the six-tool contract and cross-chat locking behavior.

## Linux sandbox

Ubuntu 24.04 restricts unprivileged user namespaces via AppArmor (`kernel.apparmor_restrict_unprivileged_userns=1`), which prevents Codex's bubblewrap sandbox from starting (`bwrap: loopback: Failed RTM_NEWADDR`). This affects Codex itself; see OpenAI's [sandboxing guide](https://learn.chatgpt.com/docs/sandboxing) for the `bwrap-userns-restrict` AppArmor profile (tracked in [openai/codex#29908](https://github.com/openai/codex/issues/29908) and [openai/codex#38715](https://github.com/openai/codex/issues/38715)).

## Update or remove

```bash
codex plugin marketplace upgrade mixagents
codex plugin add mixagents-broker@mixagents
```

```bash
codex plugin remove mixagents-broker@mixagents
```

## Develop

```bash
cd packages/broker
npm ci
npm run check       # typecheck + offline tests against fake App Server
npm run pack:check  # inspect npm tarball contents
npm run test:codex  # offline integration tests against real `codex` + local mock provider
```

The published runtime has zero production dependencies; `npm run build` compiles `src/` into `plugin/mixagents-broker/dist/` (not committed).
