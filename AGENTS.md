# 仓库说明

本仓库的主要产品是 `packages/broker`（MixAgents Broker），一个 Codex 插件，把子任务交给其他 provider 上的 Codex App Server worker，有外部用户和贡献者。修改前先读包内的 `AGENTS.md`；`docs/design.md` 是设计说明，`test/` 下是基于 fake App Server 的离线测试，`test/codex/` 下是对真实 Codex 的集成检查。`src/` 由 `npm run build` 编译到 `plugin/mixagents-broker/dist`（npm 发布目录，不进 git），所以提交只包含 `src/` 的改动。发布改版本号时用 `npm --prefix packages/broker run version:sync -- <semver>` 同步四个清单文件（含根目录 `.agents/plugins/marketplace.json`），`test/release.test.mjs` 会校验一致。

归档与保留项（改动 Broker 时无需触碰）：`packages/pi-dsh-mimic` 是已冻结的 Pi 扩展，只修缺陷不加功能，不要删改其 `package.json` `files` 列出的文档（`test/manifest.test.ts` 会校验）；根目录 `prompts/install-with-codex.md` 是旧方案遗留说明，仍有外部 raw URL 访问，予以保留。

## 检查

在仓库根目录运行（首次先 `npm --prefix <package> ci`）：

```bash
npm --prefix packages/broker run check
npm --prefix packages/broker run pack:check
```

改动 `packages/pi-dsh-mimic` 时运行对应的 `check` 和 `pack:check`。这些检查完全离线。Broker 另有 `npm --prefix packages/broker run test:codex`，用 `PATH` 上真实的 `codex` 和测试内置 mock provider 运行（同样离线、无需凭据）；改动与 App Server 交互的代码时运行它，CI 每周和每个 Broker PR 也会运行。

凡是调用真实 provider 的操作（如 live smoke test）都会产生费用并把数据发给第三方，须先得到维护者同意。

包内用户可见的变化在维护者侧要同步包内的中文和英文 README（`README.zh-CN.md` 与 `README.md`）；外部 PR 只需改一门语言，另一门由维护者补齐。根目录的 `README.md` 与 `README.en.md` 仅在仓库定位、安装入口或顶层导航变化时更新。

## 在 GitHub 上回复

在本仓库的 GitHub Issue、PR 或 Discussion 中，若一条评论或 review 回复完全由 AI Agent 独立起草并直接发送，末尾另起一行标注 `由 <当次实际模型名> 回复`。用户参与该回复的拟稿、内容选择、修改或审阅时，不添加任何 AI 或模型标识。普通聊天、commit message、仓库正文和其他仓库不适用这条规则。
