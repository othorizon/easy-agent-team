import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Command } from 'commander';
import {
  MCP_HUB_BATCH_MAX,
  type BatchCallMcpToolsResult,
  type McpHubServer,
  type McpToolCallResult,
  type McpToolSchemaDetail,
  type McpToolSummary,
  type SubscribeMcpConfigResult,
} from '@eat/shared';
import { Api } from '../client.js';
import { startMcpServer } from '../mcp.js';
import { oneLine } from './skill.js';
import { formatMcpStatus, formatToolHints, runCapabilitySearch } from './search.js';

/** 默认输出超过此阈值自动落盘到临时文件，防止塞爆 Agent 上下文 */
export const LARGE_OUTPUT_THRESHOLD_BYTES = 20 * 1024;
const PREVIEW_MAX_BYTES = 2048;

export function parseToolRef(ref: string): { server: string; tool: string } {
  const idx = ref.indexOf('/');
  if (idx <= 0 || idx === ref.length - 1) {
    throw new Error(`工具名格式应为 <server>/<tool>，收到: ${ref}`);
  }
  return { server: ref.slice(0, idx), tool: ref.slice(idx + 1) };
}

function readStdin(): string {
  return fs.readFileSync(0, 'utf8');
}

export function coerceArgValue(raw: string, propSchema?: Record<string, unknown>): unknown {
  const type = typeof propSchema?.type === 'string' ? propSchema.type : undefined;
  if (type === 'string') return raw;
  if (type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`布尔参数值无效: ${raw}（需为 true 或 false）`);
  }
  if (type === 'integer' || type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`数值参数无效: ${raw}`);
    if (type === 'integer' && !Number.isInteger(n)) throw new Error(`整数参数无效: ${raw}`);
    return n;
  }
  if (type === 'object' || type === 'array') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`参数需要合法 JSON（${type}）: ${raw}`);
    }
  }
  // 无 Schema 提示时做保守推断：仅识别 true/false/null/合法 JSON 对象或数组/纯数字
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) || raw.includes('.')) return n;
  }
  return raw;
}

export function parseArgPairs(
  pairs: string[],
  inputSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const props =
    inputSchema && typeof inputSchema.properties === 'object' && inputSchema.properties !== null
      ? (inputSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const out: Record<string, unknown> = {};
  for (const item of pairs) {
    const eqIdx = item.indexOf('=');
    if (eqIdx <= 0) throw new Error(`--arg 格式应为 key=value，收到: ${item}`);
    const key = item.slice(0, eqIdx).trim();
    const rawVal = item.slice(eqIdx + 1);
    out[key] = coerceArgValue(rawVal, props[key]);
  }
  return out;
}

export function parseJsonObjectArg(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象（{...}）`);
  }
  return parsed as Record<string, unknown>;
}

export function formatCallOutput(result: McpToolCallResult, asJson: boolean): string {
  if (asJson) return JSON.stringify(result, null, 2);
  if (result.structuredContent) return JSON.stringify(result.structuredContent, null, 2);
  const parts: string[] = [];
  for (const item of result.content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else {
      parts.push(JSON.stringify(item, null, 2));
    }
  }
  return parts.join('\n') || '(空响应)';
}

function writeTempOutput(content: string, ext: 'json' | 'txt'): string {
  const dir = path.join(os.homedir(), '.eat', 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 顺手清理超过 24 小时的历史临时输出文件，避免长期堆积
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith('mcp-out-')) continue;
      const p = path.join(dir, entry);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch {
    // 清理失败不影响主流程
  }
  const file = path.join(dir, `mcp-out-${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function emitOutput(content: string, opts: { out?: string; raw?: boolean; json?: boolean }): void {
  if (opts.out) {
    const target = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
    console.log(`结果已写入 ${target}（${Buffer.byteLength(content, 'utf8')} 字节）`);
    return;
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (!opts.raw && bytes > LARGE_OUTPUT_THRESHOLD_BYTES) {
    const file = writeTempOutput(content, opts.json ? 'json' : 'txt');
    const preview = Buffer.from(content, 'utf8').subarray(0, PREVIEW_MAX_BYTES).toString('utf8');
    console.log(preview);
    console.log(
      `\n...（输出共 ${bytes} 字节，已超过 ${Math.round(LARGE_OUTPUT_THRESHOLD_BYTES / 1024)}KB，完整内容已保存至 ${file}；用 --raw 原样输出或 --out <文件> 指定保存位置）`,
    );
    return;
  }
  console.log(content);
}

function buildExampleArgs(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props =
    typeof inputSchema.properties === 'object' && inputSchema.properties !== null
      ? (inputSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : [];
  const sample: Record<string, unknown> = {};
  const keys = required.length > 0 ? required : Object.keys(props).slice(0, 2);
  for (const k of keys) {
    const p = props[k] ?? {};
    if (Array.isArray(p.enum) && p.enum.length > 0) sample[k] = p.enum[0];
    else if (p.default !== undefined) sample[k] = p.default;
    else if (p.type === 'integer' || p.type === 'number') sample[k] = 10;
    else if (p.type === 'boolean') sample[k] = true;
    else if (p.type === 'array') sample[k] = [];
    else if (p.type === 'object') sample[k] = {};
    else sample[k] = `<${k}>`;
  }
  return sample;
}

export async function mcpServers(opts: { scope?: string; json?: boolean } = {}): Promise<void> {
  const servers = await Api.fromSaved().request<McpHubServer[]>('GET', '/api/mcp-hub/servers');
  const scope = opts.scope ?? 'all';
  if (!['all', 'subscribed', 'unsubscribed'].includes(scope)) {
    throw new Error('--scope 需为 all | subscribed | unsubscribed');
  }
  const filtered = servers.filter((s) => {
    if (scope === 'subscribed') return s.subscribed;
    if (scope === 'unsubscribed') return !s.subscribed;
    return true;
  });
  if (opts.json) {
    console.log(JSON.stringify(filtered, null, 2));
    return;
  }
  if (filtered.length === 0) {
    console.log('暂无可见的 MCP 服务');
    return;
  }
  for (const s of filtered) {
    const mode = s.callable ? (s.gatewayEnabled ? 'http·网关' : 'http·直连') : 'stdio·仅配置分发';
    const status = formatMcpStatus(s.subscribed, s.subscriptionStatus);
    const toolInfo = s.callable
      ? `${s.enabledToolCount}/${s.toolCount} 工具${s.toolsSyncStatus === 'error' ? '（同步失败）' : ''}`
      : '暂不支持 CLI 调用';
    console.log(`${s.slug}  ${s.name}  [${mode}]  ${status}  (${toolInfo})`);
    if (s.description) console.log(`  ${oneLine(s.description, 120)}`);
    if (!s.subscribed && s.subscriptionStatus !== 'pending') {
      console.log(`  申请订阅：eat mcp subscribe ${s.slug} --reason "<用途>"`);
    }
  }
}

export async function mcpList(slug: string, opts: { refresh?: boolean; json?: boolean } = {}): Promise<void> {
  const q = opts.refresh ? '?refresh=1' : '';
  const data = await Api.fromSaved().request<{ server: McpHubServer; tools: McpToolSummary[] }>(
    'GET',
    `/api/mcp-hub/servers/${encodeURIComponent(slug)}/tools${q}`,
  );
  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const s = data.server;
  console.log(`${s.slug}（${s.name}） · ${formatMcpStatus(s.subscribed, s.subscriptionStatus)} · 共 ${data.tools.length} 个可用工具`);
  if (!s.callable) {
    console.log('说明：该 MCP 为 stdio 类型，仅支持通过 eat sync 分发到本地配置，暂不支持 CLI 统一调用。');
    return;
  }
  if (s.toolsSyncStatus === 'error' && s.toolsSyncError) {
    console.log(`最近同步异常：${s.toolsSyncError}`);
  }
  if (data.tools.length === 0) {
    console.log('暂无已同步的可用工具。可尝试加 --refresh 手动刷新，或在控制台检查服务状态。');
    return;
  }
  for (const t of data.tools) {
    const hints = formatToolHints(t.annotations);
    console.log(`  ${t.server}/${t.name}${hints ? ` ${hints}` : ''} — ${oneLine(t.description || '（无描述）', 120)}`);
  }
  console.log(`\n查看参数：eat mcp schema ${s.slug}/<工具名>`);
}

export async function mcpSchema(ref: string, opts: { json?: boolean } = {}): Promise<void> {
  const { server, tool } = parseToolRef(ref);
  const detail = await Api.fromSaved().request<McpToolSchemaDetail>(
    'GET',
    `/api/mcp-hub/servers/${encodeURIComponent(server)}/tools/${encodeURIComponent(tool)}`,
  );
  if (opts.json) {
    console.log(JSON.stringify(detail, null, 2));
    return;
  }
  const hints = formatToolHints(detail.annotations);
  console.log(`${detail.server}/${detail.name}（${detail.serverName}） ${formatMcpStatus(detail.subscribed, detail.subscriptionStatus)} ${hints}`.trim());
  if (detail.description) console.log(`说明：${detail.description}`);

  const props =
    typeof detail.inputSchema.properties === 'object' && detail.inputSchema.properties !== null
      ? (detail.inputSchema.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = new Set(Array.isArray(detail.inputSchema.required) ? (detail.inputSchema.required as string[]) : []);
  const entries = Object.entries(props);
  console.log('\n参数：');
  if (entries.length === 0) {
    console.log('  （无参数）');
  } else {
    for (const [k, p] of entries) {
      const req = required.has(k) ? '必填' : '可选';
      const t = typeof p.type === 'string' ? p.type : 'any';
      const extra: string[] = [];
      if (Array.isArray(p.enum)) extra.push(`可选值: ${p.enum.join('|')}`);
      if (p.default !== undefined) extra.push(`默认: ${JSON.stringify(p.default)}`);
      const desc = typeof p.description === 'string' ? ` — ${p.description}` : '';
      console.log(`  ${k} (${t}, ${req}${extra.length ? `, ${extra.join('; ')}` : ''})${desc}`);
    }
  }
  const sample = buildExampleArgs(detail.inputSchema);
  console.log(`\n调用示例：\n  eat mcp call ${detail.server}/${detail.name} '${JSON.stringify(sample)}'`);
  if (!detail.subscribed) {
    console.log(`\n当前尚未订阅，调用前请先申请：eat mcp subscribe ${detail.server} --reason "<用途>"`);
  }
}

export async function mcpCall(
  ref: string,
  jsonArgs: string | undefined,
  opts: {
    arg?: string[];
    input?: string;
    out?: string;
    raw?: boolean;
    json?: boolean;
    timeout?: string;
  } = {},
): Promise<void> {
  const { server, tool } = parseToolRef(ref);
  const api = Api.fromSaved();

  let args: Record<string, unknown> = {};
  if (opts.input) {
    const raw = opts.input === '-' ? readStdin() : fs.readFileSync(path.resolve(opts.input), 'utf8');
    args = { ...args, ...parseJsonObjectArg(raw, '--input') };
  }
  if (jsonArgs) {
    args = { ...args, ...parseJsonObjectArg(jsonArgs, '参数 JSON') };
  }
  if (opts.arg && opts.arg.length > 0) {
    // 尝试按 Schema 类型转换 --arg k=v；取不到 Schema 时自动回退通用推断
    let schema: Record<string, unknown> | undefined;
    try {
      const detail = await api.request<McpToolSchemaDetail>(
        'GET',
        `/api/mcp-hub/servers/${encodeURIComponent(server)}/tools/${encodeURIComponent(tool)}`,
      );
      schema = detail.inputSchema;
    } catch {
      schema = undefined;
    }
    args = { ...args, ...parseArgPairs(opts.arg, schema) };
  }

  let timeoutMs: number | undefined;
  if (opts.timeout !== undefined) {
    const sec = Number(opts.timeout);
    if (!Number.isFinite(sec) || sec < 1 || sec > 300) throw new Error('--timeout 需为 1..300 的秒数');
    timeoutMs = Math.round(sec * 1000);
  }

  const res = await api.request<McpToolCallResult>('POST', '/api/mcp-hub/call', {
    server,
    tool,
    arguments: args,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });

  emitOutput(formatCallOutput(res, !!opts.json), opts);
  if (res.isError) process.exitCode = 1;
}

export async function mcpBatch(opts: { input: string; json?: boolean }): Promise<void> {
  const raw = opts.input === '-' ? readStdin() : fs.readFileSync(path.resolve(opts.input), 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`--input 不是合法 JSON: ${(err as Error).message}`);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { calls?: unknown }).calls)
      ? (parsed as { calls: unknown[] }).calls
      : null;
  if (!list || list.length === 0) throw new Error('批量调用需要非空数组（或 { "calls": [...] }）');
  if (list.length > MCP_HUB_BATCH_MAX) throw new Error(`单批最多 ${MCP_HUB_BATCH_MAX} 条调用`);

  const calls = list.map((item, idx) => {
    if (!item || typeof item !== 'object') throw new Error(`第 ${idx + 1} 项必须是对象`);
    const rec = item as Record<string, unknown>;
    let server = typeof rec.server === 'string' ? rec.server : '';
    let tool = typeof rec.tool === 'string' ? rec.tool : '';
    if (!server && tool.includes('/')) {
      const split = parseToolRef(tool);
      server = split.server;
      tool = split.tool;
    }
    if (!server || !tool) throw new Error(`第 ${idx + 1} 项缺少 server/tool`);
    const args = (rec.arguments ?? rec.args ?? {}) as Record<string, unknown>;
    return {
      server,
      tool,
      arguments: args,
      ...(typeof rec.timeoutMs === 'number' ? { timeoutMs: rec.timeoutMs } : {}),
    };
  });

  const res = await Api.fromSaved().request<BatchCallMcpToolsResult>('POST', '/api/mcp-hub/batch', { calls });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const item of res.results) {
      console.log(`#${item.index + 1} ${item.server}/${item.tool}  ${item.ok ? '✓ 成功' : '✕ 失败'}`);
      if (item.result) {
        console.log(formatCallOutput(item.result, false));
      } else if (item.error) {
        console.log(`  错误(${item.error.code}): ${item.error.message}`);
      }
    }
  }
  if (res.results.some((r) => !r.ok)) process.exitCode = 1;
}

export async function mcpSubscribe(slug: string, opts: { reason?: string } = {}): Promise<void> {
  const res = await Api.fromSaved().request<SubscribeMcpConfigResult>(
    'POST',
    `/api/mcp-configs/${encodeURIComponent(slug)}/subscribe`,
    { reason: opts.reason ?? '' },
  );
  if (res.status === 'approved') {
    console.log(`已订阅 MCP ${slug}，现在可直接调用（eat mcp list ${slug}）或运行 eat sync 同步到本地配置`);
    return;
  }
  const idPart = res.requestId ? `（${res.requestId}）` : '';
  if (res.selfConfirm) {
    console.log(`已提交本人确认单${idPart}：你开启了 CLI/MCP 本人确认开关，请在网页或飞书卡片确认后使用。`);
  } else {
    console.log(`订阅申请已提交${idPart}，等待配置 Owner 或管理员审批。`);
  }
  if (res.requestId) {
    console.log(`查看进度：eat requests show ${res.requestId}`);
  } else {
    console.log('查看进度：eat requests list --type mcp');
  }
}

export async function mcpUnsubscribe(slug: string): Promise<void> {
  await Api.fromSaved().request('DELETE', `/api/mcp-configs/${encodeURIComponent(slug)}/subscribe`);
  console.log(`已退订 / 撤回 MCP ${slug}`);
}

export function registerMcpCommands(program: Command): void {
  const mcp = program
    .command('mcp')
    .description('团队 MCP 工具调用与本地 MCP server：浏览、搜索、查参数、统一调用、订阅与 serve');

  mcp
    .command('servers')
    .description('列出团队中可见的 MCP 服务与订阅状态')
    .option('--scope <scope>', '范围：all（默认）| subscribed | unsubscribed', 'all')
    .option('--json', '输出 JSON')
    .action(mcpServers);

  mcp
    .command('list <slug>')
    .description('列出某个 MCP 服务下的可用工具摘要')
    .option('--refresh', '从上游 MCP 重新同步工具目录')
    .option('--json', '输出 JSON')
    .action(mcpList);

  mcp
    .command('search <query>')
    .description('按自然语言意图或关键词搜索团队 MCP 工具（等价于 eat search --type mcp）')
    .option('--server <slug>', '限定只在指定 MCP 服务下搜索')
    .option('--subscribed', '仅显示已授权工具')
    .option('--unsubscribed', '仅显示未订阅工具')
    .option('--limit <n>', '最多返回条数（默认 10，最大 50）')
    .option('--no-ai', '禁用 AI 语义重排，仅用关键词匹配')
    .option('--json', '输出 JSON')
    .action((query, opts) => runCapabilitySearch(query, { ...opts, type: 'mcp' }));

  mcp
    .command('schema <toolRef>')
    .description('查看 <server>/<tool> 的参数 Schema、只读/破坏性提示与调用示例')
    .option('--json', '输出 JSON')
    .action(mcpSchema);

  mcp
    .command('call <toolRef> [jsonArgs]')
    .description('统一调用已授权的 HTTP MCP 工具（服务端代注凭证并记录流量）')
    .option('--arg <k=v>', '扁平参数键值对，可重复传入（自动按 Schema 转类型）', (v, acc: string[]) => [...acc, v], [])
    .option('--input <file>', '从 JSON 文件读入参数（- 表示标准输入）')
    .option('--out <file>', '将输出写入指定文件')
    .option('--raw', '原样打印完整输出（不触发大响应自动落盘）')
    .option('--json', '输出完整 MCP CallToolResult JSON')
    .option('--timeout <seconds>', '单次调用超时秒数（1..300）')
    .action(mcpCall);

  mcp
    .command('batch')
    .description(`批量并发调用多个 MCP 工具（单批最多 ${MCP_HUB_BATCH_MAX} 条）`)
    .requiredOption('--input <file>', 'JSON 文件路径（- 表示标准输入），元素为 { "server", "tool", "arguments" } 或 { "tool": "slug/name", "args": {} }')
    .option('--json', '输出 JSON')
    .action(mcpBatch);

  mcp
    .command('subscribe <slug>')
    .description('申请订阅某个可见的 MCP 服务')
    .option('--reason <reason>', '申请用途说明（会展示给审批人）')
    .action(mcpSubscribe);

  mcp
    .command('unsubscribe <slug>')
    .description('退订 MCP 服务（待审批时等于撤回申请）')
    .action(mcpUnsubscribe);

  mcp
    .command('serve')
    .description('启动 EAT 自身的 MCP server（stdio），供无 shell 环境的本地 AI 客户端接入')
    .action(startMcpServer);
}
