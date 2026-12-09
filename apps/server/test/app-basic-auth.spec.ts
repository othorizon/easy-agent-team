import * as http from 'node:http';
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../src/auth/auth.decorators';
import { AppsService, type AppRow } from '../src/deploy/apps.service';
import { DokployClient } from '../src/deploy/dokploy.client';
import type { DokploySettingsService } from '../src/deploy/dokploy-settings.service';
import { McpToolsService } from '../src/mcp-server/mcp-tools.service';

const DOK_TOKEN = 'dok-basic-auth-test-token';
let server: http.Server;
let apiUrl: string;
let securitySeq = 0;
let return404ForSecurity = false;
const dokCalls: Array<{ op: string; body: Record<string, unknown> }> = [];
const mockSecurity: Record<string, Array<{ securityId: string; username: string; password: string; createdAt: string }>> = {};

const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => resolve(body ? (JSON.parse(body) as Record<string, unknown>) : {}));
  });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const json = (status: number, data: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (req.headers['x-api-key'] !== DOK_TOKEN) return json(401, { message: 'unauthorized' });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST') {
      void readBody(req).then((body) => {
        if (return404ForSecurity && url.pathname.startsWith('/api/security.')) {
          return res.writeHead(404).end();
        }
        switch (url.pathname) {
          case '/api/security.create': {
            dokCalls.push({ op: 'create', body });
            securitySeq += 1;
            const appId = String(body.applicationId ?? '');
            const list = (mockSecurity[appId] ??= []);
            list.push({
              securityId: `sec-${securitySeq}`,
              username: String(body.username ?? ''),
              password: `$2a$10$hash-${String(body.password ?? '')}`,
              createdAt: `2026-09-02T08:0${securitySeq}:00.000Z`,
            });
            return json(200, true);
          }
          case '/api/security.update': {
            dokCalls.push({ op: 'update', body });
            const sid = String(body.securityId ?? '');
            for (const list of Object.values(mockSecurity)) {
              const hit = list.find((s) => s.securityId === sid);
              if (hit) {
                hit.username = String(body.username ?? hit.username);
                hit.password = `$2a$10$hash-${String(body.password ?? '')}`;
              }
            }
            return json(200, true);
          }
          case '/api/security.delete': {
            dokCalls.push({ op: 'delete', body });
            const sid = String(body.securityId ?? '');
            for (const [appId, list] of Object.entries(mockSecurity)) {
              mockSecurity[appId] = list.filter((s) => s.securityId !== sid);
            }
            return json(200, true);
          }
          default:
            return res.writeHead(404).end();
        }
      });
      return;
    }
    if (url.pathname === '/api/application.one') {
      const appId = url.searchParams.get('applicationId') ?? '';
      return json(200, {
        applicationId: appId,
        name: 'App',
        appName: 'app-1',
        env: '',
        buildArgs: '',
        buildSecrets: '',
        createEnvFile: true,
        security: [
          ...(mockSecurity[appId] ?? []),
          { securityId: '', username: 'broken-no-id' },
        ],
      });
    }
    return res.writeHead(404).end();
  });
  apiUrl = await new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}/api`)),
  );
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const adminUser: AuthUser = { id: 'u-admin', email: 'admin@test', name: 'Admin', role: 'admin', tokenId: 't-admin' };
const ownerUser: AuthUser = { id: 'u-owner', email: 'owner@test', name: 'Owner', role: 'member', tokenId: 't-owner' };
const memberUser: AuthUser = { id: 'u-member', email: 'member@test', name: 'Member', role: 'member', tokenId: 't-member' };
const outsiderUser: AuthUser = { id: 'u-out', email: 'out@test', name: 'Outsider', role: 'member', tokenId: 't-out' };

function makeApp(overrides: Partial<AppRow>): AppRow {
  return {
    id: 'app-uuid-1',
    slug: 'crm-tool',
    name: 'CRM',
    repoUrl: 'https://git.example.com/crm.git',
    branch: 'main',
    buildType: 'dockerfile',
    dockerfile: 'Dockerfile',
    dockerContextPath: '',
    publishDirectory: '.',
    staticSpa: false,
    port: 3000,
    domain: null,
    domainHttps: false,
    dokployDomainId: null,
    dokployApplicationId: 'dok-app-1',
    description: '',
    ownerId: ownerUser.id,
    managed: true,
    deployApproved: true,
    deploySelfConfirm: false,
    repoVersion: 1,
    approvedRepoVersion: 1,
    approvedBy: adminUser.id,
    approvedAt: new Date(),
    approvalRequestedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

describe('App Basic Auth (DokployClient + AppsService + McpToolsService)', () => {
  const appsBySlug = new Map<string, AppRow>([
    ['crm-tool', makeApp({ id: 'app-1', slug: 'crm-tool', dokployApplicationId: 'dok-app-1', ownerId: ownerUser.id })],
    ['other-app', makeApp({ id: 'app-2', slug: 'other-app', dokployApplicationId: 'dok-app-2', ownerId: memberUser.id })],
  ]);
  const membersByAppId = new Map<string, Set<string>>([
    ['app-1', new Set([memberUser.id])],
    ['app-2', new Set()],
  ]);
  const audits: Array<Record<string, unknown>> = [];
  let service: AppsService;
  let mcpTools: McpToolsService;

  beforeEach(() => {
    dokCalls.length = 0;
    audits.length = 0;
    securitySeq = 0;
    return404ForSecurity = false;
    for (const key of Object.keys(mockSecurity)) delete mockSecurity[key];

    const dokploySettings = {
      client: async () => new DokployClient({ apiUrl, apiToken: DOK_TOKEN }),
      callDokploy: async <T>(fn: () => Promise<T>, note: string) => {
        try {
          return await fn();
        } catch (err) {
          throw new ServiceUnavailableException({ error: 'DEPLOY_BACKEND_UNAVAILABLE', message: `${note}: ${(err as Error).message}` });
        }
      },
    } as unknown as DokploySettingsService;

    const audit = {
      record: vi.fn(async (entry: Record<string, unknown>) => {
        audits.push(entry);
      }),
    };

    service = new AppsService({} as never, audit as never, dokploySettings, {} as never, {} as never);
    vi.spyOn(service, 'getApp').mockImplementation(async (slug: string) => {
      const found = appsBySlug.get(slug);
      if (!found) throw new NotFoundException({ error: 'NOT_FOUND', message: `应用 ${slug} 不存在` });
      return found;
    });
    vi.spyOn(service, 'isMember').mockImplementation(async (app: AppRow, user: AuthUser) => {
      if (user.role === 'admin' || app.ownerId === user.id) return true;
      return membersByAppId.get(app.id)?.has(user.id) ?? false;
    });

    mcpTools = new McpToolsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      service,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  it('enforces member read and owner/admin write permissions', async () => {
    await expect(service.listBasicAuth(outsiderUser, 'crm-tool')).rejects.toThrow(ForbiddenException);
    await expect(service.createBasicAuth(memberUser, 'crm-tool', { username: 'a', password: 'p' })).rejects.toThrow(ForbiddenException);
    await expect(service.upsertBasicAuth(memberUser, 'crm-tool', { username: 'a', password: 'p' })).rejects.toThrow(ForbiddenException);
    await expect(service.deleteBasicAuthByUsername(memberUser, 'crm-tool', 'ghost')).rejects.toThrow(ForbiddenException);

    const list = await service.listBasicAuth(memberUser, 'crm-tool');
    expect(list).toEqual({ appSlug: 'crm-tool', enabled: false, items: [] });
  });

  it('supports create, duplicate check, update, IDOR protection, delete, clear and redacts passwords in responses and audits', async () => {
    const created = await service.createBasicAuth(ownerUser, 'crm-tool', { username: 'alice', password: 'pw-secret-1' });
    expect(created).toEqual({ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:01:00.000Z' });
    expect('password' in created).toBe(false);
    expect(dokCalls).toEqual([{ op: 'create', body: { applicationId: 'dok-app-1', username: 'alice', password: 'pw-secret-1' } }]);

    await expect(service.createBasicAuth(ownerUser, 'crm-tool', { username: 'alice', password: 'pw-2' })).rejects.toThrow(ConflictException);

    const second = await service.createBasicAuth(adminUser, 'crm-tool', { username: 'bob', password: 'pw-secret-2' });
    expect(second.id).toBe('sec-2');

    // Cross-app IDOR: other-app has sec-3; crm-tool owner cannot modify or delete sec-3 via crm-tool
    const otherSec = await service.createBasicAuth(memberUser, 'other-app', { username: 'other', password: 'pw-other' });
    dokCalls.length = 0;
    await expect(service.updateBasicAuth(ownerUser, 'crm-tool', otherSec.id, { password: 'hijack' })).rejects.toThrow(NotFoundException);
    await expect(service.deleteBasicAuth(ownerUser, 'crm-tool', otherSec.id)).rejects.toThrow(NotFoundException);
    expect(dokCalls).toHaveLength(0);

    // Update username + password
    const updated = await service.updateBasicAuth(ownerUser, 'crm-tool', created.id, { username: 'alice2', password: 'pw-secret-3' });
    expect(updated).toEqual({ id: 'sec-1', username: 'alice2', createdAt: '2026-09-02T08:01:00.000Z' });
    expect(dokCalls).toEqual([{ op: 'update', body: { securityId: 'sec-1', username: 'alice2', password: 'pw-secret-3' } }]);

    // Rename collision
    await expect(service.updateBasicAuth(ownerUser, 'crm-tool', created.id, { username: 'bob', password: 'pw-4' })).rejects.toThrow(ConflictException);

    // Delete single
    const delRes = await service.deleteBasicAuth(ownerUser, 'crm-tool', created.id);
    expect(delRes).toEqual({ ok: true, remaining: 1 });

    // Clear all
    const clearRes = await service.clearBasicAuth(ownerUser, 'crm-tool');
    expect(clearRes).toEqual({ ok: true, removed: 1 });
    expect(await service.listBasicAuth(ownerUser, 'crm-tool')).toEqual({ appSlug: 'crm-tool', enabled: false, items: [] });

    // Audit records never contain plaintext passwords
    expect(audits.map((a) => a.action)).toEqual([
      'app.basic_auth_created',
      'app.basic_auth_created',
      'app.basic_auth_created',
      'app.basic_auth_updated',
      'app.basic_auth_deleted',
      'app.basic_auth_cleared',
    ]);
    expect(JSON.stringify(audits)).not.toContain('pw-secret');
    expect(JSON.stringify(audits)).not.toContain('pw-other');
  });

  it('wires list_app_basic_auth, set_app_basic_auth, and delete_app_basic_auth through McpToolsService', async () => {
    const initial = await mcpTools.call(memberUser, 'list_app_basic_auth', { app: 'crm-tool' });
    expect(initial).toEqual({ appSlug: 'crm-tool', enabled: false, items: [] });

    const created = await mcpTools.call(ownerUser, 'set_app_basic_auth', {
      app: 'crm-tool',
      username: 'ops',
      password: 'mcp-password-1',
    });
    expect(created).toMatchObject({ id: 'sec-1', username: 'ops', created: true });

    const updated = await mcpTools.call(ownerUser, 'set_app_basic_auth', {
      app: 'crm-tool',
      username: 'ops',
      password: 'mcp-password-2',
    });
    expect(updated).toMatchObject({ id: 'sec-1', username: 'ops', created: false });

    const deleted = await mcpTools.call(ownerUser, 'delete_app_basic_auth', { app: 'crm-tool', username: 'ops' });
    expect(deleted).toEqual({ ok: true, remaining: 0, username: 'ops' });
  });

  it('reports clear version error when Dokploy returns 404 on security endpoints', async () => {
    return404ForSecurity = true;
    await expect(service.createBasicAuth(ownerUser, 'crm-tool', { username: 'alice', password: 'pw' })).rejects.toThrow(
      '部署后台版本过旧',
    );
  });
});
