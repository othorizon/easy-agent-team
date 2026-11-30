import type { PushSkillRequest } from '@eat/shared';

export const portalSkill: PushSkillRequest = {
  slug: 'eat-portal-login',
  name: 'EAT 门户登录接入',
  description:
    '为自研 Web、服务端或公共客户端接入 EAT 门户的 Casdoor OIDC 单点登录，登记应用、实现登录回调并验证访问审批。',
  visibility: 'team',
  files: [],
  changelog: '添加门户登录接入指南',
  content: `---
name: eat-portal-login
description: 给业务应用接入 EAT 门户统一登录时使用。涵盖应用登记、OIDC 回调、账号关联和访问审批验收。
---

# 接入 EAT 门户登录

## 取得本应用的参数

先确认项目已有的登录框架、会话方式和对外域名。如果应用支持「通用 OIDC」，在现有配置入口接入。自研应用使用其框架维护的 OIDC 客户端库。

在目标 EAT 的「门户」找到本应用，或通过「注册应用」登记名称、登录入口、完整回调 URL、客户端类型和访问方式。例如登录入口可用 /auth/login，回调可用 /auth/callback。门户卡片打开的是登录入口。

请应用 owner 从「接入参数」取得当前环境的 issuer、clientId。issuer 指向 Casdoor。开发、生产分别登记。后端应用把 clientSecret 注入服务端的私密配置。浏览器和原生应用选公共客户端，使用 PKCE S256。凭证保留在所属环境的密钥管理中。

## 通过 EAT CLI 登记和维护应用

在开发者自己的 EAT 登录态下运行 \`eat whoami\`，首次使用时运行 \`eat login --server <EAT地址>\`。用 \`eat portal --help\` 确认当前 CLI 支持门户命令（0.17.0 起）。旧版本可以运行 \`eat self-update\`；如果目标平台还未分发新版，可以使用下方 HTTP 接口或网页流程。

1. 运行 \`eat portal list\`，按 Owner、登录入口和回调地址核对已有登记。已有应用沿用其 id。首次注册前请确认业务应用的域名、回调路径和访问策略。
2. 将以下完整配置保存为 portal.json，替换示例地址。loginUrl 是卡片打开的业务应用登录入口，redirectUri 是业务应用处理授权码的回调。description 和 logo 可以填空字符串。服务端应用使用 confidential，纯前端或原生应用使用 public。requiresApproval 为 true 时由当前 Owner 审批。

~~~json
{
  "name": "工单系统",
  "description": "",
  "logo": "",
  "loginUrl": "https://tickets.example.com/auth/login",
  "redirectUri": "https://tickets.example.com/auth/callback",
  "clientType": "confidential",
  "requiresApproval": true
}
~~~

3. 运行 \`eat portal register --file portal.json\`，保存返回的 id。命令也接受 \`--file -\` 从标准输入读取 JSON。如果注册请求中断，先重新查询列表核对结果，避免重复登记。
4. Owner 运行 \`eat portal credentials <id> --wait --out <新文件路径>\`，将路径选在仓库外。命令等待同步并创建私密 JSON 文件，包含 issuer、clientId，服务端应用还包含 clientSecret。将参数交给应用的密钥管理，避免将凭证输出到 Agent 对话或提交到 Git。超时后用同一 id 重试此命令。
5. 更改回调、名称或访问方式时，保留其他字段，运行 \`eat portal update <id> --file portal.json\`，再查询同步状态。

### 直接调用 EAT API

所有管理请求以开发者的 EAT 平台地址为基址，发送 \`Authorization: Bearer <个人 EAT Token>\`。\`GET /api/portal/apps\` 返回数组。\`POST /api/portal/apps\` 以 application/json 发送上面的完整对象并返回 id。\`PATCH /api/portal/apps/<id>\` 使用相同的完整对象。等列表中对应 id 的 synced 为 true 后，Owner 调用 \`GET /api/portal/apps/<id>/credentials\`。业务应用使用返回的 Casdoor issuer 完成下面的登录流程。

## 实现登录与回调

1. 从 issuer 的 /.well-known/openid-configuration 发现端点和签名公钥地址。登录入口生成一次性的 state、nonce 和 PKCE verifier，连同站内返回路径绑定到当前浏览器的短期会话。
2. 向授权端点发起 code 流程，传入 client_id、登记的 redirect_uri、state、nonce 和 S256 code_challenge。scope 从 openid profile 开始，需要邮箱时加 email。
3. 在回调处理授权失败和用户取消。成功时校验 state，带上原 redirect_uri 和 code_verifier 换取令牌。使用库验证 ID Token 的签名、issuer、audience、有效期和 nonce，随后清理本次登录状态。
4. 用 (iss, sub) 唯一关联本地成员。首次登录时创建最低权限成员或完成显式绑定，后续登录更新显示名等资料。服务端应用使用自己的安全会话 Cookie 登录，并返回之前保存的站内页面。

## 应用准入和业务权限

受限应用引导员工到 EAT「门户」申请，当前应用 owner 在申请中心审批。应用内的角色、数据权限由业务应用管理。管理员可从已登录且已绑定的本地成员中分配角色，每个受保护操作仍须校验业务权限。应用接入只需要当前登录用户的身份。由部署方为已确认身份的首位业务管理员分配角色。

## 验收

使用普通员工账号，从卡片和应用直接网址分别登录。确认首次访问能建立本地成员，同一身份再次登录仍对应同一成员，同一浏览器访问第二个应用可复用登录。对需要审批的应用，分别验证批准前被拒、批准后可登录，以及普通成员无法执行业务管理员操作。已有应用会话的失效时限由业务应用管理。
`,
};
