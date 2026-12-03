# 应用门户（Casdoor 统一登录）

应用门户是**可选模块**，默认关闭。关闭时 EAT 的注册、登录、CLI 与 MCP 都不受影响。启用后：

- 员工不需要单独注册 Casdoor 账号。**第一次登录门户或业务应用时，Casdoor 按 EAT 确认的身份自动建号**，密码始终只在 EAT 校验。
- 控制台侧栏出现「门户」。成员可以登记自己开发的业务应用，平台自动在 Casdoor 生成该应用专用的 OIDC 客户端。其他员工在门户点卡片即可进入，同一浏览器登录过一个应用后，打开其他应用无需再输密码。
- 应用可以选择「需要 owner 审批」。员工点「申请访问」，申请进入 owner 的申请中心，批准后才能完成该应用的登录。从门户点卡片、直接打开应用网址都受同一条规则约束。

本文面向**部署 EAT 的管理员**，从零部署 Casdoor 并接通 EAT。已经部署好的团队只看[日常使用](#日常使用)即可；业务应用开发者看团队 Skill `eat-portal-login`。

## 工作原理

```mermaid
sequenceDiagram
    participant B as 员工浏览器
    participant A as 业务应用
    participant C as Casdoor（员工组织）
    participant E as EAT（/oidc）
    B->>A: 打开应用登录入口
    A->>B: 跳转 Casdoor 授权（OIDC + PKCE）
    B->>C: 授权请求
    C->>B: 没有门户会话 → 跳转 EAT 身份提供方
    B->>E: /oidc/auth → /portal/authorize/:uid
    Note over E: 已登录 EAT 直接确认；否则走 EAT 登录页
    E->>B: 授权码 → Casdoor /callback
    C->>E: 换令牌、取 UserInfo（服务端直连）
    Note over C: 首次登录按 sub 自动建号，检查应用访问许可
    C->>B: 授权码 → 业务应用回调
    A->>C: 换令牌、验签，按 (iss, sub) 关联本地成员
```

职责划分：

| 组件 | 负责 | 不负责 |
|---|---|---|
| EAT | 员工账号、密码、启停；作为 OIDC 身份提供方（issuer 为 `<EAT_PUBLIC_URL>/oidc`）；门户应用登记、owner 与访问审批；把客户端和访问许可同步到 Casdoor | 业务应用的会话与业务权限 |
| Casdoor | 员工组织、门户会话（单点登录）、每个业务应用的 OIDC 客户端、按许可放行登录 | 校验密码（员工组织禁用密码登录） |
| 业务应用 | 只对接 Casdoor：发起登录、处理回调、用 `(iss, sub)` 关联本地成员、管理应用内角色 | 不需要认识 EAT，也不拿 EAT 的凭证 |

几个设计取舍：

- **Casdoor 里的用户名是员工的 EAT 用户 UUID**（`preferred_username` = `sub` = UUID）。姓名和邮箱只作资料。EAT 注册不验证邮箱所有权，所以 EAT 把 `email_verified` 固定为 `false`，也不能让 Casdoor 按邮箱合并账号。
- **EAT 独占员工组织的用户名空间**。访问许可按 `<组织>/<UUID>` 写入，若组织里混入其他来源的账号，用户名可能撞上。请为 EAT 单独建一个组织，不要复用 `built-in` 或已有组织。
- **EAT 的 Web Token 从不离开 EAT 域名**。Casdoor 只收到一次性授权码，再用 EAT 上游客户端的密钥换取身份。

## 部署前准备

| 项目 | 要求 |
|---|---|
| EAT | 包含门户模块的版本（迁移 `0051_casdoor_portal`、`0052_portal_settings` 随 `pnpm db:migrate` 自动执行）；`EAT_PUBLIC_URL` 是 **HTTPS** 地址；`EAT_KEK` 持久且多实例一致 |
| Casdoor 版本 | 已在 **Casdoor v4.32.0** 上完成全链路验证。更新版本通常可用，但字段名（如 `tags: ["dcr"]`、`userMapping`）可能变化，升级后按[验收](#5-验收)重测 |
| 域名 | Casdoor 单独一个 HTTPS 域名（示例 `https://portal.example.com`），**origin 不带路径** |
| 数据库 | Casdoor 专用的 PostgreSQL 库（MySQL 也可，本文以 PostgreSQL 为例）。用 EAT 自己的数据库分配申请一个即可：`eat db request` |
| 双向网络 | **Casdoor 容器要能访问 `EAT_PUBLIC_URL`**（换令牌、取 UserInfo、读 discovery）；**EAT 要能访问 Casdoor origin**（管理 API）。两者部署在同一台机器、走同一个公网域名时，注意宿主机能否回环访问自己的公网地址 |

下文示例值：

| 占位 | 示例 |
|---|---|
| EAT 地址 | `https://eat.example.com` |
| Casdoor 地址 | `https://portal.example.com` |
| 员工组织 | `employees` |
| EAT 身份提供方 | `eat-oidc` |
| 管理客户端 | `employees-eat-manager` |
| 员工登录应用 | `employees-portal` |
| EAT 上游客户端 ID | `casdoor-eat` |

## 1. 部署 Casdoor

Casdoor 是单个容器，监听 8000 端口，配置全部通过环境变量传入（变量名与 `conf/app.conf` 的键同名）。

```bash
docker run -d --name casdoor --restart unless-stopped \
  -p 8000:8000 \
  -v casdoor-sessions:/tmp \
  -e runmode=prod \
  -e httpport=8000 \
  -e origin=https://portal.example.com \
  -e driverName=postgres \
  -e dbName=casdoor \
  -e dataSourceName='host=10.0.0.12 port=5432 user=casdoor password=<数据库密码> dbname=casdoor sslmode=disable' \
  -e initAdminPassword='<随机强密码>' \
  casbin/casdoor:v4.32.0
```

| 变量 / 挂载 | 说明 |
|---|---|
| `origin` | 必须是对外的 HTTPS 地址，**决定 Casdoor OIDC 的 issuer**。填错后业务应用验签会失败 |
| `driverName` / `dbName` / `dataSourceName` | PostgreSQL 连接。数据库与 Casdoor 在同一内网时用内网地址；走公网时改 `sslmode=require` |
| `initAdminPassword` | 首次启动时 `built-in/admin` 的密码。**首次启动前就要设**：不设时管理员密码为空，第一个打开 Casdoor 的人可以在欢迎页设置它。建议生成随机值存进 EAT 私有环境变量 |
| `-v ...:/tmp` | Casdoor 的登录会话文件写在 `/tmp`。不持久化的话，每次重新部署都会让所有门户会话失效 |

国内网络拉取 Docker Hub 困难时，可以用镜像源，例如 `m.daocloud.io/docker.io/casbin/casdoor:v4.32.0`，并核对镜像摘要与官方一致。

前面挂反向代理（或在 Dokploy 中给应用绑定域名，容器端口填 8000、开启 HTTPS），然后检查：

```bash
curl -fsS https://portal.example.com/api/health
curl -fsS https://portal.example.com/.well-known/openid-configuration | jq .issuer   # 应为 https://portal.example.com
```

在 Dokploy 上部署时，用「Docker 镜像」类型的应用，上述变量填进应用的环境变量，`/tmp` 添加一个 volume 挂载，域名指向 8000 端口。

部署好后用组织 `built-in`、用户名 `admin` 和 `initAdminPassword` 登录 Casdoor 控制台。**`built-in` 里的每个用户都是 Casdoor 全局管理员**，只给平台管理员使用，不要把员工建在这里。

## 2. 在 Casdoor 中准备四样东西

以下均在 Casdoor 控制台（`built-in/admin` 登录）中创建。表里只列需要改的字段，其余保持默认。先准备两个随机密钥，后面会用到：

```bash
openssl rand -base64 48   # 管理客户端密钥（MANAGER_SECRET）
openssl rand -base64 48   # EAT 上游客户端密钥（UPSTREAM_SECRET）
```

### 2.1 签名证书

不用新建。记下 `app-built-in` 应用使用的证书名（默认 `cert-built-in`），稍后填进 EAT。也可以新建一张 RS256 证书专门给门户用。业务应用的令牌都用这张证书签名。

### 2.2 EAT 身份提供方（Providers → Add）

| 字段 | 值 |
|---|---|
| Name | `eat-oidc` |
| Display name | `EAT 员工登录`（会显示在登录按钮上） |
| Category | `OAuth` |
| Type | `OIDC` |
| Client ID | `casdoor-eat`（自定，与 EAT 设置一致即可） |
| Client secret | `UPSTREAM_SECRET` |
| Issuer URL | `https://eat.example.com/oidc` |
| Auth URL | `https://eat.example.com/oidc/auth` |
| Token URL | `https://eat.example.com/oidc/token` |
| UserInfo URL | `https://eat.example.com/oidc/me` |
| Scope | `openid profile email` |
| Enable PKCE | 开启（EAT 强制要求 PKCE） |
| User mapping | `id` → `sub`，`username` → `preferred_username`，`displayName` → `name`，`email` → `email`，`emailVerified` → `email_verified` |

EAT 门户启用之前，`/oidc` 下的地址还打不开，这一步先保存即可。EAT 只登记了 `https://portal.example.com/callback` 这一个回调地址，Casdoor 默认就用它。

### 2.3 员工组织（Organizations → Add）

| 字段 | 值 |
|---|---|
| Name | `employees`（不能是 `built-in`，只能含字母、数字、`-`、`_`） |
| Display name | 团队名称，例如「XX 员工」 |
| Logo / Favicon | 可选，Casdoor 登录页使用 |
| Use email as username | **关闭** |
| Default application | `employees-portal`（2.5 节创建后回填） |

组织建好后不要在里面手工建员工，员工首次登录时自动创建。

### 2.4 管理客户端（Applications → Add）

EAT 服务端用它调用 Casdoor 管理 API，为业务应用创建客户端、写入访问许可。

| 字段 | 值 |
|---|---|
| Name / Client ID | `employees-eat-manager` |
| Client secret | `MANAGER_SECRET` |
| Organization | `employees` |
| Cert | 2.1 节的证书 |
| Grant types | 只保留 `authorization_code` |
| Redirect URLs | 留空 |
| 密码登录 / 注册 | 全部关闭，不添加任何 Provider |
| Tags | **不要**加 `dcr` |

Casdoor 把普通应用的 client 凭证视为**该组织的管理员**，EAT 正是靠这一点管理员工组织内的客户端和许可。所以这把密钥只存进 EAT，不要发给任何人。反过来，EAT 为业务应用创建的客户端都带 `dcr` 标签，那些凭证只能用于登录，不具备管理权限。

### 2.5 员工登录应用（Applications → Add）

员工直接打开 Casdoor 首页时使用它。它也是组织的默认应用。

| 字段 | 值 |
|---|---|
| Name / Client ID | `employees-portal` |
| Client secret | 随机值，不会用到 |
| Organization | `employees` |
| Cert | 2.1 节的证书 |
| Home | `https://eat.example.com/portal` |
| Tags | `dcr` |
| Token format | `JWT-Standard`，签名 `RS256` |
| Enable password | **关闭** |
| Enable sign up | 开启；**Disable self signup** 也开启（只允许通过 Provider 首次登录建号，不开放注册表单） |
| Signin session / Auto signin | 开启 |
| Providers | 只添加 `eat-oidc`，勾选 Can sign in、Can sign up，不勾选 Can unlink |
| Signin items | 只显示 OAuth |
| Link with email | 关闭（不按邮箱合并账号） |

保存后回到组织，把 Default application 设为 `employees-portal`。

## 3. 在 EAT 中填写连接配置

管理员打开「系统设置 → 账号管理 → 门户 OIDC」（`/settings?section=portal`），勾选「启用门户」并填写：

| 设置项 | 填什么 | 对应环境变量 |
|---|---|---|
| 启用门户 | 勾选 | `EAT_PORTAL_ENABLED=1` |
| Casdoor HTTPS 地址 | `https://portal.example.com`（只要 origin） | `EAT_PORTAL_CASDOOR_URL` |
| 员工组织 | `employees` | `EAT_PORTAL_ORGANIZATION` |
| EAT 身份提供方名称 | `eat-oidc` | `EAT_PORTAL_PROVIDER` |
| Casdoor 签名证书名称 | `cert-built-in` | `EAT_PORTAL_CERT` |
| Casdoor 管理客户端 ID / 密钥 | `employees-eat-manager` / `MANAGER_SECRET` | `EAT_PORTAL_MANAGER_ID` / `EAT_PORTAL_MANAGER_SECRET` |
| EAT 上游客户端 ID / 密钥 | `casdoor-eat` / `UPSTREAM_SECRET` | `EAT_PORTAL_UPSTREAM_ID` / `EAT_PORTAL_UPSTREAM_SECRET` |

设置页同时显示 EAT 的 issuer（`<EAT_PUBLIC_URL>/oidc`），应与 2.2 节填的一致。

- **控制台保存的配置加密存库，优先于环境变量**。一旦在控制台保存过，环境变量就不再生效。只想用环境变量的部署（例如基础设施即代码）不要在控制台保存。
- 密钥框留空表示保留原值。更换 Casdoor 地址或管理客户端 ID 时，必须重新输入管理客户端密钥。
- 启用状态下，所有字段必须填全，Casdoor 地址必须是 HTTPS origin。

**保存后重启 EAT 服务**，配置在启动时加载。重启后设置页的「配置等待服务重启生效」提示消失，侧栏出现「门户」。若显示「门户 OIDC 启动失败」，见[排查](#排查)。多实例部署时所有实例都要重启，并共用数据库、`EAT_KEK` 与 `EAT_PUBLIC_URL`。

## 4. 发布接入 Skill

在同一设置页点「添加 Skill」，平台会创建团队可见的 `eat-portal-login` Skill。它教开发者的 Agent 用 `eat portal` 登记应用、领取接入参数，并实现 OIDC 回调。之后在平台的 Skill 列表中维护它，成员订阅后执行 `eat sync` 即可获得。

## 5. 验收

先检查连通性：

```bash
# EAT 身份提供方
curl -fsS https://eat.example.com/oidc/.well-known/openid-configuration | jq '.issuer, .authorization_endpoint'
curl -fsS https://eat.example.com/oidc/jwks | jq '.keys | length'
# 在 Casdoor 所在机器或容器里执行，确认 Casdoor 能访问 EAT
curl -fsS https://eat.example.com/oidc/.well-known/openid-configuration > /dev/null && echo ok
```

再用**两个普通员工账号**（不要用 EAT 或 Casdoor 管理员）和两个测试应用走一遍：

1. 员工 A 在 EAT「门户」登记两个应用，一个直接访问，一个需要 owner 审批。
2. 员工 B 第一次点「直接访问」的应用：跳转 EAT 确认身份后进入应用，Casdoor 员工组织里出现一个用户名为 B 的 EAT UUID 的用户。
3. B 再打开第二个应用：在同一浏览器无需输入密码。
4. B 直接打开需要审批的应用网址：登录被拒；在门户申请，A 批准后可以登录。
5. 在 EAT 停用 B：B 无法再次通过 EAT 认证。

已有的 Casdoor 会话和业务应用会话不会因为 EAT 停用账号而立即失效。需要立即下线时，还要在 Casdoor 撤销该用户的会话，并由业务应用撤销自己的会话。

## 日常使用

### 登记业务应用

成员在控制台「门户 → 注册应用」，或用 CLI（0.17.0 起）：

```bash
eat portal list                                   # 查看已有登记、owner 与同步状态
eat portal register --file portal.json            # 注册，返回应用 id
eat portal credentials <id> --wait --out <新文件>  # owner 等待同步并领取 issuer / clientId / clientSecret
eat portal update <id> --file portal.json         # owner 用完整配置修改
```

`portal.json` 的字段：`name`、`description`、`logo`、`loginUrl`（门户卡片打开的应用登录入口）、`redirectUri`（应用处理授权码的完整回调地址）、`clientType`（有服务端的用 `confidential`，纯前端或原生应用用 `public` + PKCE S256）、`requiresApproval`。地址必须是 HTTPS，本机测试可用 `http://localhost`。完整示例与 OIDC 实现要点见 Skill `eat-portal-login`。

登记后 EAT 后台每 5 秒同步一次，在 Casdoor 中以 `admin/eat-<应用id>` 为名创建客户端并写入许可，卡片显示同步或重试状态。只有当前 owner 能领取接入参数。业务应用的 issuer 是 Casdoor 地址，不是 EAT。

### 访问审批与转让

- 「需要 owner 审批」的应用，员工点「申请访问」，申请进入当前 owner 的申请中心和已配置的通知渠道。批准后 EAT 把该员工写进 Casdoor 的应用许可。
- 管理员可以把应用转让给任意 EAT 账号，未处理的申请随之交给新 owner。
- 改动的准入规则作用于新的登录。业务应用已有会话的失效时间由应用自己控制。
- 门户只管「能不能登录这个应用」。应用内的角色和数据权限由业务应用自己管理。

### 更换 Casdoor 实例、组织或证书

在设置页改好后重启 EAT。EAT 检测到 Casdoor 地址、组织、Provider 或证书变化时，会把所有已登记应用重新同步到新配置。之后：

- 新实例按第 2 节重新准备四样东西；
- 业务应用改用新的 issuer（以及新证书）；
- 在原实例停用旧客户端并清理旧会话。

## 排查

| 现象 | 原因与处理 |
|---|---|
| 设置页提示「门户 OIDC 启动失败」 | 启动时加载配置或初始化 OIDC 失败。检查字段是否填全、迁移是否已执行、`EAT_KEK` 是否与写入配置时相同，修好后重启 |
| 保存时报「请使用独立员工组织」 | 组织名为 `built-in` 或含非法字符 |
| 侧栏没有「门户」 | 未启用或未重启，此时登录后请求 `GET /api/portal/status` 返回 `enabled: false` |
| 应用卡片一直显示同步重试 | EAT 调 Casdoor 管理 API 失败。服务日志里按应用 id 查原因。常见原因：管理客户端 ID 或密钥错误、管理客户端被加了 `dcr` 标签、它不属于员工组织、证书名或 Provider 名写错、EAT 访问不到 Casdoor |
| 点 Casdoor 登录按钮后报 `redirect_uri` 不匹配 | EAT 只认 `<Casdoor origin>/callback`。检查 EAT 中填的 Casdoor 地址与 Casdoor `origin` 是否完全一致（协议、域名、无尾斜杠） |
| 跳回 Casdoor 后报换令牌失败或 `invalid_client` | 两边的 EAT 上游客户端 ID 或密钥不一致，或 Casdoor 访问不到 `EAT_PUBLIC_URL`（容器内 DNS、回环访问公网地址、出站防火墙） |
| 首次登录没有自动建号，提示需要注册 | 员工登录应用或业务应用的 Provider 没勾选 Can sign up，或 Enable sign up 被关闭 |
| 同一个人在 Casdoor 里出现两个账号 | 组织开启了 Use email as username、User mapping 的 `username` 没映射到 `preferred_username`，或开启了 Link with email |
| 已批准的员工仍被拒绝 | 许可尚未同步（看卡片状态）。同步完成后，让员工从应用登录入口重新发起登录 |
| 业务应用验签失败 | 业务应用的 issuer 应是 Casdoor 地址；证书在 Casdoor 侧更换后要等应用重新拉取 JWKS |
| 每次重新部署 Casdoor 后所有人都要重新登录 | `/tmp` 没有挂持久卷 |

## 安全要点

- 管理客户端密钥相当于员工组织的管理员权限，只存在 EAT 的加密配置里。
- `built-in` 组织只放平台管理员；验收和日常使用都用普通员工身份。
- EAT 授权码有效期 60 秒、只能用一次，EAT 签发给 Casdoor 的令牌有效期 5 分钟，签名密钥加密保存在 EAT 数据库中。
- 员工组织关闭密码登录与自助注册，账号只能通过 EAT 建立。停用员工请在 EAT 操作，需要立即下线时再撤销 Casdoor 与业务应用的会话。
