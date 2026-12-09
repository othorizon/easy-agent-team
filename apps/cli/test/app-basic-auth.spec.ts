import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { buildEatTools } from '@eat/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/client.js';
import { registerAppBasicAuthCommands } from '../src/commands/app.js';

const request = vi.fn();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eat-app-basic-auth-'));
  request.mockReset();
  process.exitCode = undefined;
  vi.spyOn(Api, 'fromSaved').mockReturnValue({ request } as unknown as Api);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const program = new Command();
  const appCmd = program.command('app');
  registerAppBasicAuthCommands(appCmd);
  await program.parseAsync(['app', 'basic-auth', ...args], { from: 'user' });
}

describe('eat app basic-auth', () => {
  it('lists empty and configured credentials without printing passwords', async () => {
    request.mockResolvedValueOnce({ appSlug: 'demo', enabled: false, items: [] });
    await run('list', 'demo');
    expect(request).toHaveBeenCalledWith('GET', '/api/apps/demo/basic-auth');
    expect(vi.mocked(console.log).mock.calls[0][0]).toContain('未开启 Basic Auth');

    vi.mocked(console.log).mockClear();
    request.mockResolvedValueOnce({
      appSlug: 'demo',
      enabled: true,
      items: [{ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:00:00.000Z' }],
    });
    await run('ls', 'demo');
    const output = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('已开启，1 组凭证');
    expect(output).toContain('alice');
    expect(output).toContain('sec-1');
  });

  it('set creates a new credential via POST and updates an existing one via PATCH with --password-file', async () => {
    request
      .mockResolvedValueOnce({ appSlug: 'demo', enabled: false, items: [] })
      .mockResolvedValueOnce({ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:00:00.000Z' });
    await run('set', 'demo', 'alice', '--password', 'pw-1');
    expect(request.mock.calls).toEqual([
      ['GET', '/api/apps/demo/basic-auth'],
      ['POST', '/api/apps/demo/basic-auth', { username: 'alice', password: 'pw-1' }],
    ]);
    expect(vi.mocked(console.log).mock.calls[0][0]).toContain('添加 Basic Auth 凭证: alice');

    request.mockReset();
    vi.mocked(console.log).mockClear();
    const pwdFile = join(dir, 'pwd.txt');
    writeFileSync(pwdFile, 'pw-2-from-file\n');
    request
      .mockResolvedValueOnce({
        appSlug: 'demo',
        enabled: true,
        items: [{ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:00:00.000Z' }],
      })
      .mockResolvedValueOnce({ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:00:00.000Z' });
    await run('set', 'demo', 'alice', '--password-file', pwdFile);
    expect(request.mock.calls).toEqual([
      ['GET', '/api/apps/demo/basic-auth'],
      ['PATCH', '/api/apps/demo/basic-auth/sec-1', { username: 'alice', password: 'pw-2-from-file' }],
    ]);
    expect(vi.mocked(console.log).mock.calls[0][0]).toContain('更新应用 demo 的 Basic Auth 凭证: alice');
  });

  it('set validates username and password flags before calling API', async () => {
    await expect(run('set', 'demo', 'alice')).rejects.toThrow('--password');
    await expect(run('set', 'demo', 'alice', '--password', 'a', '--password-file', 'b')).rejects.toThrow('二选一');
    await expect(run('set', 'demo', 'bad:name', '--password', 'a')).rejects.toThrow('冒号');
    expect(request).not.toHaveBeenCalled();
  });

  it('remove deletes matching credential and reports when basic auth becomes disabled', async () => {
    request
      .mockResolvedValueOnce({
        appSlug: 'demo',
        enabled: true,
        items: [{ id: 'sec-1', username: 'alice', createdAt: '2026-09-02T08:00:00.000Z' }],
      })
      .mockResolvedValueOnce({ ok: true, remaining: 0 });
    await run('rm', 'demo', 'alice');
    expect(request.mock.calls).toEqual([
      ['GET', '/api/apps/demo/basic-auth'],
      ['DELETE', '/api/apps/demo/basic-auth/sec-1'],
    ]);
    expect(vi.mocked(console.log).mock.calls[0][0]).toContain('Basic Auth 已关闭');

    request.mockReset();
    request.mockResolvedValueOnce({ appSlug: 'demo', enabled: false, items: [] });
    await expect(run('remove', 'demo', 'ghost')).rejects.toThrow('没有 Basic Auth 凭证 ghost');
  });

  it('clear requires --yes when credentials exist and calls bulk DELETE with --yes', async () => {
    request.mockResolvedValueOnce({
      appSlug: 'demo',
      enabled: true,
      items: [{ id: 'sec-1', username: 'alice', createdAt: '' }],
    });
    await run('clear', 'demo');
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls[0][0]).toContain('--yes');
    expect(request).toHaveBeenCalledTimes(1);

    request.mockReset();
    process.exitCode = undefined;
    request
      .mockResolvedValueOnce({
        appSlug: 'demo',
        enabled: true,
        items: [{ id: 'sec-1', username: 'alice', createdAt: '' }],
      })
      .mockResolvedValueOnce({ ok: true, removed: 1 });
    await run('clear', 'demo', '--yes');
    expect(request.mock.calls).toEqual([
      ['GET', '/api/apps/demo/basic-auth'],
      ['DELETE', '/api/apps/demo/basic-auth'],
    ]);
    expect(vi.mocked(console.log).mock.calls.at(-1)?.[0]).toContain('Basic Auth 已关闭');
  });

  it('exposes Basic Auth MCP tools in both local and remote modes', () => {
    for (const mode of ['local', 'remote'] as const) {
      const names = buildEatTools(mode).map((t) => t.name);
      expect(names).toContain('list_app_basic_auth');
      expect(names).toContain('set_app_basic_auth');
      expect(names).toContain('delete_app_basic_auth');
    }
  });
});
