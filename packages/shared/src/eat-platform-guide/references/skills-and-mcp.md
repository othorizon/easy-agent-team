# Skill 与 MCP 工具调用

## 统一能力搜索（推荐入口）

遇到需要外部工具或团队内部规范的任务时，先用统一搜索按自然语言意图检索，不要盲目列全量或猜测工具名：

- `eat search "<意图或关键词>"`（MCP：`search_capabilities`）：分组返回匹配的 **MCP 工具** 与 **团队 Skill**，支持 `--type all|mcp|skill`、`--server <slug>`、`--subscribed`、`--limit <n>`、`--no-ai`。
- 搜到 MCP 工具后按「查参数 → 调用」两步走；搜到 Skill 后可直接 `eat skill read <slug>` 阅读全文。

## 团队 MCP 工具调用（HTTP MCP）

无需把团队 MCP 逐个写进本地客户端配置，直接通过 `eat mcp` 统一调用（服务端代注凭证并记录调用流量；`stdio` 类型的 MCP 暂只支持 `eat sync` 分发配置）：

- `eat mcp servers [--scope all|subscribed|unsubscribed]`（MCP：`list_mcp_servers`）：查看团队可见 MCP 服务、工具数与订阅状态。
- `eat mcp list <slug> [--refresh]`：列出某个 MCP 下的工具摘要。
- `eat mcp search "<意图>" [--server <slug>] [--subscribed]`：只搜索 MCP 工具。
- `eat mcp schema <slug>/<tool> [--json]`（MCP：`get_mcp_tool_schema`）：查看工具的必填/可选参数、类型、只读/破坏性提示及调用示例。
- `eat mcp call <slug>/<tool> ['{"k":"v"}'] [--arg k=v ...] [--input <file|->] [--out <file>] [--raw] [--json] [--timeout <sec>]`（MCP：`call_mcp_tool`）：调用工具。输出超过 20 KB 且未传 `--raw`/`--out` 时会自动落临时文件并给出路径，避免塞爆上下文。
- `eat mcp batch --input <file|-> [--json]`：批量并发调用（单批最多 10 条）。
- `eat mcp subscribe <slug> --reason "<用途>"`（MCP：`subscribe_mcp`）：申请订阅未授权的 MCP；`eat mcp unsubscribe <slug>` 退订或撤回。若返回待审批或待本人确认，请告知用户审批单 ID，通过后再重试。
- `eat mcp serve`：启动 EAT 自身的本地 stdio MCP server（给无 shell 环境的本机客户端接入用）。

## 团队 Skill

- `eat skill list` 查看团队 Skill；默认 100 条，`--search <词>`、`--scope subscribed|unsubscribed|mine`、`--kind bundled|private|experience` 筛选，`--limit <n>` 最多 1000。
- `eat skill read <slug>`（MCP：`read_skill`）：直接输出可见 Skill 的 `SKILL.md` 正文到标准输出（不落盘、无需先 sync）。
- `eat skill export <slug> --out <目录>` 下载完整 Skill，适合阅读附属文件或以它为基础另建 Skill。
- `eat skill push <目录>` 上传本地 Skill。修改别人的 Skill 时，使用自己的新 slug；只有原作者可以更新原 Skill。
- 推送不会自动订阅。运行 `eat skill subscribe <slug> [--reason "<用途>"]`（MCP：`subscribe_skill`）后才会随 `eat sync` 分发；`unsubscribe` 取消订阅。若用户开启了「CLI / MCP 本人确认」安全开关，CLI/MCP 发起的订阅与本人已有权限资源的申请会生成待确认单，需本人在网页或飞书卡片确认后生效。标记 `◆` 的捆绑 Skill 由管理员强制分发，成员不能单独退订。
- `eat sync` 同步已授权的 Skill 和 MCP 配置；同步落点与更新提示的处理见[同步与更新](updates.md)。内置 `eat-platform-guide` 始终分发，不手工编辑本地副本。

## 本地同步的 MCP 配置（`~/.eat/mcp.generated.json`）

`eat sync` 仍会把有权限的 MCP 配置渲染到 `~/.eat/mcp.generated.json`（供需要直连或 `stdio` 的客户端合并使用）。经网关分发的条目只包含个人专属 URL（形如 `<平台>/mcp/<名称>/<随机串>`）：

- 这条地址**等同于密钥**：不要提交进仓库（尤其是项目里的 `.mcp.json`）、不要贴进对话记录、日志或工单。
- 它只对当前用户有效；退订后立即作废，重新拿到权限会换成新的一条，届时重跑一次 `eat sync` 即可。
- 连不上时报 `MCP_GATEWAY_URL_INVALID` 说明地址已失效（多半是订阅被取消或重新授权过）——重跑 `eat sync` 取新地址，别反复重试旧的。
