[English](README.en.md)

# mixagents

这个仓库主要维护 **MixAgents Broker**，一个让 Codex 把子任务分给其他模型供应商的插件；主会话继续用原来的模型，互不干扰。仓库里还留着一个和 Broker 无关的小扩展 `pi-dsh-mimic`（给 Pi coding agent 用，现已冻结）。

## MixAgents Broker

Codex 原生的 subagent 只能走主会话同一个 provider。Broker 由 `$broker` Skill 和一个本地 MCP server 组成：你提前把不同供应商和模型配成 route，派活时 Broker 会给选中的 route 单独起一个 Codex App Server 跑完，再把结果带回主对话。

通过本仓库的 marketplace 安装（对应 npm 包 [`mixagents-broker`](https://www.npmjs.com/package/mixagents-broker)）：

```bash
codex plugin marketplace add Utopia-V/mixagents
codex plugin add mixagents-broker@mixagents
```

装完后配好 route 和密钥就能用，具体步骤见 [Broker 使用说明](packages/broker/README.zh-CN.md)（[English](packages/broker/README.md)）。数据流向和本地权限边界见 [Broker 安全说明](packages/broker/SECURITY.md)。

## pi-dsh-mimic

给 [Pi](https://github.com/earendil-works/pi) 用的独立扩展：

```bash
pi install npm:pi-dsh-mimic
```

它只改 DeepSeek V4 Pro 新 session 的第一轮请求，第一轮拿到正常回复后切回 Pi 原生请求和完整工具集。2026 年 8 月在我们自建的长程维护任务上，默认 Pi 92 分，加上它四次跑在 96–98 分。目前只修 bug，[维护状态](packages/pi-dsh-mimic/README.zh-CN.md#维护状态)见包内说明。

[使用说明](packages/pi-dsh-mimic/README.zh-CN.md) · [实验与设计](packages/pi-dsh-mimic/docs/advanced.zh-CN.md) · [安全说明](packages/pi-dsh-mimic/SECURITY.md)

## 其他

最早基于 Hook 的 Codex DeepSeek Subagent 只适用于 Codex 0.148.x 及更早版本，已从主分支移除，旧代码留在 tag [`codex-deepseek-subagent-final`](https://github.com/Utopia-V/mixagents/tree/codex-deepseek-subagent-final/packages/codex-deepseek-subagent)。

提 Issue 或 PR 前可以先看[贡献说明](.github/CONTRIBUTING.md)，安全问题报告方式见 [SECURITY.md](SECURITY.md)。本项目是独立社区项目，与 OpenAI、DeepSeek、Pi、OpenCode 没有隶属关系。
