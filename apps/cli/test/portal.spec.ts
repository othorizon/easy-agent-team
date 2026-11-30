import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Api } from '../src/client.js';
import { registerPortalCommands } from '../src/commands/portal.js';

const id = '90389dc9-e0ae-4327-b9c8-4c996babb536';
const input = {
  name: 'Example',
  description: '',
  logo: '',
  loginUrl: 'https://app.test/login',
  redirectUri: 'https://app.test/callback',
  clientType: 'confidential',
  requiresApproval: true,
};
const request = vi.fn();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eat-portal-cli-'));
  request.mockReset();
  vi.spyOn(Api, 'fromSaved').mockReturnValue({ request } as unknown as Api);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
async function run(...args: string[]) {
  const program = new Command();
  registerPortalCommands(program);
  await program.parseAsync(['portal', ...args], { from: 'user' });
}

it('lists, registers and updates with the full validated configuration', async () => {
  const file = join(dir, 'app.json');
  writeFileSync(file, JSON.stringify(input));
  request.mockResolvedValueOnce([{ id, synced: false }]).mockResolvedValue({ id });
  await run('list');
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toEqual([{ id, synced: false }]);
  await run('register', '--file', file);
  await run('update', id, '--file', file);
  expect(request.mock.calls).toEqual([
    ['GET', '/api/portal/apps'],
    ['POST', '/api/portal/apps', input],
    ['PATCH', '/api/portal/apps/' + id, input],
  ]);
  writeFileSync(file, JSON.stringify({ ...input, clientType: 'invalid' }));
  await expect(run('register', '--file', file)).rejects.toThrow('clientType');
  expect(request).toHaveBeenCalledTimes(3);
});

it('waits for the owned app, then exclusively writes credentials to a private file', async () => {
  vi.useFakeTimers();
  const credentials = { issuer: 'https://casdoor.test', clientId: 'client', clientSecret: 'private' };
  const app = { id, ownerId: 'owner', synced: false };
  request
    .mockResolvedValueOnce({ id: 'owner' })
    .mockResolvedValueOnce([app])
    .mockResolvedValueOnce([{ ...app, synced: true }])
    .mockResolvedValue(credentials);
  const file = join(dir, 'credentials.json');
  const result = run('credentials', id, '--wait', '--out', file);
  await vi.advanceTimersByTimeAsync(2000);
  await result;
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(credentials);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(console.log).not.toHaveBeenCalled();
  await expect(run('credentials', id, '--out', file)).rejects.toThrow('EEXIST');
});

it('stops waiting when another user owns the app', async () => {
  request
    .mockResolvedValueOnce({ id: 'member' })
    .mockResolvedValueOnce([{ id, ownerId: 'owner', synced: false }]);
  await expect(run('credentials', id, '--wait', '--out', join(dir, 'unused'))).rejects.toThrow('Owner');
  expect(request).toHaveBeenCalledTimes(2);
});
