## 变更说明

<!-- 简述本次改了什么、为什么要改 -->

## 验证方式

<!-- 说明跑过的本地检查或手工验证 -->

## 自查清单（按需勾选）

- [ ] 涉及数据库结构变更：已包含幂等迁移（`apps/server/drizzle/`）
- [ ] 涉及 CLI 行为变更：已同步 `CLI_VERSION`（`packages/shared/src/version.ts` 与 `apps/cli/package.json`）
- [ ] 涉及内置平台指南变更：已递增 `PLATFORM_GUIDE_VERSION`
- [ ] 涉及容器构建变更：`Dockerfile` 与 `Dockerfile_cn` 已同步维护
