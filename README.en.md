[简体中文](README.md)

# mixagents

This repository is home to **MixAgents Broker**, a Codex plugin for handing subtasks to workers on other model providers while keeping the main Codex session on its own model. It also keeps `pi-dsh-mimic`, a small, frozen extension for the Pi coding agent.

## MixAgents Broker

Codex native subagents always use the parent session's provider. Broker adds a `$broker` Skill and a local MCP server: you configure routes for other providers and models, and when you delegate a task, Broker runs a separate Codex App Server process on that route and returns the result to the main chat.

Install via this repository's marketplace (published on npm as [`mixagents-broker`](https://www.npmjs.com/package/mixagents-broker)):

```bash
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

Configure routes and credentials after installing; see the [Broker guide](packages/broker/README.md) ([简体中文](packages/broker/README.zh-CN.md)) and [Broker security notes](packages/broker/SECURITY.md).

## pi-dsh-mimic

Standalone extension for [Pi](https://github.com/earendil-works/pi):

```bash
pi install npm:pi-dsh-mimic
```

It modifies only the first request of a new DeepSeek V4 Pro session and restores Pi's normal request format and full toolset right after the first valid reply. Tested in August 2026 on an internal long-horizon maintenance task, it scored 96–98 across four runs versus 92 for default Pi. Bug fixes only; see [maintenance status](packages/pi-dsh-mimic/README.md#maintenance-status).

[Guide](packages/pi-dsh-mimic/README.md) · [Experiments and design](packages/pi-dsh-mimic/docs/advanced.md) · [Security](packages/pi-dsh-mimic/SECURITY.md)

## Other

The earlier Hook-based Codex DeepSeek Subagent worked only up to Codex 0.148.x and has been removed from `main`; old files remain at tag [`codex-deepseek-subagent-final`](https://github.com/Utopia-V/mixagents/tree/codex-deepseek-subagent-final/packages/codex-deepseek-subagent).

Read [contributing](.github/CONTRIBUTING.md) before opening a PR, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities. Independent community project, not affiliated with OpenAI, DeepSeek, Pi, or OpenCode.
