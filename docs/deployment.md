# 部署文档

平台形态：**一个容器 + 一个 PostgreSQL**。容器内是 NestJS 单体（API + 控制台静态托管），
启动时自动执行数据库迁移与种子（均幂等）。推荐部署在 Dokploy 上——平台自己也吃自己的狗粮。

## 1. 前置准备

| 项 | 说明 |
|---|---|
| Dokploy 环境 | 或任何能跑 Docker 镜像的地方 |
| PostgreSQL 14+ | **必须持久化**（Dokploy 的 Database 服务或自有实例均可） |
| 域名 + HTTPS | 可选但强烈建议（CLI Token 走 Bearer，明文 HTTP 有被嗅探风险） |

## 2. 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | ✅ | 如 `postgres://eat:密码@db-host:5432/eat` |
| `EAT_KEK` | ✅（生产） | 值加密主密钥，base64 的 32 字节。生成：`openssl rand -base64 32`。**丢失后所有密文（环境变量值、各类 token）不可恢复，务必在密码管理器中备份** |
| `EAT_PUBLIC_URL` | ✅ | 平台对外地址（如 `https://eat.example.com`），用于设备码授权页与 webhook 链接拼接；启用飞书自建应用通知时还是飞书事件与回调的请求地址（`/api/feishu/callback`），须公网可达 |
| `PORT` | | 默认 3000 |
| `EAT_ADMIN_EMAIL` / `EAT_ADMIN_PASSWORD` | 建议 | 首次种子创建的管理员账号（默认 `admin@example.com` / `admin12345`，生产务必显式设置） |
| `EAT_SKIP_SEED` | | 设为 `1` 跳过启动种子 |
| `EAT_HELP_RATE_LIMIT` | | 每用户每小时求助上限，默认 10 |
| `EAT_MCP_GATEWAY_ALLOW_PRIVATE` | | 设为 `1` 允许 MCP 网关转发到内网 / 回环 / 保留地址。**默认关闭**——任何成员都能建 MCP 配置，开着等于让平台成为可被成员驱动的 SSRF 跳板（云 metadata、平台自己的内网服务都在射程内）。只有「能建 MCP 配置的人都可信」且确实要连内网 MCP 服务时才打开 |
| `EAT_MCP_GATEWAY_CALL_RETENTION_DAYS` | | MCP 网关调用记录保留天数，默认 90；到期由服务进程每日清扫删除 |
| `EAT_MCP_GATEWAY_UPSTREAM_TIMEOUT_MS` | | MCP 网关等上游**响应头**的上限（毫秒），默认 180000（3 分钟）。多数 MCP 服务是等结果出来才发响应头，所以这个值实际管的是单次 `tools/call` 能跑多久——**要比客户端自己的超时更宽松**，否则网关会先于客户端掐断。拿到响应头之后的流式传输不设限（SSE 是长连接）；超时会明确回 `504 MCP_GATEWAY_UPSTREAM_TIMEOUT` 并留下调用记录 |
| `EAT_MCP_GATEWAY_UPSTREAM_KEEPALIVE_MS` | | MCP 网关**到上游**那条连接的 TCP keepalive 空闲探测间隔（毫秒），默认 15000，**显式写 0 才关闭**。一次 `tools/call` 动辄几十秒，期间连接上一个字节都不动，路上的 NAT / 防火墙 / 云网关会按空闲表项超时把它**静默丢掉**（不发 RST 也不发 FIN），平台这端等到的是 `read ETIMEDOUT`、对外是一个 502。取值要明显小于路上最短的那个空闲回收时间。注意它只保得住连接层：若是上游那边的边缘网关对「一直没有响应体」的流有独立上限，得由上游在 SSE 流上发心跳才行 |
| `EAT_KEEP_ALIVE_TIMEOUT_MS` | | 空闲 keep-alive 连接的保持时长（毫秒），默认 120000，生效值可从 `GET /api/health` 的 `keepAliveTimeoutMs` 读到。**必须大于前置反向代理回收空闲后端连接的时间**（Traefik / Go 默认 90 秒，nginx 与多数云 LB 常见 60 秒）。配小了会出现一个「代理以为连接还在、平台其实已经关了」的窗口，复用时撞上 FIN——带 body 的 POST 不会被重试，调用方直接拿到 **502 Bad Gateway**，而平台侧没有任何记录（请求根本没到）。典型受害者是两次请求隔得久的调用方（AI Agent 想一会儿再调一次工具），连着点的测试工具撞不上 |
| `NODE_ENV` | | 镜像内已设为 `production`（生产模式下缺少 `EAT_KEK` 会拒绝启动） |
| `EAT_PORTAL_*` | | 可选的应用门户（Casdoor 统一登录）连接配置：`EAT_PORTAL_ENABLED`、`EAT_PORTAL_CASDOOR_URL`、`EAT_PORTAL_ORGANIZATION`、`EAT_PORTAL_PROVIDER`、`EAT_PORTAL_CERT`、`EAT_PORTAL_MANAGER_ID` / `_SECRET`、`EAT_PORTAL_UPSTREAM_ID` / `_SECRET`。也可在控制台「系统设置 → 门户 OIDC」填写，控制台保存过的配置优先。Casdoor 部署与对接步骤见[应用门户](portal-oidc.md) |
| `TZ` | | 服务进程时区。`Dockerfile_cn` 镜像内已设为 `Asia/Shanghai`（北京时间），根目录 `Dockerfile` 未设即 UTC；只影响日志时间戳等本地时间输出，数据库时间列均带时区、不受影响。运行时传 `TZ` 可覆盖镜像默认值 |

## 3. 在 Dokploy 上部署

1. **建数据库**：Dokploy → Databases → 创建 PostgreSQL（记下内部连接串），或使用自有实例；
2. **建应用**：Applications → Create → 来源选本仓库（Git Provider 或 Git URL），构建方式选 **Dockerfile**（仓库根目录已提供；国内网络环境把 Dockerfile 路径指定为 `Dockerfile_cn`，基础镜像默认走 DaoCloud 代理，Corepack/npm/pnpm 走 npmmirror，Debian 软件源走阿里云；替换源的方法见 §5）；
3. **配置环境变量**：按上表填入（`DATABASE_URL` 用 Dokploy 数据库的内部地址）；
4. **域名**：Domains 里绑定域名并开启 HTTPS，容器端口填 `3000`；
5. **部署**：点击 Deploy。容器启动序：迁移 → 种子 → 服务；
6. **验证**：`curl https://你的域名/api/health` 返回 `{"ok":true}`（该端点同时校验数据库连通，也是容器 HEALTHCHECK 用的探针）。

## 4. 首次初始化

1. 用管理员账号登录控制台；若用了默认密码，**立即在数据库层面或重建种子改掉**（改密功能在待办清单上）；
2. 「系统设置」配置两项接入：**平台 AI**（OpenAI 范式三参数，用于经验沉淀整理）、**Dokploy**（API 地址 + Token，用于部署托管）；
3. 「用户」创建团队成员账号，发给各成员；
4. 成员本地 `eat login --server https://你的域名` 完成设备码登录。

## 5. 本地用 Docker 运行（试用/排障）

```bash
docker build -t easy-agent-team .          # 国内网络: docker build -f Dockerfile_cn -t easy-agent-team .
cp .env.example .env                        # 填入 DATABASE_URL / EAT_KEK / EAT_PUBLIC_URL
docker run -d --name eat -p 3000:3000 --env-file .env easy-agent-team
```

`Dockerfile_cn` 的构建阶段和运行阶段共用国内源配置，不需要另行修改 Docker 守护进程。
镜像源可通过构建参数覆盖（Dokploy 中对应 Build Args，不是运行时环境变量）：

| 构建参数 | 默认值 | 用途 |
|---|---|---|
| `NODE_IMAGE` | `docker.m.daocloud.io/library/node:22-slim` | 完整的 Node 基础镜像引用；可替换为团队同步到国内仓库的 Node 22 Debian slim 镜像 |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | Corepack 下载 pnpm，以及 npm/pnpm 安装和部署依赖 |
| `APT_MIRROR` | `https://mirrors.aliyun.com` | Debian 主仓库及安全更新源的地址前缀，不带末尾 `/`；当前构建不执行 apt 安装 |

例如，显式指定国内源构建：

```bash
docker build -f Dockerfile_cn -t easy-agent-team \
  --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:22-slim \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  --build-arg APT_MIRROR=https://mirrors.aliyun.com .
```

若公共镜像代理不可用，可用 `NODE_IMAGE` 指向团队可访问的镜像仓库；构建机器需能访问所选镜像源及其下载重定向域名。

注意：随手生成的 `EAT_KEK` 只适合一次性试用——换 KEK 等于丢弃所有已加密数据。

## 6. 升级

推送代码 → Dokploy 重新构建镜像 → 容器重启时 entrypoint 自动执行新迁移（迁移文件随代码提交在 `apps/server/drizzle/`）。
无需手工操作数据库。回滚代码时**不要**回滚数据库（迁移只前进；向后兼容由 schema 演进纪律保证）。

Folio 的 `0019_folio_blobs_only` 迁移要求全部旧布局历史版本已处理完毕。数据库仍有非 `blobs-v1` 记录时，迁移会明确报错并回滚，容器不会继续启动；不会自动删除或迁移旧 Folio。请在升级前按 [Folio 上传运维说明](folio-uploads.md) 确认，排空旧服务实例后再部署。MCP 内联发布保留，仍使用新的共享内容存储。

## 7. 备份与恢复

- **数据库**：`pg_dump "$DATABASE_URL" > backup.sql`，按团队习惯定时执行（cron / Dokploy 备份功能）；
- **EAT_KEK**：与数据库备份同等重要，二者缺一不可恢复密文；存密码管理器；
- 恢复：新实例导入 SQL → 用**原 KEK** 启动容器即可。

## 8. 给团队分发 CLI

**平台自托管分发，无需 npm registry**（§10 决策 9）：镜像构建时已把 CLI 单文件产物（`apps/cli/dist`）拷进 `/app/cli/dist`，平台直接提供下载。成员安装只需一条命令：

```bash
# macOS / Linux / WSL / Git Bash
curl -fsSL https://你的域名/install.sh | sh
# Windows PowerShell（决策 24）
powershell -ExecutionPolicy ByPass -c "irm https://你的域名/install.ps1 | iex"

eat login --server https://你的域名     # 或设 EAT_SERVER 环境变量
```

- 控制台「安装 CLI」页（`/install`）提供人机双视角：手动分步说明 + **给 AI Agent 的一键复制安装指令**（成员直接粘贴给自己的 AI 完成安装配置）；Agent 也可直接读 `GET /install/AGENT.md`。
- 五个分发端点均免鉴权：`/install.sh`、`/install.ps1`、`/install/eat.js`、`/install/AGENT.md`、`/install/MCP.md`；产物路径可用 `EAT_CLI_DIST` 环境变量覆盖（默认按镜像布局 `../../cli/dist/index.js` 相对定位）。
- 升级：CLI 版本随镜像走，成员重跑安装命令即可获得与平台一致的版本。

MCP 接入 Claude Code：`claude mcp add --scope user eat -- eat mcp`（或把 `eat mcp` 写进 `.mcp.json`）。

## 8.1 升级到「应用」版本（决策 31）的注意事项

- 迁移 `0010_app_entity` 随 `db:migrate` 自动执行（容器启动时就跑），会把存量的项目 / 成员 / 部署元数据原地搬到新表，**不需要手工执行任何 SQL**；升级前照常备份数据库即可。
- 存量项目会以「管理员挂载的既有 Dokploy 应用」出现在「应用」页：可照常部署、看日志、读写 env，但分支与构建配置仍在 Dokploy 侧维护（平台不代改）、删除只解绑不动 Dokploy；它们默认已授权部署，不会被新的授权门禁拦下。
- 升级后管理员要到「系统设置 → Dokploy」选好自助建应用的落点（Dokploy 项目 / 环境 / SSH key），成员才能自助创建应用。
- 想让成员建应用时自动拿到域名（决策 32）：同一页填「域名后缀」（如 `apps.example.com`），并在 DNS 里加一条指向 Dokploy 服务器的通配记录 `*.apps.example.com`；开 HTTPS 前先在 Dokploy 的 Web Server 设置里配好 Let's Encrypt 邮箱。只影响之后新建的应用，存量应用的域名仍在 Dokploy 侧维护。
- 已安装的 `eat` CLI 必须更新（`eat self-update` 或重跑安装脚本）：旧版的 `eat project` 与 `/api/projects` 路径已不存在；MCP 客户端随 CLI 一起更新，工具名已改为 `list_apps` 等。

## 9. 自举（用平台部署平台）

平台上线后，由管理员把它自己挂载为一个应用（控制台「应用 → 挂载已有应用」，绑定 Dokploy 上的本应用），之后升级平台就是：

```bash
eat deploy easy-agent-team
```

Dokploy 会按它为该应用配置的 Git 源重新构建部署——升级前先把要上线的提交推送上去。

## LLM API 网关接入

执行 `pnpm db:migrate` 应用 `0026_llm_gateway.sql`，同步升级服务端、Web 和 CLI（0.10.0）。管理员在“系统设置 → LLM API 网关设置”填写 New API 站点根 URL 与专用普通公共账户的系统访问令牌，测试并保存后即可使用；无须额外功能开关，也不需要用户在 New API 开户。

公共账户需有可用模型和足够钱包余额。管理令牌依赖 `EAT_KEK` 加密，令牌更换必须仍属于同一个实例及账户。个人 Key 的额度是消费限制，不会给公共钱包充值。生命周期、原版 New API 并发额度配置边界及故障处理见 [LLM API 网关说明](llm-gateway.md)。

## 数据库凭证搬出环境变量（决策 91）

`pnpm db:migrate`（容器启动时自动执行）会应用 `0036_db_credentials.sql`，并把存量的数据库凭证环境（`db-<库名>`）搬回数据库分配：密码按环境里的当前值存到分配记录上；环境里只有平台生成的 `DB_*` 变量的整个删除，有人另加过变量的保留、只删 `DB_*`。启动日志里每搬一条打印一行，审计里记 `db_assignment.credentials_moved`。升级前照常备份数据库与 `EAT_KEK`。

影响：这些环境上给其他成员的读值授权随之消失（凭证不再支持共享）；成员改用 `eat db credentials pull <库名>`（或 `run`）或控制台分配详情取凭证，旧 CLI 用 `eat self-update` 升到 0.14.0。若某个分配的凭证环境在升级前就被删过，详情页会显示「无可用凭证」，需管理员在实例上重置该账号密码。

## 10. 故障排查

| 现象 | 排查 |
|---|---|
| `/api/health` 非 200 | 数据库连不通：检查 `DATABASE_URL`、数据库容器状态、网络 |
| 启动即退出，日志提示 EAT_KEK | 生产模式未配置主密钥 |
| 控制台白屏 / 404 | 镜像构建时 web 产物缺失——确认用仓库根 Dockerfile 构建（其中包含 `pnpm build`） |
| CLI 登录卡在轮询 | `EAT_PUBLIC_URL` 配错导致设备码页地址不对；确认成员能访问该地址 |
| Dokploy 部署触发失败 | 系统设置里的 Dokploy API 地址（注意带 `/api`）与 Token；平台容器需能访问 Dokploy |
| 间歇性 502，且平台侧查不到对应记录（含 MCP 网关调用记录） | 请求没到平台：多半是 `EAT_KEEP_ALIVE_TIMEOUT_MS` 小于反向代理的空闲连接回收时间。`curl -s https://<平台>/api/health` 看回包里的 `keepAliveTimeoutMs`（毫秒，取的是运行中 HTTP server 的实际值），它要大于代理侧的空闲回收时间（Traefik / Go 默认 90 秒，nginx 与云 LB 常见 60 秒）。**不要去看 `Keep-Alive` 响应头**：那是 hop-by-hop 头、HTTP/2 里根本不允许存在，各级反代也会照规范摘掉，从外面一定看不到。特征是「隔一会儿才发的那次请求」才失败，连着发不复现 |
| 间歇性 502，但平台的 MCP 网关调用记录里**有**这次调用，失败原因是 `ETIMEDOUT: read ETIMEDOUT` | 与上一条正相反：请求到了平台，是**平台到上游**那条连接在等结果的途中被路上的设备静默丢弃（既没有 RST 也没有 FIN，所以只能以读超时收场）。先看记录里的耗时——若稳定卡在某个值附近（线上见过约 40 秒），那就是中间设备的空闲上限。确认 `EAT_MCP_GATEWAY_UPSTREAM_KEEPALIVE_MS` 没被关掉且明显小于那个值；keepalive 只保连接层，若上游侧的边缘网关对「长时间没有响应体」的流另有上限，得让上游在 SSE 流上发心跳（`: ping` 注释行即可，**别依赖 `notifications/progress`**——那要客户端带 `progressToken`，而它是可选字段，langchain 这类封装默认不带，于是「有的客户端好用、有的高概率失败」） |

> 云端开发会话的已知行为（Postgres/进程被回收）见 CLAUDE.md，与生产部署无关。

## Dokploy 版本兼容性

平台不自建部署系统，而是挂载 Dokploy 并通过其 API 操作，因此对接的 Dokploy 版本会影响一部分行为。

### 建议 v0.25.0 及以上

平台触发部署时会将 `eat:<id>` 标记写入 Dokploy 构建记录的 `description`，读取时据此精确判定该构建记录对应
哪一次平台部署——触发人与触发入口均依赖这一对应关系。而 `application.deploy` 的 `title` /
`description` 两个入参**自 v0.25.0 起才存在**：v0.24.0 及更早的版本仅接受 `applicationId`，多传的键会被静默
丢弃，既不报错，也没有任何迹象提示版本过低。

在更早的版本上平台仍可正常使用，但会自动降级为**按触发时间就近推断**归属，并在 CLI 与控制台中将该记录标注为
「⚠ 归属按时间推断」。该降级存在实际代价：同一 Dokploy 应用被并发部署时（例如几乎同时有人在 Dokploy 控制台
也触发了一次），归属可能出现错配，将绕过平台、在 Dokploy 侧直接触发的部署显示为经平台触发的部署。**如需部署记录的归属可靠，
请升级至 v0.25.0 以上。**

### 两条与版本无关的 Dokploy 行为

- **每个应用仅保留最近 10 条构建记录**，超出部分连同构建日志文件一并删除，且该数值在 Dokploy 中为硬编码、
  不可配置。这是部署历史默认只有 10 条的原因；更早的部署可通过 `eat app deployments <app> --all`
  （或控制台的「显示全部历史」）从平台侧元数据回溯，可查看触发人与触发入口，但构建日志已不存在。
- **在 Dokploy 侧触发、且构建记录已被上述清理删除的部署，平台无法感知**——平台从未为其创建过元数据。
  因此「有多少次部署绕过了平台门禁」这一问题，仅在最近 10 次构建的窗口内可以准确回答。

### 已知的版本差异

| 版本 | 表现 |
|---|---|
| ≥ v0.25.0 | `application.deploy` 接受 `title` / `description` 并持久化到构建记录，部署归属精确 |
| ≤ v0.24.0 | 上述两个入参不存在、被静默丢弃，部署归属降级为按时间推断（标注 `inferred`） |
| v0.30.4（实测） | `project.all` 返回的应用条目不含 `appName` 与 `description`，控制台「从 Dokploy 选择应用」**无法按容器名搜索**，只能按应用显示名与 application id 搜索（清单本身可正常使用） |
| v0.30.5（实测） | Git 来源的应用**构建一结束就把构建记录的 `title` / `description` 覆盖成提交信息**（`init` / `Commit: <hash>`），平台写入的 `eat:<id>` 标记只在排队与构建期间存在。`eat deploy` 会立刻轮询、通常赶在覆盖前完成精确认领并把认领方式记进平台库；MCP / 控制台触发后若无人及时查看，则回落为按时间推断（标注 `inferred`）。自助创建应用、SSH key 绑定、构建方式、env 读写、部署与日志均已在该版本真机验证 |
| v0.30.10（实测） | 构建结束后同样会用提交信息覆盖构建记录的描述（与 v0.30.5 相同）；2026-10-30 重录的演示录屏即用此版本，画面里 `eat deploy` 之后的 `eat app status` 显示「⚠ 归属按时间推断」就是这个原因。另见决策 90：`application.killBuild` 会中断整台服务器上的全部 `docker build`，平台的「停止构建」因此会先核对没有别的应用在构建 |
