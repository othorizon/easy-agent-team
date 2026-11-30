import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { randomBytes, randomUUID, createHash, createPublicKey, verify } from 'node:crypto';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { publishClient } from '../src/portal/casdoor';

vi.mock('../src/portal/casdoor', () => ({ publishClient: vi.fn().mockResolvedValue(undefined) }));
const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://dev@127.0.0.1:5433/eat_test';
const pool = new Pool({ connectionString: databaseUrl });
let app: NestFastifyApplication;
const ids = { admin: randomUUID(), owner: randomUUID(), member: randomUUID() };
const tokens: Record<string, string> = {};
const upstreamSecret = randomBytes(32).toString('hex');
const origin = 'https://eat.example.test',
  redirect = 'https://casdoor.example.test/callback';

beforeAll(async () => {
  if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('门户测试需要独立的 _test 数据库');
  vi.stubEnv('DATABASE_URL', databaseUrl);
  for (const [key, value] of Object.entries({
    EAT_PUBLIC_URL: origin,
    EAT_PORTAL_ENABLED: '1',
    EAT_PORTAL_CASDOOR_URL: new URL(redirect).origin,
    EAT_PORTAL_ORGANIZATION: 'employees',
    EAT_PORTAL_PROVIDER: 'eat',
    EAT_PORTAL_CERT: 'cert',
    EAT_PORTAL_MANAGER_ID: 'manager',
    EAT_PORTAL_MANAGER_SECRET: 'manager-secret',
    EAT_PORTAL_UPSTREAM_ID: 'casdoor',
    EAT_PORTAL_UPSTREAM_SECRET: upstreamSecret,
  }))
    vi.stubEnv(key, value);
  await migrate(drizzle(pool), { migrationsFolder: resolve('drizzle') });
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = mod.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  for (const [who, id] of Object.entries(ids)) {
    await pool.query('INSERT INTO "user"(id,email,name,password_hash,role) VALUES($1,$2,$3,$4,$5)', [
      id,
      id + '@portal.test',
      who,
      'unused',
      who === 'admin' ? 'admin' : 'member',
    ]);
    tokens[who] = (await app.get(AuthService).issueToken(id, 'test', 'web')).token;
  }
});
afterAll(async () => {
  if (app) await app.close();
  await pool.end();
  vi.unstubAllEnvs();
});
function api(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
  url: string,
  user = 'admin',
  payload?: object,
) {
  return app.inject({ method, url, headers: { authorization: 'Bearer ' + tokens[user] }, payload });
}
it('creates a normal editable, subscribable team Skill only on explicit admin action', async () => {
  const url = '/api/admin/portal/login-skill',
    path = '/api/skills/eat-portal-login';
  expect((await api('POST', url, 'member')).statusCode).toBe(403);
  const pair = await Promise.all([api('POST', url), api('POST', url)]);
  expect(pair.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  const skill = (await api('GET', path)).json();
  expect(skill).toMatchObject({
    ownerId: ids.admin,
    source: 'manual',
    visibility: 'team',
    bundled: false,
    currentVersion: 1,
  });
  expect((await api('POST', path + '/subscribe', 'member')).statusCode).toBe(201);
  const edited = skill.content + '\n团队接入说明';
  expect((await api('PUT', path + '/content', 'admin', { baseVersion: 1, content: edited })).statusCode).toBe(
    200,
  );
  expect((await api('POST', url)).statusCode).toBe(409);
  expect((await api('GET', path, 'member')).json()).toMatchObject({
    subscribed: true,
    currentVersion: 2,
    content: edited,
  });
  expect((await api('DELETE', path)).statusCode).toBe(200);
  expect((await api('POST', url)).statusCode).toBe(201);
  await api('DELETE', path);
});
it('restricts OIDC settings to admins and preserves encrypted secrets when editing', async () => {
  const path = '/api/admin/portal/settings';
  expect((await api('GET', path, 'member')).statusCode).toBe(403);
  const read = (await api('GET', path)).json();
  const { issuer, restartRequired, startupFailed, hasManagerSecret, hasUpstreamSecret, ...settings } = read;
  expect(issuer).toBe(origin + '/oidc');
  expect([restartRequired, startupFailed, hasManagerSecret, hasUpstreamSecret]).toEqual([
    false,
    false,
    true,
    true,
  ]);
  expect(settings).not.toHaveProperty('upstreamSecret');
  expect(settings).not.toHaveProperty('managerSecret');
  const changed = { ...settings, cert: 'new-cert', managerSecret: '', upstreamSecret: '' };
  expect((await api('PUT', path, 'member', changed)).statusCode).toBe(403);
  expect((await pool.query('SELECT id FROM portal_settings WHERE id=1')).rowCount).toBe(0);
  try {
    expect((await api('PUT', path, 'admin', changed)).json()).toMatchObject({
      restartRequired: true,
      hasUpstreamSecret: true,
      hasManagerSecret: true,
      cert: 'new-cert',
    });
    const { rows } = await pool.query('SELECT configuration FROM portal_settings WHERE id=1');
    expect(rows[0].configuration).toMatch(/^v1\./);
    expect(rows[0].configuration).not.toContain(upstreamSecret);
  } finally {
    await pool.query('DELETE FROM portal_settings WHERE id=1');
  }
});
it('transfers pending decisions to the current owner and publishes approved EAT identities before first login', async () => {
  const appPath = '/api/portal/apps';
  const input = {
    name: '门户测试',
    description: '',
    logo: '',
    loginUrl: 'https://app.test/login',
    redirectUri: 'https://app.test/callback',
    requiresApproval: true,
    clientType: 'confidential',
  };
  const add = await api('POST', appPath, 'owner', input);
  expect(add.statusCode).toBe(201);
  const id = add.json().id,
    path = appPath + '/' + id;
  const post = () => api('POST', path + '/apply', 'member', { reason: 'test' });
  await Promise.all([post(), post()]);
  const inbox = async (name: string) =>
    (await api('GET', '/api/requests?scope=inbox&type=portal&resourceId=' + id, name)).json().items;
  expect(await inbox('admin')).toHaveLength(0);
  const [r] = await inbox('owner');
  expect(r).toBeDefined();
  expect((await api('POST', path + '/transfer', 'member', { ownerId: ids.member })).statusCode).toBe(403);
  expect((await api('POST', path + '/transfer', 'admin', { ownerId: ids.admin })).statusCode).toBe(201);
  expect(await inbox('owner')).toHaveLength(0);
  const decision = '/api/requests/' + r.id + '/decision';
  expect([403, 404]).toContain((await api('POST', decision, 'owner', { decision: 'approved' })).statusCode);
  expect((await api('POST', decision, 'admin', { decision: 'approved' })).statusCode).toBe(201);
  await vi.waitFor(
    async () =>
      expect((await api('GET', appPath, 'member')).json().find((a: any) => a.id === id)).toMatchObject({
        synced: true,
        status: 'approved',
      }),
    { timeout: 10000 },
  );
  expect(publishClient).toHaveBeenCalledWith(
    expect.objectContaining({ id }),
    expect.arrayContaining([ids.member, ids.admin]),
  );
});
it('exchanges a browser interaction for a signed OIDC ID token; a code is consumed once', async () => {
  const discovery = (await app.inject('/oidc/.well-known/openid-configuration')).json();
  expect(discovery.issuer).toBe(origin + '/oidc');
  const urlPath = (value: string) => {
    const u = new URL(value, origin);
    return u.pathname + u.search;
  };
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: 'casdoor',
    scope: 'openid profile email',
    response_type: 'code',
    redirect_uri: redirect,
    state: 'test-state',
    nonce: 'test-nonce',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const auth = await app.inject(urlPath(discovery.authorization_endpoint) + '?' + params);
  expect(auth.statusCode).toBe(303);
  const cookie = auth.cookies.map((c) => c.name + '=' + c.value).join('; ');
  const route = urlPath(auth.headers.location!);
  const cli = (await app.get(AuthService).issueToken(ids.member, 'cli', 'cli')).token;
  expect(
    (await app.inject({ method: 'POST', url: route, headers: { cookie, authorization: 'Bearer ' + cli } }))
      .statusCode,
  ).toBe(403);
  const complete = await app.inject({
    method: 'POST',
    url: route,
    headers: { cookie, authorization: 'Bearer ' + tokens.member },
  });
  expect(complete.statusCode).toBe(201);
  const returned = await app.inject({ url: urlPath(complete.json().next), headers: { cookie } });
  const result = new URL(returned.headers.location!, origin);
  expect(result.origin + result.pathname).toBe(redirect);
  expect(result.searchParams.get('state')).toBe('test-state');
  const exchange = () =>
    app.inject({
      method: 'POST',
      url: urlPath(discovery.token_endpoint),
      headers: {
        authorization: 'Basic ' + Buffer.from('casdoor:' + upstreamSecret).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code: result.searchParams.get('code')!,
        redirect_uri: redirect,
        code_verifier: verifier,
      }).toString(),
    });
  const exchanged = await exchange();
  expect(exchanged.statusCode).toBe(200);
  const { id_token, access_token } = exchanged.json();
  const [head, body, sig] = id_token.split('.');
  const { keys } = (await app.inject(urlPath(discovery.jwks_uri))).json();
  expect(
    verify(
      'sha256',
      Buffer.from(head + '.' + body),
      createPublicKey({ key: keys[0], format: 'jwk' }),
      Buffer.from(sig, 'base64url'),
    ),
  ).toBe(true);
  expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toMatchObject({
    iss: discovery.issuer,
    sub: ids.member,
    nonce: 'test-nonce',
    aud: 'casdoor',
  });
  const me = await app.inject({
    url: urlPath(discovery.userinfo_endpoint),
    headers: { authorization: 'Bearer ' + access_token },
  });
  expect(me.json()).toMatchObject({ sub: ids.member, preferred_username: ids.member, email_verified: false });
  expect((await exchange()).statusCode).toBe(400);
});
