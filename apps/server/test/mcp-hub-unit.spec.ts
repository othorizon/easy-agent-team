/**
 * 无外部数据库依赖的单元测试：
 * 覆盖 McpUpstreamClient（真 HTTP 假上游：分页 / SSE / 重定向拒 / 鉴权错 / 超时）、
 * AuthGuard @WebOnly 守卫、needsSelfConfirm、能力搜索分词、以及本人确认审批卡片渲染。
 */
process.env.EAT_MCP_GATEWAY_ALLOW_PRIVATE = '1';

import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { collectEnvRefs, hasEnvRef, replaceEnvRefs } from '@eat/shared';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { needsSelfConfirm, WEB_ONLY_KEY, type AuthUser } from '../src/auth/auth.decorators';
import { AuthGuard } from '../src/auth/auth.guard';
import { tokenizeQuery } from '../src/capabilities/capabilities.service';
import { McpUpstreamClient, McpUpstreamError, parseMcpHttpResponse } from '../src/mcp-hub/mcp-upstream.client';
import { approvalCardLines, buildApprovalCard } from '../src/requests/approval-card';
import { RequestTypes } from '../src/requests/request-types';

let server: http.Server;
let baseUrl: string;
let deleteCount = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1/secret' });
      res.end();
      return;
    }
    if (req.url === '/unauth') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'nope' }));
      return;
    }
    if (req.url === '/slow') {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        }
      }, 2_000);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (req.method === 'DELETE') {
      deleteCount += 1;
      res.writeHead(204);
      res.end();
      return;
    }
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
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          }),
        );
        return;
      }
      if (msg.method === 'tools/list') {
        const cursor = msg.params?.cursor;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!cursor) {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 't1', description: 'First tool', inputSchema: { type: 'object', properties: {} } }],
                nextCursor: 'p2',
              },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 't2', description: 'Second tool', annotations: { readOnlyHint: true } }],
              },
            }),
          );
        }
        return;
      }
      if (msg.method === 'tools/call') {
        if (msg.params?.name === 't2') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const note = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } });
          const ans = JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `ok:${msg.params.arguments?.x}` }], isError: false },
          });
          // 刻意不调用 res.end()，验证 M4：客户端收到目标 id 帧后立即返回并断开，不挂到超时
          res.write(`event: message\ndata: ${note}\n\nevent: message\ndata: ${ans}\n\n`);
          return;
        }
        if (msg.params?.name === 't2-ended') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const ans = JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: `ended:${msg.params.arguments?.x}` }], isError: false },
          });
          res.end(`event: message\ndata: ${ans}\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'failed' }], isError: true },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('McpUpstreamClient & response parsing', () => {
  const client = new McpUpstreamClient();

  it('parses JSON, batch JSON, and SSE streams by matching JSON-RPC id', () => {
    expect(parseMcpHttpResponse('application/json', '{"jsonrpc":"2.0","id":2,"result":{"ok":true}}', 2)).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { ok: true },
    });
    expect(
      parseMcpHttpResponse(
        'application/json',
        '[{"jsonrpc":"2.0","id":1,"result":{"a":1}},{"jsonrpc":"2.0","id":2,"result":{"a":2}}]',
        2,
      ),
    ).toEqual({ jsonrpc: '2.0', id: 2, result: { a: 2 } });
    expect(
      parseMcpHttpResponse(
        'text/event-stream',
        'event: message\ndata: {"jsonrpc":"2.0","method":"ping"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"v":9}}\n\n',
        3,
      ),
    ).toEqual({ jsonrpc: '2.0', id: 3, result: { v: 9 } });
    expect(() => parseMcpHttpResponse('application/json', 'not-json', 1)).toThrow(McpUpstreamError);
  });

  it('lists paginated tools, calls SSE/JSON tools, and closes sessions', async () => {
    const beforeDel = deleteCount;
    const target = { url: new URL(`${baseUrl}/mcp`), headers: { authorization: 'Bearer tok' } };
    const tools = await client.listTools(target);
    expect(tools.map((t) => t.name)).toEqual(['t1', 't2']);
    expect(tools[1].annotations).toEqual({ readOnlyHint: true });

    const ok = await client.callTool(target, 't2', { x: 7 });
    expect(ok.isError).toBe(false);
    expect(ok.content[0].text).toBe('ok:7');

    const okEnded = await client.callTool(target, 't2-ended', { x: 9 });
    expect(okEnded.isError).toBe(false);
    expect(okEnded.content[0].text).toBe('ended:9');

    const fail = await client.callTool(target, 't1', {});
    expect(fail.isError).toBe(true);

    // 等待异步 DELETE 完成
    await new Promise((r) => setTimeout(r, 50));
    expect(deleteCount).toBeGreaterThan(beforeDel);
  });

  it('rejects redirects, auth failures, and enforces timeouts', async () => {
    await expect(client.listTools({ url: new URL(`${baseUrl}/redirect`), headers: {} })).rejects.toMatchObject({
      code: 'MCP_UPSTREAM_REDIRECT',
    });
    await expect(client.listTools({ url: new URL(`${baseUrl}/unauth`), headers: {} })).rejects.toMatchObject({
      code: 'MCP_UPSTREAM_AUTH_FAILED',
    });
    await expect(client.listTools({ url: new URL(`${baseUrl}/slow`), headers: {} }, 150)).rejects.toMatchObject({
      code: 'MCP_UPSTREAM_TIMEOUT',
    });
  });
});

describe('Self-confirm security & AuthGuard @WebOnly', () => {
  it('evaluates needsSelfConfirm strictly by tokenKind and user switch', () => {
    const base: AuthUser = { id: 'u1', name: 'A', email: 'a@b.c', role: 'admin', tokenId: 't1' };
    expect(needsSelfConfirm({ ...base, tokenKind: 'web', requireCliSelfConfirm: true })).toBe(false);
    expect(needsSelfConfirm({ ...base, tokenKind: 'cli', requireCliSelfConfirm: false })).toBe(false);
    expect(needsSelfConfirm({ ...base, tokenKind: 'apikey', requireCliSelfConfirm: false })).toBe(false);
    expect(needsSelfConfirm({ ...base, tokenKind: 'cli', requireCliSelfConfirm: true })).toBe(true);
    expect(needsSelfConfirm({ ...base, tokenKind: 'apikey', requireCliSelfConfirm: true })).toBe(true);
  });

  it('blocks cli and apikey tokens on @WebOnly endpoints while allowing web tokens', async () => {
    const makeCtx = (token: string): ExecutionContext => {
      const req: Record<string, unknown> = { headers: { authorization: `Bearer ${token}` } };
      return {
        getHandler: () => (() => undefined) as never,
        getClass: () => class {} as never,
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
    };

    const reflector = {
      getAllAndOverride: (key: string) => (key === WEB_ONLY_KEY ? true : undefined),
    } as unknown as Reflector;

    const authService = {
      authenticate: async (token: string): Promise<AuthUser | null> => ({
        id: 'u1',
        name: 'A',
        email: 'a@b.c',
        role: 'admin',
        tokenId: 't1',
        tokenKind: token as 'web' | 'cli' | 'apikey',
      }),
    };
    const accountService = { onboarding: async () => ({ required: false }) };
    const guard = new AuthGuard(reflector, authService as never, accountService as never);

    expect(await guard.canActivate(makeCtx('web'))).toBe(true);
    await expect(guard.canActivate(makeCtx('cli'))).rejects.toThrow(ForbiddenException);
    await expect(guard.canActivate(makeCtx('apikey'))).rejects.toThrow(ForbiddenException);
  });

  it('isolates self_confirm requests in RequestTypes SQL and renders self-confirm Feishu cards', () => {
    const types = new RequestTypes();
    types.register({
      type: 'skill',
      label: 'Skill 订阅',
      owner: 'r.requester_id',
      resourceExists: 'true',
      invalidReason: 'NULL::text',
      approve: async () => undefined,
      reject: async () => undefined,
      withdraw: async () => undefined,
      resubmit: async () => undefined,
    });
    expect(types.approver()).toContain('CASE WHEN r.self_confirm THEN');
    expect(types.scope()).toContain('CASE WHEN r.self_confirm THEN');

    const row = {
      id: 'req-1',
      type: 'skill',
      status: 'pending',
      execution: null,
      target_name: '故障复盘规范',
      details: { slug: 'incident-guide' },
      reason: 'CLI 订阅',
      rejection_reason: null,
      closed_reason: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
      decided_at: null,
      requester_name: '小李',
      requester_email: 'li@test.dev',
      approver_name: null,
      self_confirm: true,
    };
    expect(approvalCardLines(row, 'approver')).toContain('确认方式：本人确认（由 CLI / MCP 发起）');
    const card = buildApprovalCard(row, { view: 'pending', detailUrl: 'https://eat.dev/requests?request=req-1' }) as {
      header: { title: { content: string } };
    };
    expect(card.header.title.content).toBe('EAT 待本人确认');
  });

  it('tokenizes mixed Chinese and English capability search queries', () => {
    const tokens = tokenizeQuery('排查线上报错 sentry_issues');
    expect(tokens).toEqual(expect.arrayContaining(['排查', '线上', '报错', 'sentry', 'issues', 'sentry_issues']));
  });
});

describe('Stateless env-ref helpers & no shared stateful RegExp guardrail', () => {
  it('detects, collects, and replaces ${env:slug/KEY} without shared lastIndex state', () => {
    const sample = 'Bearer ${env:prod-api/TOKEN} and ${env:prod-api/ORG_ID} + ${env:shared/KEY_1}';
    // Repeated interleaved calls must produce identical results every time
    for (let i = 0; i < 3; i++) {
      expect(hasEnvRef(sample)).toBe(true);
      expect(hasEnvRef('Bearer plain-token')).toBe(false);
      const refs = collectEnvRefs([sample, 'https://${env:prod-api/TOKEN}.example.com']);
      expect([...refs.keys()].sort()).toEqual(['prod-api', 'shared']);
      expect([...refs.get('prod-api')!].sort()).toEqual(['ORG_ID', 'TOKEN']);
      expect([...refs.get('shared')!]).toEqual(['KEY_1']);
      expect(replaceEnvRefs(sample, (_whole, env, key) => `<${env}:${key}>`)).toBe(
        'Bearer <prod-api:TOKEN> and <prod-api:ORG_ID> + <shared:KEY_1>',
      );
    }
  });

  it('forbids module-level /g or /y RegExp constants across workspace source files', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const roots = [
      path.join(repoRoot, 'packages/shared/src'),
      path.join(repoRoot, 'apps/server/src'),
      path.join(repoRoot, 'apps/cli/src'),
      path.join(repoRoot, 'apps/web/src'),
    ];
    const collectTsFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectTsFiles(full));
        else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
      }
      return out;
    };

    const unwrap = (expr: ts.Expression): ts.Expression => {
      let cur = expr;
      while (
        ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isTypeAssertionExpression(cur)
      ) {
        cur = cur.expression;
      }
      return cur;
    };

    const isStatefulRegexExpr = (expr: ts.Expression): boolean => {
      const target = unwrap(expr);
      if (ts.isRegularExpressionLiteral(target)) {
        const text = target.getText();
        const lastSlash = text.lastIndexOf('/');
        const flags = lastSlash >= 0 ? text.slice(lastSlash + 1) : '';
        return /[gy]/.test(flags);
      }
      if (
        (ts.isNewExpression(target) || ts.isCallExpression(target)) &&
        ts.isIdentifier(target.expression) &&
        target.expression.text === 'RegExp' &&
        target.arguments &&
        target.arguments.length >= 2
      ) {
        const flagsArg = unwrap(target.arguments[1]);
        if (ts.isStringLiteral(flagsArg) || ts.isNoSubstitutionTemplateLiteral(flagsArg)) {
          return /[gy]/.test(flagsArg.text);
        }
      }
      return false;
    };

    const violations: string[] = [];

    for (const root of roots) {
      for (const file of collectTsFiles(root)) {
        const source = fs.readFileSync(file, 'utf8');
        const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
        const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
        const rel = path.relative(repoRoot, file);

        const report = (node: ts.Node, name: string, scope: string) => {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(
            `${rel}:${line} declares ${scope} stateful RegExp "${name}" (/g or /y). ` +
              'Fix: store the pattern source string or export a factory/helper that creates a fresh RegExp per call (avoids shared lastIndex pollution).',
          );
        };

        const visit = (node: ts.Node) => {
          if (ts.isVariableStatement(node) && node.parent === sf) {
            for (const decl of node.declarationList.declarations) {
              if (decl.initializer && isStatefulRegexExpr(decl.initializer)) {
                report(decl, decl.name.getText(sf), 'module-level');
              }
            }
          } else if (
            ts.isPropertyDeclaration(node) &&
            node.initializer &&
            node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) &&
            isStatefulRegexExpr(node.initializer)
          ) {
            report(node, node.name.getText(sf), 'class-static');
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
    }

    expect(violations).toEqual([]);
  });
});
