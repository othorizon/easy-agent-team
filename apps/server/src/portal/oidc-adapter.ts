import type { Adapter, AdapterPayload } from 'oidc-provider';
import type { Pool } from 'pg';
import { sha256Hex } from '../common/crypto';

export function postgresAdapter(pool: Pool, model: string): Adapter {
  // Access and refresh tokens can be opaque handles. Keep only their fingerprints as lookup keys.
  const key = (id: string) => model + ':' + sha256Hex(id);
  async function lookup(condition: string, value: string) {
    const { rows } = await pool.query(
      'SELECT payload FROM portal_oidc_state WHERE model=$1 AND ' +
        condition +
        ' AND (expires_at IS NULL OR expires_at > now())',
      [model, value],
    );
    return rows[0]?.payload as AdapterPayload | undefined;
  }
  return {
    async upsert(id, payload, ttl) {
      await pool.query(
        `INSERT INTO portal_oidc_state(key,model,payload,expires_at)
        VALUES($1,$2,$3,now()+$4*interval '1 second') ON CONFLICT(key) DO UPDATE
        SET payload=excluded.payload, expires_at=excluded.expires_at`,
        [key(id), model, payload, ttl],
      );
    },
    find: (id) => lookup('key=$2', key(id)),
    findByUid: (uid) => lookup("payload->>'uid'=$2", uid),
    findByUserCode: (code) => lookup("payload->>'userCode'=$2", code),
    async consume(id) {
      const result = await pool.query(
        `UPDATE portal_oidc_state SET payload=payload || jsonb_build_object('consumed',extract(epoch FROM now())::int)
        WHERE key=$1 AND NOT payload ? 'consumed' AND expires_at>now()`,
        [key(id)],
      );
      if (!result.rowCount) throw new Error('授权已使用或已过期');
    },
    async destroy(id) {
      await pool.query('DELETE FROM portal_oidc_state WHERE key=$1', [key(id)]);
    },
    async revokeByGrantId(id) {
      await pool.query("DELETE FROM portal_oidc_state WHERE model=$1 AND payload->>'grantId'=$2", [
        model,
        id,
      ]);
    },
  };
}
