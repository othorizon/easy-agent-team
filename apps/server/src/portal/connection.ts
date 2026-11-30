import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Pool } from 'pg';
import { z } from 'zod';
import { decryptSecret, encryptSecret } from '../common/crypto';
import { loadConfig } from '../config';

export const settingsSchema = z
  .object({
    enabled: z.boolean(),
    origin: z.string().max(500),
    org: z.string().max(100),
    provider: z.string().max(100),
    cert: z.string().max(100),
    manager: z.string().max(100),
    managerSecret: z.string().max(500),
    upstreamId: z.string().max(100),
    upstreamSecret: z.string().max(500),
  })
  .strict();
type Settings = z.infer<typeof settingsSchema>;
let active: Settings | undefined;
let startupFailed = false;
function fromEnv(): Settings {
  const env = (key: string) => process.env['EAT_PORTAL_' + key] ?? '';
  return {
    enabled: env('ENABLED') === '1',
    origin: env('CASDOOR_URL').replace(/\/$/, ''),
    org: env('ORGANIZATION'),
    provider: env('PROVIDER'),
    cert: env('CERT'),
    manager: env('MANAGER_ID'),
    managerSecret: env('MANAGER_SECRET'),
    upstreamId: env('UPSTREAM_ID'),
    upstreamSecret: env('UPSTREAM_SECRET'),
  };
}
async function saved(pool: Pool): Promise<Settings> {
  const { rows } = await pool.query('SELECT configuration FROM portal_settings WHERE id=1');
  return rows.length ? settingsSchema.parse(JSON.parse(decryptSecret(rows[0].configuration))) : fromEnv();
}

function validate(settings: Settings) {
  if (!settings.enabled) return;
  if (
    !URL.canParse(settings.origin) ||
    new URL(settings.origin).protocol !== 'https:' ||
    settings.origin !== new URL(settings.origin).origin
  )
    throw new BadRequestException('请填写 Casdoor 的 HTTPS origin');
  if (!/^[a-zA-Z0-9_-]+$/.test(settings.org) || settings.org === 'built-in')
    throw new BadRequestException('请使用独立员工组织');
  if (Object.values(settings).some((value) => !value)) throw new BadRequestException('请填写完整连接信息');
}
export async function loadPortalSettings(pool: Pool) {
  const settings = await saved(pool);
  validate(settings);
  active = settings;
  startupFailed = false;
}
export function markPortalUnavailable() {
  startupFailed = true;
}
export function portalEnabled() {
  return !startupFailed && !!active?.enabled;
}
export function portalConnection() {
  if (!active || !portalEnabled()) throw new NotFoundException('门户未启用');
  return { ...active, issuer: new URL('/oidc', loadConfig().publicUrl).href };
}
export async function settingsInfo(pool: Pool) {
  const data = await saved(pool);
  const { managerSecret, upstreamSecret, ...fields } = data;
  const current = active ?? fromEnv();
  return {
    ...fields,
    hasManagerSecret: !!managerSecret,
    hasUpstreamSecret: !!upstreamSecret,
    startupFailed,
    restartRequired: (Object.keys(current) as (keyof Settings)[]).some((k) => current[k] !== data[k]),
    issuer: new URL('/oidc', loadConfig().publicUrl).href,
  };
}
export async function saveSettings(pool: Pool, input: Settings) {
  const old = await saved(pool);
  const data = { ...input, origin: input.origin.trim().replace(/\/$/, '') };
  if (
    !data.managerSecret &&
    (old.origin !== data.origin || old.manager !== data.manager) &&
    old.managerSecret
  )
    throw new BadRequestException('更换 Casdoor 或管理客户端时请重新输入管理凭证');
  data.managerSecret ||= old.managerSecret;
  data.upstreamSecret ||= old.upstreamSecret;
  validate(data);
  await pool.query(
    `INSERT INTO portal_settings VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET configuration=excluded.configuration`,
    [encryptSecret(JSON.stringify(data))],
  );
  return settingsInfo(pool);
}
