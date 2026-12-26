# 参与贡献

## 先开 Issue 还是直接提 PR

- **修 bug、改文档、小改进**：直接提 PR。
- **加新工具或子包、改权限/配置格式、或几百行以上的大改动**：先开个简短 Issue 对一下方向再写，免得返工。

## 范围边界

`packages/broker` 的定位是一个轻量、零生产依赖的 Codex MCP 插件，尽量借用 Codex App Server 自带的生命周期，不往主包里塞 Web 控制台、独立数据库或常驻后台进程。想做图形界面或其他外围配套工具，欢迎开 Issue 讨论拆成独立子包或独立仓库。

一个 PR 只解决一件事。欢迎用 AI 辅助写代码，但提交前请亲自跑通真实场景，删掉与本次改动无关的防御代码和顺手重构，并在 PR 里写清楚实际验证过的环境。

## 文档与凭据

- 改动用户可见行为时，改你顺手的一门语言（中文或英文）即可，另一门语言和设计文档由维护者补齐。
- 不要把 API key、token 或未脱敏配置放进 Issue、commit 或 PR；如果已经泄露，先去供应商后台吊销或轮换。

## 本地检查

在仓库根目录运行（首次先 `npm --prefix packages/broker ci`）：

```bash
npm --prefix packages/broker run check
npm --prefix packages/broker run pack:check
```

这两项检查完全离线，不需要账号或密钥；`plugin/mixagents-broker/dist` 由构建生成，不用提交。如果改到了与 Codex App Server 交互的代码，再跑一遍：

```bash
npm --prefix packages/broker run test:codex
```

它会调用本机 `PATH` 上的 `codex` 和测试内置的 mock provider，同样不连外网、不产生费用。

（`packages/pi-dsh-mimic` 已冻结，只修 bug；改动它时跑 `npm --prefix packages/pi-dsh-mimic run check` 和 `pack:check`。）
