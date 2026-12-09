import type { Command } from 'commander';
import {
  capabilitySearchTypeSchema,
  type CapabilitySearchResult,
  type McpToolAnnotations,
} from '@eat/shared';
import { Api } from '../client.js';
import { oneLine } from './skill.js';

export interface SearchOpts {
  type?: string;
  server?: string;
  subscribed?: boolean;
  unsubscribed?: boolean;
  limit?: string;
  ai?: boolean;
  json?: boolean;
}

export function formatToolHints(annotations: McpToolAnnotations | undefined): string {
  if (!annotations) return '';
  const tags: string[] = [];
  if (annotations.readOnlyHint) tags.push('只读');
  if (annotations.destructiveHint) tags.push('破坏性');
  if (annotations.idempotentHint) tags.push('幂等');
  return tags.length > 0 ? `[${tags.join('·')}]` : '';
}

export function formatMcpStatus(subscribed: boolean, status: string): string {
  if (subscribed) return '✓ 已授权';
  if (status === 'pending') return '⏳ 待审批';
  if (status === 'rejected') return '✕ 已驳回';
  return '○ 未订阅';
}

export async function runCapabilitySearch(query: string, opts: SearchOpts = {}): Promise<void> {
  if (opts.subscribed && opts.unsubscribed) {
    throw new Error('--subscribed 与 --unsubscribed 不能同时使用');
  }
  const type = opts.type ? capabilitySearchTypeSchema.parse(opts.type) : 'all';
  const params = new URLSearchParams({ q: query, type });
  if (opts.server) params.set('server', opts.server);
  if (opts.subscribed) params.set('subscribed', 'true');
  if (opts.unsubscribed) params.set('subscribed', 'false');
  if (opts.limit) {
    const n = Number(opts.limit);
    if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error('--limit 需为 1..50 的整数');
    params.set('limit', String(n));
  }
  if (opts.ai === false) params.set('ai', 'false');

  const res = await Api.fromSaved().request<CapabilitySearchResult>('GET', `/api/capabilities/search?${params}`);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const modeLabel = res.searchMode === 'ai' ? 'AI 语义' : '关键词';
  console.log(`搜索「${res.query}」（模式：${modeLabel}）`);

  const showTools = type === 'all' || type === 'mcp';
  const showSkills = type === 'all' || type === 'skill';

  if (showTools) {
    console.log(`\n[MCP 工具]（${res.tools.length} 条）`);
    if (res.tools.length === 0) {
      console.log('  无匹配的 MCP 工具');
    } else {
      for (const t of res.tools) {
        const hints = formatToolHints(t.annotations);
        const status = formatMcpStatus(t.subscribed, t.subscriptionStatus);
        const desc = oneLine(t.description || '（无描述）', 120);
        console.log(`  ${t.server}/${t.name}  (${status}${hints ? ` ${hints}` : ''})  — ${desc}`);
        if (t.subscribed) {
          console.log(`    下一步：eat mcp schema ${t.server}/${t.name}`);
        } else if (t.subscriptionStatus === 'pending') {
          console.log(`    进度：eat requests list --type mcp`);
        } else {
          console.log(`    申请订阅：eat mcp subscribe ${t.server} --reason "<用途>"`);
        }
      }
    }
  }

  if (showSkills) {
    console.log(`\n[团队 Skill]（${res.skills.length} 条）`);
    if (res.skills.length === 0) {
      console.log('  无匹配的团队 Skill');
    } else {
      for (const s of res.skills) {
        const status = s.bundled ? '◆ 捆绑' : s.subscribed ? '● 已订阅' : '○ 未订阅';
        const kind = s.source === 'experience' ? ' [经验]' : '';
        const desc = oneLine(s.description || '（无描述）', 120);
        console.log(`  ${s.slug} v${s.currentVersion} (${status}${kind})  ${s.name} — ${desc}`);
        console.log(`    阅读全文：eat skill read ${s.slug}${!s.subscribed && !s.bundled ? `  |  订阅：eat skill subscribe ${s.slug}` : ''}`);
      }
    }
  }
}

export function registerSearchCommand(program: Command): void {
  program
    .command('search <query>')
    .description('统一能力搜索：按自然语言意图或关键词同时检索团队 MCP 工具与 Skill（支持 AI 语义检索）')
    .option('--type <type>', '范围：all（默认）| mcp | skill', 'all')
    .option('--server <slug>', '仅在指定 MCP 服务下搜索工具')
    .option('--subscribed', '仅显示已订阅 / 已授权的条目')
    .option('--unsubscribed', '仅显示未订阅的条目')
    .option('--limit <n>', '每组最多返回条数（默认 10，最大 50）')
    .option('--no-ai', '禁用 AI 语义重排，仅用关键词匹配')
    .option('--json', '输出结构化 JSON')
    .action(runCapabilitySearch);
}
