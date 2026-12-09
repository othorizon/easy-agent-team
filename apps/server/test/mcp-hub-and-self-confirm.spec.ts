/**
 * MCP Hub + 统一能力搜索（含 AI 语义检索与降级）+ CLI/MCP 本人确认安全开关 & @WebOnly 守卫端到端测试。
 */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://dev@127.0.0.1:5433/eat_test';
process.env.EAT_MCP_GATEWAY_ALLOW_PRIVATE = '1';

import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import * as schema from '../src/db/schema';

let app: NestFastifyApplication;
let adminWebToken: string;
let admin2WebToken: string;
let memberWebToken: string;
let adminCliToken: string;
let memberCliToken: string;
let memberApiKey: string;
let adminApiKey: string;
let memberId: string;

let fakeMcpServer: http.Server;
let fakeMcpUrl: string;
let lastMcpAuthHeader = '';

let fakeAiServer: http.Server;
let fakeAiUrl: string;
const fakeAiMode = { fail: false, badJson: false, callCount: 0 };

async function api(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  opts: { token?: string; payload?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await app.inject({
    method,
    url,
    payload: opts.payload as never,
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers ?? {}),
    },
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

async function issueCliToken(webToken: string): Promise<string> {
  const start = await api('POST', '/api/auth/device/start');
  expect(start.status).toBe(201);
  const approve = await api('POST', '/api/auth/device/approve', {
    token: webToken,
    payload: { userCode: start.body.userCode, tokenName: 'e2e-cli' },
  });
  expect(approve.status).toBe(201);
  const poll = await api('POST', '/api/auth/device/poll', {
    payload: { deviceCode: start.body.deviceCode },
  });
  expect(poll.body.status).toBe('approved');
  return poll.body.token as string;
}

function startFakeMcpServer(): Promise<void> {
  fakeMcpServer = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    lastMcpAuthHeader = String(req.headers.authorization ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method: string;
        params?: Record<string, any>;
      };
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake-sess-1' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-sentry', version: '1.0' } },
          }),
        );
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'list_issues',
                  description: 'List unresolved Sentry error issues for a project',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      project: { type: 'string', description: 'Project slug' },
                      limit: { type: 'integer', default: 5 },
                    },
                    required: ['project'],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'delete_issue',
                  description: 'Permanently delete a Sentry issue',
                  inputSchema: {
                    type: 'object',
                    properties: { issueId: { type: 'string' } },
                    required: ['issueId'],
                  },
                  annotations: { destructiveHint: true },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const toolArgs = msg.params?.arguments ?? {};
        if (name === 'list_issues') {
          // 返回 SSE 流，顺带验证客户端解析 text/event-stream 的能力
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ project: toolArgs.project, count: 2, authSeen: !!lastMcpAuthHeader }) }],
              isError: false,
            },
          });
          res.end(`event: message\ndata: ${payload}\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `deleted:${toolArgs.issueId}` }], isError: false },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    fakeMcpServer.listen(0, '127.0.0.1', () => {
      const addr = fakeMcpServer.address() as AddressInfo;
      fakeMcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
      resolve();
    });
  });
}

function startFakeAiServer(): Promise<void> {
  fakeAiServer = http.createServer((req, res) => {
    fakeAiMode.callCount += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (fakeAiMode.fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      const userPrompt = body.messages?.find((m) => m.role === 'user')?.content ?? '';
      const toolMatch = userPrompt.match(/^(T\d+)\s*\|\s*mcp\s*\|\s*sentry\/list_issues\b/m);
      const skillMatch = userPrompt.match(/^(S\d+)\s*\|\s*skill\s*\|\s*incident-guide\b/m);
      const content = fakeAiMode.badJson
        ? 'sorry I cannot rank'
        : JSON.stringify({
            tools: toolMatch ? [toolMatch[1]] : ['T0'],
            skills: skillMatch ? [skillMatch[1]] : ['S0'],
          });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    fakeAiServer.listen(0, '127.0.0.1', () => {
      const addr = fakeAiServer.address() as AddressInfo;
      fakeAiUrl = `http://127.0.0.1:${addr.port}/v1`;
      resolve();
    });
  });
}

beforeAll(async () => {
  await Promise.all([startFakeMcpServer(), startFakeAiServer()]);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await pool.query('drop schema public cascade; create schema public; drop schema if exists drizzle cascade;');
  await migrate(drizzle(pool), { migrationsFolder: path.resolve(process.cwd(), 'drizzle') });
  const db = drizzle(pool, { schema });
  const hash = await bcrypt.hash('password123', 4);
  const inserted = await db
    .insert(schema.users)
    .values([
      { name: '管理员A', email: 'admin1@test.dev', role: 'admin', passwordHash: hash },
      { name: '管理员B', email: 'admin2@test.dev', role: 'admin', passwordHash: hash },
      { name: '成员小李', email: 'member@test.dev', role: 'member', passwordHash: hash },
    ])
    .returning();
  memberId = inserted[2].id;
  await pool.end();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();

  adminWebToken = (await api('POST', '/api/auth/login', { payload: { email: 'admin1@test.dev', password: 'password123' } })).body.token;
  admin2WebToken = (await api('POST', '/api/auth/login', { payload: { email: 'admin2@test.dev', password: 'password123' } })).body.token;
  memberWebToken = (await api('POST', '/api/auth/login', { payload: { email: 'member@test.dev', password: 'password123' } })).body.token;
  adminCliToken = await issueCliToken(adminWebToken);
  memberCliToken = await issueCliToken(memberWebToken);
  memberApiKey = (await api('POST', '/api/auth/api-keys', { token: memberWebToken, payload: { name: 'member-key' } })).body.token;
  adminApiKey = (await api('POST', '/api/auth/api-keys', { token: adminWebToken, payload: { name: 'admin-key' } })).body.token;
});

afterAll(async () => {
  await app?.close();
  fakeMcpServer?.close();
  fakeAiServer?.close();
});

describe('MCP Hub, Capability Search & Self-Confirm Security', () => {
  it('syncs HTTP MCP tool catalog, toggles tools, and executes tools via gateway & direct modes', async () => {
    // 1. 准备环境变量凭证（成员无读取权限）
    expect((await api('POST', '/api/envs', { token: adminWebToken, payload: { slug: 'ops', name: '运维凭证' } })).status).toBe(201);
    expect(
      (await api('POST', '/api/envs/ops/variables', { token: adminWebToken, payload: { key: 'SENTRY_TOKEN', value: 'sntry-secret-999' } })).status,
    ).toBe(201);

    // 2. 创建经网关分发的 HTTP MCP + 直连 HTTP MCP + stdio MCP
    const created = await api('POST', '/api/mcp-configs', {
      token: adminWebToken,
      payload: {
        slug: 'sentry',
        name: 'Sentry 告警',
        description: '生产环境异常追踪',
        transport: 'http',
        url: fakeMcpUrl,
        headers: { Authorization: 'Bearer ${env:ops/SENTRY_TOKEN}' },
        visibility: 'team',
        gatewayEnabled: true,
      },
    });
    expect(created.status).toBe(201);

    await api('POST', '/api/mcp-configs', {
      token: adminWebToken,
      payload: {
        slug: 'sentry-direct',
        name: 'Sentry 直连',
        transport: 'http',
        url: fakeMcpUrl,
        headers: { Authorization: 'Bearer ${env:ops/SENTRY_TOKEN}' },
        visibility: 'team',
        gatewayEnabled: false,
      },
    });

    await api('POST', '/api/mcp-configs', {
      token: adminWebToken,
      payload: {
        slug: 'local-stdio',
        name: '本机 stdio',
        transport: 'stdio',
        command: 'echo',
        args: ['hi'],
        visibility: 'team',
        gatewayEnabled: false,
      },
    });

    // 3. 手动同步工具目录
    const syncRes = await api('POST', '/api/mcp-configs/sentry/sync-tools', { token: adminWebToken });
    expect(syncRes.status).toBe(201);
    expect(syncRes.body).toMatchObject({ ok: true, toolCount: 2 });

    await api('POST', '/api/mcp-configs/sentry-direct/sync-tools', { token: adminWebToken });

    // 4. 成员未订阅时：看得到 server、工具列表与 Schema，但调用返回 MCP_NOT_SUBSCRIBED
    const servers = await api('GET', '/api/mcp-hub/servers', { token: memberCliToken });
    expect(servers.status).toBe(200);
    const sentryServer = servers.body.find((s: any) => s.slug === 'sentry');
    expect(sentryServer).toMatchObject({ callable: true, subscribed: false, toolCount: 2, enabledToolCount: 2 });
    const stdioServer = servers.body.find((s: any) => s.slug === 'local-stdio');
    expect(stdioServer).toMatchObject({ callable: false });

    const schemaRes = await api('GET', '/api/mcp-hub/servers/sentry/tools/list_issues', { token: memberCliToken });
    expect(schemaRes.status).toBe(200);
    expect(schemaRes.body.inputSchema.required).toEqual(['project']);
    expect(schemaRes.body.subscribed).toBe(false);

    const deniedCall = await api('POST', '/api/mcp-hub/call', {
      token: memberCliToken,
      payload: { server: 'sentry', tool: 'list_issues', arguments: { project: 'web' } },
    });
    expect(deniedCall.status).toBe(403);
    expect(deniedCall.body.error).toBe('MCP_NOT_SUBSCRIBED');

    // 5. 成员通过 CLI 申请订阅 sentry → 普通成员无权限，无论开关如何都落 pending 且 selfConfirm=false
    const subReq = await api('POST', '/api/mcp-configs/sentry/subscribe', {
      token: memberCliToken,
      payload: { reason: '排查线上报错' },
    });
    expect(subReq.status).toBe(201);
    expect(subReq.body.status).toBe('pending');
    expect(subReq.body.requestId).toBeTruthy();
    expect(subReq.body.selfConfirm).toBeUndefined();

    // 管理员用 CLI Token 尝试审批 → @WebOnly 拦截 403
    const cliDecide = await api('POST', `/api/requests/${subReq.body.requestId}/decision`, {
      token: adminCliToken,
      payload: { decision: 'approved' },
    });
    expect(cliDecide.status).toBe(403);
    expect(cliDecide.body.error).toBe('WEB_ONLY');

    // 管理员用 Web Token 批准
    const webDecide = await api('POST', `/api/requests/${subReq.body.requestId}/decision`, {
      token: adminWebToken,
      payload: { decision: 'approved' },
    });
    expect(webDecide.status).toBe(201);

    // 6. 成员调用经网关的 sentry/list_issues（即便没有 ops/SENTRY_TOKEN 读取权限也能成功）
    const okCall = await api('POST', '/api/mcp-hub/call', {
      token: memberCliToken,
      payload: { server: 'sentry', tool: 'list_issues', arguments: { project: 'web-api' } },
    });
    expect(okCall.status, JSON.stringify(okCall.body)).toBe(201);
    expect(okCall.body.isError).toBe(false);
    const parsedOut = JSON.parse(okCall.body.content[0].text);
    expect(parsedOut).toEqual({ project: 'web-api', count: 2, authSeen: true });
    expect(lastMcpAuthHeader).toBe('Bearer sntry-secret-999');

    // 验证调用记录落入 mcp_gateway_call，entry=cli
    const callLogs = await api('GET', '/api/mcp-gateway/calls?slug=sentry', { token: adminWebToken });
    expect(callLogs.body.items.length).toBeGreaterThanOrEqual(1);
    expect(callLogs.body.items[0]).toMatchObject({ toolName: 'list_issues', entry: 'cli', status: 200 });

    // 7. 禁用高危工具 delete_issue 后，成员调用被拒
    const toggleRes = await api('PATCH', '/api/mcp-configs/sentry/tools/delete_issue', {
      token: adminWebToken,
      payload: { enabled: false },
    });
    expect(toggleRes.status).toBe(200);
    const disabledCall = await api('POST', '/api/mcp-hub/call', {
      token: memberCliToken,
      payload: { server: 'sentry', tool: 'delete_issue', arguments: { issueId: '1' } },
    });
    expect(disabledCall.status).toBe(403);
    expect(disabledCall.body.error).toBe('MCP_TOOL_DISABLED');

    // 8. 直连模式（gatewayEnabled=false）严守用户自身 env 权限
    await api('POST', '/api/mcp-configs/sentry-direct/subscribers', {
      token: adminWebToken,
      payload: { userId: memberId },
    });
    const directDenied = await api('POST', '/api/mcp-hub/call', {
      token: memberCliToken,
      payload: { server: 'sentry-direct', tool: 'list_issues', arguments: { project: 'web' } },
    });
    expect(directDenied.status).toBe(403);
    expect(directDenied.body.error).toBe('PERMISSION_REQUIRED');

    // 9. 批量调用与 stdio 拦截
    const batchRes = await api('POST', '/api/mcp-hub/batch', {
      token: memberCliToken,
      payload: {
        calls: [
          { server: 'sentry', tool: 'list_issues', arguments: { project: 'p1' } },
          { server: 'local-stdio', tool: 'any', arguments: {} },
        ],
      },
    });
    expect(batchRes.status).toBe(201);
    expect(batchRes.body.results[0].ok).toBe(true);
    expect(batchRes.body.results[1].ok).toBe(false);
    expect(batchRes.body.results[1].error.code).toBe('MCP_STDIO_UNSUPPORTED');
  });

  it('supports unified capability search (keyword + AI semantic rerank + fallback) and cloud /mcp meta-tools', async () => {
    // 创建一个团队可见 Skill 与一个管理员私有 Skill
    await api('POST', '/api/skills/push', {
      token: adminWebToken,
      payload: {
        slug: 'incident-guide',
        name: '线上故障复盘规范',
        description: '排查故障与输出复盘文档的标准步骤',
        content: '# 线上故障复盘规范\n1. 先查错误日志\n2. 输出根因',
        visibility: 'team',
      },
    });
    await api('POST', '/api/skills/push', {
      token: adminWebToken,
      payload: {
        slug: 'admin-secret-skill',
        name: '私有内部流程',
        description: '排查故障专用私有脚本',
        content: '# private',
        visibility: 'private',
      },
    });

    // 1. 无 AI 配置时：关键词分组搜索（且不泄露私有 Skill；已禁用的 sentry/delete_issue 不出现）
    const kwRes = await api('GET', '/api/capabilities/search?q=Sentry', { token: memberCliToken });
    expect(kwRes.status).toBe(200);
    expect(kwRes.body.searchMode).toBe('keyword');
    const sentryTools = kwRes.body.tools.filter((t: any) => t.server === 'sentry').map((t: any) => t.name);
    expect(sentryTools).toContain('list_issues');
    expect(sentryTools).not.toContain('delete_issue'); // 已禁用

    const kwSkill = await api('GET', '/api/capabilities/search?q=%E6%8E%92%E6%9F%A5%E6%95%85%E9%9A%9C', {
      token: memberCliToken,
    });
    expect(kwSkill.body.skills.map((s: any) => s.slug)).toEqual(['incident-guide']);

    // 2. 启用平台 AI → 语义检索命中无字面重叠的查询 + 命中缓存
    expect(
      (
        await api('PUT', '/api/admin/ai-settings', {
          token: adminWebToken,
          payload: { apiBaseUrl: fakeAiUrl, apiKey: 'sk-fake', model: 'mock-gpt', enabled: true },
        })
      ).status,
    ).toBe(200);
    const beforeCalls = fakeAiMode.callCount;
    const aiRes = await api('GET', '/api/capabilities/search?q=%E6%9F%A5%E7%9C%8B%E7%94%9F%E4%BA%A7%E5%B4%A9%E6%BA%83', {
      token: memberCliToken,
    });
    expect(aiRes.status).toBe(200);
    expect(aiRes.body.searchMode).toBe('ai');
    expect(aiRes.body.tools[0].name).toBe('list_issues');
    expect(aiRes.body.skills[0].slug).toBe('incident-guide');
    expect(fakeAiMode.callCount).toBe(beforeCalls + 1);

    // 重复相同查询走缓存，不重复调 AI
    const cachedRes = await api('GET', '/api/capabilities/search?q=%E6%9F%A5%E7%9C%8B%E7%94%9F%E4%BA%A7%E5%B4%A9%E6%BA%83', {
      token: memberCliToken,
    });
    expect(cachedRes.body.searchMode).toBe('ai');
    expect(fakeAiMode.callCount).toBe(beforeCalls + 1);

    // AI 报错时静默降级为关键词匹配
    fakeAiMode.fail = true;
    const fallbackRes = await api('GET', '/api/capabilities/search?q=Sentry', { token: memberCliToken });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body.searchMode).toBe('keyword');
    expect(fallbackRes.body.tools.length).toBeGreaterThan(0);
    fakeAiMode.fail = false;

    // 3. 验证云端 /mcp 端点的 Meta-Tools
    const rpc = async (method: string, params?: unknown, key = memberApiKey) => {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });
      return JSON.parse(res.body);
    };
    const toolsList = await rpc('tools/list');
    const names = toolsList.result.tools.map((t: any) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'search_capabilities',
        'list_mcp_servers',
        'get_mcp_tool_schema',
        'call_mcp_tool',
        'subscribe_mcp',
        'read_skill',
        'subscribe_skill',
      ]),
    );

    const mcpCallRes = await rpc('tools/call', {
      name: 'call_mcp_tool',
      arguments: { server: 'sentry', tool: 'list_issues', arguments: { project: 'cloud-svc' } },
    });
    expect(mcpCallRes.result.isError).toBeFalsy();
    const mcpCallData = JSON.parse(mcpCallRes.result.content[0].text);
    expect(JSON.parse(mcpCallData.content[0].text)).toMatchObject({ project: 'cloud-svc', count: 2 });

    const readSkillRes = await rpc('tools/call', { name: 'read_skill', arguments: { slug: 'incident-guide' } });
    expect(JSON.parse(readSkillRes.result.content[0].text).content).toContain('线上故障复盘规范');
  });

  it('enforces requireCliSelfConfirm toggle (default off, web-only mutation, strict self-only approval isolation)', async () => {
    // 1. 默认关闭：成员用 CLI 直接订阅 team Skill → 立即生效；管理员2用 CLI 直接订阅团队 MCP → 立即生效
    const accDefault = await api('GET', '/api/account', { token: memberWebToken });
    expect(accDefault.body.requireCliSelfConfirm).toBe(false);

    const subDefaultSkill = await api('POST', '/api/skills/incident-guide/subscribe', {
      token: memberCliToken,
      payload: {},
    });
    expect(subDefaultSkill.status).toBe(201);
    expect(subDefaultSkill.body).toMatchObject({ ok: true, status: 'approved' });
    await api('DELETE', '/api/skills/incident-guide/subscribe', { token: memberWebToken });

    // 2. CLI / API Key 无权修改安全开关（@WebOnly -> 403 WEB_ONLY）
    const cliToggle = await api('PATCH', '/api/account/security', {
      token: memberCliToken,
      payload: { requireCliSelfConfirm: true },
    });
    expect(cliToggle.status).toBe(403);
    expect(cliToggle.body.error).toBe('WEB_ONLY');

    const apiKeyToggle = await api('PATCH', '/api/account/security', {
      token: adminApiKey,
      payload: { requireCliSelfConfirm: true },
    });
    expect(apiKeyToggle.status).toBe(403);
    expect(apiKeyToggle.body.error).toBe('WEB_ONLY');

    // 3. 成员在 Web 开启开关 → CLI 订阅 team Skill 被拦成待本人确认单
    expect(
      (await api('PATCH', '/api/account/security', { token: memberWebToken, payload: { requireCliSelfConfirm: true } })).status,
    ).toBe(200);

    const subPending = await api('POST', '/api/skills/incident-guide/subscribe', {
      token: memberCliToken,
      payload: { reason: 'Agent 需要同步故障复盘规范' },
    });
    expect(subPending.status).toBe(201);
    expect(subPending.body).toMatchObject({ ok: true, status: 'pending', selfConfirm: true });
    const skillReqId = subPending.body.requestId as string;
    expect(skillReqId).toBeTruthy();

    // 未确认前 Skill 仍未订阅
    const skillBefore = await api('GET', '/api/skills/incident-guide', { token: memberWebToken });
    expect(skillBefore.body.subscribed).toBe(false);

    // 管理员A / 管理员B 既看不到也批不了成员的本人确认单！
    const adminInbox = await api('GET', '/api/requests?scope=inbox', { token: adminWebToken });
    expect(adminInbox.body.items.some((r: any) => r.id === skillReqId)).toBe(false);
    const adminGet = await api('GET', `/api/requests/${skillReqId}`, { token: adminWebToken });
    expect(adminGet.status).toBe(404);
    const adminApproveAttempt = await api('POST', `/api/requests/${skillReqId}/decision`, {
      token: adminWebToken,
      payload: { decision: 'approved' },
    });
    expect(adminApproveAttempt.status).toBe(404);

    // 成员用 CLI Token 尝试自批 → @WebOnly 拦截
    const memberCliSelfApprove = await api('POST', `/api/requests/${skillReqId}/decision`, {
      token: memberCliToken,
      payload: { decision: 'approved' },
    });
    expect(memberCliSelfApprove.status).toBe(403);
    expect(memberCliSelfApprove.body.error).toBe('WEB_ONLY');

    // 成员本人在 Web 待审批箱可见并可确认
    const memberInbox = await api('GET', '/api/requests?scope=inbox', { token: memberWebToken });
    const found = memberInbox.body.items.find((r: any) => r.id === skillReqId);
    expect(found).toMatchObject({ type: 'skill', selfConfirm: true, canApprove: true });

    const approved = await api('POST', `/api/requests/${skillReqId}/decision`, {
      token: memberWebToken,
      payload: { decision: 'approved' },
    });
    expect(approved.status).toBe(201);
    expect(approved.body.request.status).toBe('approved');

    const skillAfter = await api('GET', '/api/skills/incident-guide', { token: memberWebToken });
    expect(skillAfter.body.subscribed).toBe(true);

    // 4. 管理员A 开启开关后，用 CLI 订阅自己原本可直接通过的 MCP → 仅管理员A 本人可见可批，管理员B 不可见！
    await api('DELETE', '/api/mcp-configs/sentry/subscribe', { token: adminWebToken });
    await api('PATCH', '/api/account/security', { token: adminWebToken, payload: { requireCliSelfConfirm: true } });

    const adminMcpSub = await api('POST', '/api/mcp-configs/sentry/subscribe', {
      token: adminCliToken,
      payload: { reason: 'Agent 请求调用 Sentry' },
    });
    expect(adminMcpSub.status).toBe(201);
    expect(adminMcpSub.body).toMatchObject({ status: 'pending', selfConfirm: true });
    const mcpReqId = adminMcpSub.body.requestId as string;
    expect(mcpReqId).toBeTruthy();

    // 管理员B 在统一审批箱与旧 MCP 订阅申请弹窗中都看不到管理员A 的本人确认单
    const admin2Inbox = await api('GET', '/api/requests?scope=inbox', { token: admin2WebToken });
    expect(admin2Inbox.body.items.some((r: any) => r.id === mcpReqId)).toBe(false);
    const admin2LegacyMcpReqs = await api('GET', '/api/mcp-configs/subscription-requests?status=pending', {
      token: admin2WebToken,
    });
    expect(admin2LegacyMcpReqs.body.length).toBe(0);

    // 管理员A 在 Web 自批 → approval_request 应转为 approved（验证 0053 触发器修复，不误标 withdrawn）
    const adminSelfApprove = await api('POST', `/api/requests/${mcpReqId}/decision`, {
      token: adminWebToken,
      payload: { decision: 'approved' },
    });
    expect(adminSelfApprove.status).toBe(201);
    expect(adminSelfApprove.body.request.status).toBe('approved');

    // 验证管理员A 现在确实拿到了订阅
    const adminServers = await api('GET', '/api/mcp-hub/servers', { token: adminCliToken });
    expect(adminServers.body.find((s: any) => s.slug === 'sentry').subscribed).toBe(true);
  });
});
