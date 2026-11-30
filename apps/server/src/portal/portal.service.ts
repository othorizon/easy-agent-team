import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import { encryptSecret, decryptSecret } from '../common/crypto';
import { portalConnection, portalEnabled } from './connection';
import { publishClient } from './casdoor';
import { requestAccess, transaction } from './access';
import type { AuthUser } from '../auth/auth.decorators';
import type { PortalInput } from '@eat/shared';

@Injectable()
export class PortalService {
  private timer?: NodeJS.Timeout;
  private running = false;
  private log = new Logger(PortalService.name);
  constructor(@Inject(PG_POOL) private pool: Pool) {}
  onModuleInit() {
    this.timer = setInterval(() => void this.sync(), 5000).unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async sync() {
    if (this.running || !portalEnabled()) return;
    this.running = true;
    try {
      await this.pool.query('DELETE FROM portal_oidc_state WHERE expires_at<=now()');
      for (let i = 0; i < 10; i++) {
        const c = await this.pool.connect();
        try {
          const found = await transaction(c, async () => {
            const {
              rows: [app],
            } = await c.query(
              'SELECT * FROM portal_app WHERE NOT synced AND retry_at<=now() ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED',
            );
            if (!app) return false;
            const { rows } = await c.query(
              `SELECT requester_id AS id FROM approval_request
              WHERE type='portal' AND resource_id=$1 AND latest AND status='approved' UNION SELECT $2::uuid`,
              [app.id, app.owner_id],
            );
            try {
              await publishClient(
                app,
                rows.map((row) => row.id),
              );
            } catch (error) {
              this.log.warn('门户应用 ' + app.id + ' 同步失败，将重试：' + (error as Error).message);
              await c.query("UPDATE portal_app SET retry_at=now()+interval '30 seconds' WHERE id=$1", [
                app.id,
              ]);
              return true;
            }
            await c.query('UPDATE portal_app SET synced=true WHERE id=$1', [app.id]);
            return true;
          });
          if (!found) break;
        } finally {
          c.release();
        }
      }
    } catch (error) {
      this.log.warn('门户同步暂不可用：' + (error as Error).message);
    } finally {
      this.running = false;
    }
  }

  async list(user: AuthUser) {
    portalConnection();
    return (
      await this.pool.query(
        `SELECT a.id,a.name,a.description,a.logo,a.login_url AS "loginUrl",a.redirect_uri AS "redirectUri",
      a.client_type AS "clientType",a.requires_approval AS "requiresApproval",a.synced,(NOT synced AND retry_at>now()) AS retrying,a.owner_id AS "ownerId",u.name AS "ownerName",
      r.status,r.rejection_reason AS "rejectionReason" FROM portal_app a JOIN "user" u ON u.id=a.owner_id
      LEFT JOIN approval_request r ON r.resource_id=a.id AND r.type='portal' AND r.requester_id=$1 AND r.latest ORDER BY a.name,a.id`,
        [user.id],
      )
    ).rows;
  }

  async save(user: AuthUser, input: PortalInput, id?: string) {
    portalConnection();
    const values = [
      input.name,
      input.description,
      input.logo,
      input.loginUrl,
      input.redirectUri,
      input.clientType,
      input.requiresApproval,
    ];
    if (id) {
      const result = await this.pool.query(
        `UPDATE portal_app SET name=$1,description=$2,logo=$3,login_url=$4,redirect_uri=$5,
        client_type=$6,requires_approval=$7,synced=false,retry_at=now() WHERE id=$8 AND owner_id=$9`,
        [...values, id, user.id],
      );
      if (!result.rowCount) throw new ForbiddenException('只有当前 owner 能修改');
    } else {
      id = randomUUID();
      await this.pool.query(
        `INSERT INTO portal_app(name,description,logo,login_url,redirect_uri,client_type,requires_approval,id,owner_id,secret)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [...values, id, user.id, encryptSecret(randomBytes(32).toString('base64url'))],
      );
    }
    void this.sync();
    return { id };
  }

  async credentials(user: AuthUser, id: string) {
    const { origin } = portalConnection();
    const {
      rows: [app],
    } = await this.pool.query('SELECT * FROM portal_app WHERE id=$1 AND owner_id=$2 AND synced', [
      id,
      user.id,
    ]);
    if (!app) throw new NotFoundException('凭证尚不可用');
    return {
      issuer: origin,
      clientId: 'eat-' + id,
      clientSecret: app.client_type === 'public' ? undefined : decryptSecret(app.secret),
    };
  }

  async apply(user: AuthUser, id: string, reason: string) {
    const c = await this.pool.connect();
    try {
      await transaction(c, () => requestAccess(c, id, user.id, reason));
    } finally {
      c.release();
    }
    return { ok: true };
  }

  async transfer(actor: AuthUser, id: string, target: string) {
    portalConnection();
    const c = await this.pool.connect();
    try {
      await transaction(c, async () => {
        const {
          rows: [app],
        } = await c.query('SELECT owner_id FROM portal_app WHERE id=$1 FOR UPDATE', [id]);
        if (!app) throw new NotFoundException('应用不存在');
        if (app.owner_id === target) return;
        if (!(await c.query('SELECT id FROM "user" WHERE id=$1', [target])).rowCount)
          throw new NotFoundException('用户不存在');
        await c.query('UPDATE portal_app SET owner_id=$2,synced=false,retry_at=now() WHERE id=$1', [
          id,
          target,
        ]);
        await c.query(
          `INSERT INTO approval_notification(request_id,event)
          SELECT id,'submitted' FROM approval_request WHERE type='portal' AND resource_id=$1 AND status='pending'
          ON CONFLICT(request_id,event) DO UPDATE SET state='pending',retry_at=now(),attempts=0,sent_to='[]'`,
          [id],
        );
        await c.query(
          `INSERT INTO audit_log(actor_id,action,target_type,target_id,meta)
          VALUES($1,'portal.transferred','portal_app',$2,$3)`,
          [actor.id, id, { from: app.owner_id, to: target }],
        );
      });
    } finally {
      c.release();
    }
    void this.sync();
    return { ok: true };
  }
}
