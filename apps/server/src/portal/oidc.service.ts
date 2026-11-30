import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Provider } from 'oidc-provider';
import { PG_POOL } from '../db/db.module';
import { encryptSecret, decryptSecret } from '../common/crypto';
import { portalConnection, portalEnabled, loadPortalSettings, markPortalUnavailable } from './connection';
import { postgresAdapter } from './oidc-adapter';
import type { AuthUser } from '../auth/auth.decorators';

@Injectable()
export class PortalIdentity implements OnModuleInit {
  private provider?: Provider;
  constructor(
    @Inject(PG_POOL) private pool: Pool,
    private http: HttpAdapterHost,
  ) {}

  async onModuleInit() {
    try {
      await this.initialize();
    } catch {
      markPortalUnavailable();
      new Logger(PortalIdentity.name).error('门户 OIDC 初始化失败，请检查连接配置、数据库迁移和 EAT_KEK');
    }
  }

  private async initialize() {
    await loadPortalSettings(this.pool);
    if (!portalEnabled()) return;
    const config = portalConnection();
    if (!this.http.httpAdapter) return;
    const { Provider, interactionPolicy } = await import('oidc-provider');
    let { rows } = await this.pool.query("SELECT payload FROM portal_oidc_state WHERE key='signing-keys'");
    if (!rows.length) {
      const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
      const sealed = encryptSecret(
        JSON.stringify({
          jwk: { ...jwk, alg: 'RS256', use: 'sig', kid: 'eat-1' },
          cookie: randomBytes(32).toString('hex'),
        }),
      );
      await this.pool.query(
        "INSERT INTO portal_oidc_state VALUES('signing-keys','Keys',$1,NULL) ON CONFLICT DO NOTHING",
        [JSON.stringify(sealed)],
      );
      ({ rows } = await this.pool.query("SELECT payload FROM portal_oidc_state WHERE key='signing-keys'"));
    }
    const keys = JSON.parse(decryptSecret(rows[0].payload));
    const policy = interactionPolicy.base();
    policy
      .get('login')!
      .checks.add(
        new interactionPolicy.Check(
          'eat_session',
          'Confirm EAT browser session',
          (ctx) => !ctx.oidc.result?.login,
        ),
      );
    const provider = new Provider(config.issuer, {
      adapter: (model) => postgresAdapter(this.pool, model),
      clients: [
        {
          client_id: config.upstreamId,
          client_secret: config.upstreamSecret,
          redirect_uris: [config.origin + '/callback'],
          response_types: ['code'],
          grant_types: ['authorization_code'],
        },
      ],
      jwks: { keys: [keys.jwk] },
      cookies: { keys: [keys.cookie] },
      features: { devInteractions: { enabled: false } },
      ttl: {
        AuthorizationCode: 60,
        Interaction: 600,
        AccessToken: 300,
        IdToken: 300,
        Grant: 600,
        Session: 600,
      },
      pkce: { required: () => true },
      claims: { profile: ['name', 'preferred_username'], email: ['email', 'email_verified'] },
      interactions: { policy, url: (_ctx, interaction) => '/portal/authorize/' + interaction.uid },
      findAccount: async (_ctx, id) => {
        const {
          rows: [user],
        } = await this.pool.query('SELECT id,name,email FROM "user" WHERE id=$1 AND status=\'active\'', [id]);
        if (!user) return undefined;
        return {
          accountId: id,
          claims: async () => ({
            sub: id,
            preferred_username: id,
            name: user.name,
            email: user.email,
            email_verified: false,
          }),
        };
      },
    });
    // Republish existing registrations when the destination, identity provider or signing certificate changes.
    await this.pool.query(
      `WITH changed AS (
        INSERT INTO portal_oidc_state(key,model,payload) VALUES('client-configuration','Config',$1)
        ON CONFLICT(key) DO UPDATE SET payload=excluded.payload
        WHERE portal_oidc_state.payload IS DISTINCT FROM excluded.payload RETURNING 1
      ) UPDATE portal_app SET synced=false,retry_at=now() WHERE EXISTS(SELECT 1 FROM changed)`,
      [{ origin: config.origin, org: config.org, provider: config.provider, cert: config.cert }],
    );
    const callback = provider.callback();
    const origin = new URL(config.issuer);
    provider.proxy = true;
    const server: FastifyInstance = this.http.httpAdapter.getInstance();
    server.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/oidc/')) return;
      reply.hijack();
      const raw = req.raw;
      raw.headers.host = origin.host;
      raw.headers['x-forwarded-host'] = origin.host;
      raw.headers['x-forwarded-proto'] = origin.protocol.slice(0, -1);
      Object.assign(raw, { baseUrl: '/oidc' });
      raw.url = req.url.slice('/oidc'.length);
      await callback(raw, reply.raw);
    });
    this.provider = provider;
  }

  async complete(uid: string, user: AuthUser, req: FastifyRequest, reply: FastifyReply) {
    if (!this.provider) throw new NotFoundException();
    if (user.tokenKind !== 'web') throw new ForbiddenException('请使用网页登录');
    const interaction = await this.provider.interactionDetails(req.raw, reply.raw);
    if (uid !== interaction.uid || interaction.params.client_id !== portalConnection().upstreamId)
      throw new ForbiddenException();
    const grant = new this.provider.Grant({ accountId: user.id, clientId: portalConnection().upstreamId });
    grant.addOIDCScope(String(interaction.params.scope));
    const next = await this.provider.interactionResult(
      req.raw,
      reply.raw,
      {
        login: { accountId: user.id, remember: false },
        consent: { grantId: await grant.save() },
      },
      { mergeWithLastSubmission: false },
    );
    return { next };
  }
}
