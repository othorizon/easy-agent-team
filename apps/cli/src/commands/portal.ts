import { readFileSync, writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { z } from 'zod';
import { portalInputSchema, type PortalApp, type PortalCredentials, type UserPublic } from '@eat/shared';
import { Api } from '../client.js';

const appsPath = '/api/portal/apps';

function appPath(id: string) {
  if (!z.uuid().safeParse(id).success) throw new Error('请输入 eat portal list 返回的应用 UUID');
  return appsPath + '/' + id;
}

async function save(file: string, id?: string) {
  const path = id === undefined ? appsPath : appPath(id);
  let input: unknown;
  const text = readFileSync(file === '-' ? 0 : file, 'utf8');
  try {
    input = JSON.parse(text);
  } catch {
    throw new Error('门户应用配置必须是有效的 JSON');
  }
  const parsed = portalInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('\n'));
  }
  const result = await Api.fromSaved().request<{ id: string }>(
    id === undefined ? 'POST' : 'PATCH',
    path,
    parsed.data,
  );
  console.log(JSON.stringify(result));
}

async function waitForSync(api: Api, id: string) {
  const me = await api.request<UserPublic>('GET', '/api/auth/whoami');
  const deadline = Date.now() + 60_000;
  while (true) {
    const apps = await api.request<PortalApp[]>('GET', appsPath);
    const app = apps.find((item) => item.id === id);
    if (!app) throw new Error('找不到门户应用，请用 eat portal list 核对 ID');
    if (app.ownerId !== me.id) throw new Error('只有当前 Owner 可以领取接入参数');
    if (app.synced) return;
    if (Date.now() >= deadline) {
      throw new Error('应用尚未同步完成，请稍后用同一 ID 重试 credentials');
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export function registerPortalCommands(program: Command) {
  const portal = program.command('portal').description('门户 OIDC 应用注册、配置和接入参数');
  portal
    .command('list')
    .description('以 JSON 列出门户应用、Owner 和同步状态')
    .action(async () => {
      const apps = await Api.fromSaved().request<PortalApp[]>('GET', appsPath);
      console.log(JSON.stringify(apps, null, 2));
    });
  portal
    .command('register')
    .description('注册门户应用并返回应用 ID（JSON）')
    .requiredOption('--file <file>', '完整配置 JSON 文件，- 表示标准输入；示例见团队 Skill eat-portal-login')
    .action((opts) => save(opts.file));
  portal
    .command('update <id>')
    .description('Owner 用完整配置更新门户应用并返回同一 ID')
    .requiredOption('--file <file>', '完整配置 JSON 文件，- 表示标准输入；示例见团队 Skill eat-portal-login')
    .action((id, opts) => save(opts.file, id));
  portal
    .command('credentials <id>')
    .description('Owner 领取 OIDC 接入参数（JSON）')
    .requiredOption('--out <file>', '写入新建的私密文件，- 表示显式输出到 stdout')
    .option('--wait', '等待 Casdoor 同步，最多 60 秒')
    .action(async (id: string, opts: { out: string; wait?: boolean }) => {
      const path = appPath(id);
      const api = Api.fromSaved();
      if (opts.wait) await waitForSync(api, id);
      const credentials = await api.request<PortalCredentials>('GET', path + '/credentials');
      const json = JSON.stringify(credentials, null, 2) + '\n';
      if (opts.out === '-') process.stdout.write(json);
      else writeFileSync(opts.out, json, { flag: 'wx', mode: 0o600 });
    });
}
