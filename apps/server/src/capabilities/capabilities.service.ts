import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type {
  CapabilitySearchQuery,
  CapabilitySearchResult,
  CapabilitySearchSkillHit,
  CapabilitySearchToolHit,
  McpSubscriptionStatus,
} from '@eat/shared';
import { PLATFORM_GUIDE_SLUG } from '@eat/shared';
import { AiService } from '../ai/ai.service';
import type { AuthUser } from '../auth/auth.decorators';
import { DB, type Db } from '../db/db.module';
import {
  mcpConfigs,
  mcpToolCatalog,
  skills,
  skillSubscriptions,
  templateItems,
  users,
  userTemplateSelections,
} from '../db/schema';
import { McpSubscriptionsService, type SubscriptionSets } from '../mcp-configs/mcp-subscriptions.service';
import { getMcpCatalogVersion } from '../mcp-hub/mcp-catalog.service';

const AI_SEARCH_TIMEOUT_MS = 9_000;
const AI_DIRECT_MAX_CANDIDATES = 150;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

interface ToolCandidate {
  key: string;
  hit: Omit<CapabilitySearchToolHit, 'score'>;
  schemaKeys: string[];
  serverDesc: string;
}

interface SkillCandidate {
  key: string;
  hit: Omit<CapabilitySearchSkillHit, 'score'>;
}

interface CacheEntry {
  expiresAt: number;
  result: CapabilitySearchResult;
}

/** 中英文分词：英文按词切分，连续中文补 2-gram，保证无空格中文意图也能命中关键词打分 */
export function tokenizeQuery(raw: string): string[] {
  const lower = raw.trim().toLowerCase();
  if (!lower) return [];
  const tokens = new Set<string>();
  const words = lower.match(/[a-z0-9_-]+|[\u4e00-\u9fff]+/g) ?? [];
  for (const w of words) {
    tokens.add(w);
    if (/^[a-z0-9_-]+$/.test(w)) {
      for (const part of w.split(/[_-]+/)) {
        if (part.length >= 2) tokens.add(part);
      }
    } else if (/^[\u4e00-\u9fff]+$/.test(w) && w.length >= 2) {
      for (let i = 0; i < w.length - 1; i++) {
        tokens.add(w.slice(i, i + 2));
      }
    }
  }
  return [...tokens];
}

function scoreTool(c: ToolCandidate, queryLower: string, tokens: string[]): number {
  const fullName = `${c.hit.server}/${c.hit.name}`.toLowerCase();
  const nameLower = c.hit.name.toLowerCase();
  const serverLower = c.hit.server.toLowerCase();
  const serverNameLower = c.hit.serverName.toLowerCase();
  const descLower = `${c.hit.description}\n${c.serverDesc}`.toLowerCase();
  const keysLower = c.schemaKeys.join(' ').toLowerCase();

  let score = 0;
  if (nameLower === queryLower || fullName === queryLower) score += 120;
  else if (nameLower.includes(queryLower) || fullName.includes(queryLower)) score += 60;
  if (serverLower === queryLower || serverNameLower.includes(queryLower)) score += 35;
  if (descLower.includes(queryLower)) score += 30;

  let matchedTokens = 0;
  for (const tok of tokens) {
    let hit = false;
    if (nameLower.includes(tok)) {
      score += 24;
      hit = true;
    }
    if (serverLower.includes(tok) || serverNameLower.includes(tok)) {
      score += 14;
      hit = true;
    }
    if (descLower.includes(tok)) {
      score += 12;
      hit = true;
    }
    if (keysLower.includes(tok)) {
      score += 6;
      hit = true;
    }
    if (hit) matchedTokens += 1;
  }
  if (score > 0 && tokens.length > 0) {
    score += Math.round((matchedTokens / tokens.length) * 20);
    if (c.hit.subscribed) score += 5;
  }
  return score;
}

function scoreSkill(c: SkillCandidate, queryLower: string, tokens: string[]): number {
  const slugLower = c.hit.slug.toLowerCase();
  const nameLower = c.hit.name.toLowerCase();
  const descLower = c.hit.description.toLowerCase();

  let score = 0;
  if (slugLower === queryLower || nameLower === queryLower) score += 120;
  else if (slugLower.includes(queryLower) || nameLower.includes(queryLower)) score += 60;
  if (descLower.includes(queryLower)) score += 30;

  let matchedTokens = 0;
  for (const tok of tokens) {
    let hit = false;
    if (slugLower.includes(tok) || nameLower.includes(tok)) {
      score += 24;
      hit = true;
    }
    if (descLower.includes(tok)) {
      score += 14;
      hit = true;
    }
    if (hit) matchedTokens += 1;
  }
  if (score > 0 && tokens.length > 0) {
    score += Math.round((matchedTokens / tokens.length) * 20);
    if (c.hit.subscribed) score += 5;
  }
  return score;
}

function clipOneLine(text: string, maxLen = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

function parseJsonObject(raw: string): { tools?: unknown; skills?: unknown } | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { tools?: unknown; skills?: unknown })
      : null;
  } catch {
    return null;
  }
}

@Injectable()
export class CapabilitiesService {
  private readonly logger = new Logger(CapabilitiesService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly mcpSubs: McpSubscriptionsService,
    private readonly ai: AiService,
  ) {}

  private mcpStatusOf(configId: string, sets: SubscriptionSets): McpSubscriptionStatus {
    if (sets.effective.has(configId)) return 'approved';
    if (sets.pending.has(configId)) return 'pending';
    if (sets.rejected.has(configId)) return 'rejected';
    return 'none';
  }

  private async loadVisibleTools(
    user: AuthUser,
    query: CapabilitySearchQuery,
  ): Promise<ToolCandidate[]> {
    if (query.type === 'skill') return [];
    const [configs, toolRows, sets] = await Promise.all([
      this.db.select().from(mcpConfigs).where(eq(mcpConfigs.transport, 'http')).orderBy(asc(mcpConfigs.slug)),
      this.db
        .select()
        .from(mcpToolCatalog)
        .where(and(eq(mcpToolCatalog.enabled, true), isNull(mcpToolCatalog.missingAt)))
        .orderBy(asc(mcpToolCatalog.name)),
      this.mcpSubs.sets(user.id),
    ]);
    const visibleById = new Map<string, (typeof configs)[number]>();
    for (const c of configs) {
      const canSee =
        c.visibility === 'team' ||
        c.ownerId === user.id ||
        user.role === 'admin' ||
        sets.effective.has(c.id) ||
        sets.pending.has(c.id);
      if (!canSee) continue;
      if (query.server && c.slug !== query.server) continue;
      const subscribed = sets.effective.has(c.id);
      if (query.subscribed !== undefined && subscribed !== query.subscribed) continue;
      visibleById.set(c.id, c);
    }
    const out: ToolCandidate[] = [];
    for (const t of toolRows) {
      const cfg = visibleById.get(t.configId);
      if (!cfg) continue;
      const props =
        t.inputSchema && typeof t.inputSchema === 'object' && 'properties' in t.inputSchema
          ? (t.inputSchema.properties as Record<string, unknown> | undefined)
          : undefined;
      const schemaKeys = props && typeof props === 'object' ? Object.keys(props) : [];
      out.push({
        key: `${cfg.slug}/${t.name}`,
        schemaKeys,
        serverDesc: cfg.description,
        hit: {
          server: cfg.slug,
          serverName: cfg.name,
          name: t.name,
          description: t.description,
          annotations: t.annotations,
          subscribed: sets.effective.has(cfg.id),
          subscriptionStatus: this.mcpStatusOf(cfg.id, sets),
        },
      });
    }
    return out;
  }

  private async loadVisibleSkills(
    user: AuthUser,
    query: CapabilitySearchQuery,
  ): Promise<SkillCandidate[]> {
    if (query.type === 'mcp' || query.server) return [];
    const [rows, subRows, tplRows] = await Promise.all([
      this.db
        .select({ skill: skills, ownerName: users.name })
        .from(skills)
        .innerJoin(users, eq(skills.ownerId, users.id))
        .orderBy(asc(skills.slug)),
      this.db
        .select({ skillId: skillSubscriptions.skillId, excluded: skillSubscriptions.excluded })
        .from(skillSubscriptions)
        .where(eq(skillSubscriptions.userId, user.id)),
      this.db
        .select({ itemId: templateItems.itemId })
        .from(userTemplateSelections)
        .innerJoin(templateItems, eq(userTemplateSelections.templateId, templateItems.templateId))
        .where(eq(userTemplateSelections.userId, user.id)),
    ]);
    const subs = new Set(subRows.filter((r) => !r.excluded).map((r) => r.skillId));
    const excluded = new Set(subRows.filter((r) => r.excluded).map((r) => r.skillId));
    const effective = new Set(subs);
    for (const r of tplRows) {
      if (!excluded.has(r.itemId)) effective.add(r.itemId);
    }
    const out: SkillCandidate[] = [];
    for (const r of rows) {
      const s = r.skill;
      if (s.slug === PLATFORM_GUIDE_SLUG || s.currentVersion <= 0) continue;
      const isBundledForUser = s.bundled && user.role !== 'admin';
      const subscribed = effective.has(s.id) || isBundledForUser;
      const canSee =
        s.ownerId === user.id ||
        user.role === 'admin' ||
        s.bundled ||
        s.visibility === 'team' ||
        (s.visibility === 'granted' && subs.has(s.id));
      if (!canSee) continue;
      if (query.subscribed !== undefined && subscribed !== query.subscribed) continue;
      out.push({
        key: s.slug,
        hit: {
          slug: s.slug,
          name: s.name,
          description: s.description,
          source: s.source,
          bundled: s.bundled,
          subscribed,
          ownerName: r.ownerName,
          currentVersion: s.currentVersion,
        },
      });
    }
    return out;
  }

  private getCached(cacheKey: string): CapabilitySearchResult | null {
    const entry = this.cache.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.cache.delete(cacheKey);
      return null;
    }
    // LRU: move to end
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, entry);
    return entry.result;
  }

  private setCached(cacheKey: string, result: CapabilitySearchResult): void {
    if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result });
  }

  async search(user: AuthUser, query: CapabilitySearchQuery): Promise<CapabilitySearchResult> {
    const [toolCandidates, skillCandidates] = await Promise.all([
      this.loadVisibleTools(user, query),
      this.loadVisibleSkills(user, query),
    ]);

    const queryLower = query.q.trim().toLowerCase();
    const tokens = tokenizeQuery(query.q);

    const scoredTools = toolCandidates
      .map((c) => ({ c, score: scoreTool(c, queryLower, tokens) }))
      .sort((a, b) => b.score - a.score || a.c.key.localeCompare(b.c.key));
    const scoredSkills = skillCandidates
      .map((c) => ({ c, score: scoreSkill(c, queryLower, tokens) }))
      .sort((a, b) => b.score - a.score || a.c.key.localeCompare(b.c.key));

    const keywordTools: CapabilitySearchToolHit[] = scoredTools
      .filter((x) => x.score > 0)
      .slice(0, query.limit)
      .map((x) => ({ ...x.c.hit, score: x.score }));
    const keywordSkills: CapabilitySearchSkillHit[] = scoredSkills
      .filter((x) => x.score > 0)
      .slice(0, query.limit)
      .map((x) => ({ ...x.c.hit, score: x.score }));

    const keywordResult: CapabilitySearchResult = {
      query: query.q,
      searchMode: 'keyword',
      tools: keywordTools,
      skills: keywordSkills,
    };

    if (!query.ai || (toolCandidates.length === 0 && skillCandidates.length === 0)) {
      return keywordResult;
    }
    if (!(await this.ai.isAvailable())) {
      return keywordResult;
    }

    // 缓存键纳入用户 ID、每条可见候选的完整订阅状态与目录版本，杜绝跨用户状态串味
    const scopeDigest = createHash('sha256')
      .update(
        JSON.stringify({
          u: user.id,
          v: getMcpCatalogVersion(),
          t: toolCandidates.map((x) => `${x.key}:${x.hit.subscriptionStatus}`),
          s: skillCandidates.map((x) => `${x.key}:${x.hit.currentVersion}:${x.hit.subscribed ? 1 : 0}`),
        }),
      )
      .digest('hex')
      .slice(0, 16);
    const cacheKey = `${scopeDigest}|${query.type}|${query.server ?? ''}|${String(query.subscribed ?? '')}|${query.limit}|${queryLower}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    try {
      const total = toolCandidates.length + skillCandidates.length;
      const poolTools =
        total <= AI_DIRECT_MAX_CANDIDATES
          ? scoredTools.map((x) => x.c)
          : scoredTools.slice(0, 80).map((x) => x.c);
      const poolSkills =
        total <= AI_DIRECT_MAX_CANDIDATES
          ? scoredSkills.map((x) => x.c)
          : scoredSkills.slice(0, 50).map((x) => x.c);

      const toolById = new Map<string, ToolCandidate>();
      const skillById = new Map<string, SkillCandidate>();
      const lines: string[] = [];

      poolTools.forEach((c, i) => {
        const id = `T${i}`;
        toolById.set(id, c);
        lines.push(`${id} | mcp | ${c.hit.server}/${c.hit.name} (${c.hit.serverName}) | ${clipOneLine(c.hit.description || c.serverDesc)}`);
      });
      poolSkills.forEach((c, i) => {
        const id = `S${i}`;
        skillById.set(id, c);
        lines.push(`${id} | skill | ${c.hit.slug} (${c.hit.name}) | ${clipOneLine(c.hit.description)}`);
      });

      const systemPrompt = [
        '你是团队 AI 能力平台的语义检索排序器。',
        '根据用户意图，从候选列表中选出最相关的 MCP 工具（ID 以 T 开头）与团队 Skill（ID 以 S 开头）。',
        `要求：只输出合法 JSON，格式严格为 {"tools":["T0",...],"skills":["S0",...]}，每组最多 ${query.limit} 条，按相关性从高到低排列；不相关的不要选，如果没有相关项则输出空数组。不要输出任何解释文字。`,
      ].join('\n');
      const userPrompt = `用户查询：${query.q}\n\n候选清单：\n${lines.join('\n')}`;

      const raw = await this.ai.chatComplete(
        'capability_search',
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        { timeoutMs: AI_SEARCH_TIMEOUT_MS },
      );

      const parsed = parseJsonObject(raw);
      if (!parsed || (!Array.isArray(parsed.tools) && !Array.isArray(parsed.skills))) {
        return keywordResult;
      }

      const aiTools: CapabilitySearchToolHit[] = [];
      const seenTools = new Set<string>();
      if (Array.isArray(parsed.tools)) {
        for (const id of parsed.tools) {
          if (typeof id !== 'string' || seenTools.has(id)) continue;
          const hit = toolById.get(id);
          if (!hit) continue;
          seenTools.add(id);
          aiTools.push({ ...hit.hit, score: Math.max(1, 100 - aiTools.length * 5) });
          if (aiTools.length >= query.limit) break;
        }
      }

      const aiSkills: CapabilitySearchSkillHit[] = [];
      const seenSkills = new Set<string>();
      if (Array.isArray(parsed.skills)) {
        for (const id of parsed.skills) {
          if (typeof id !== 'string' || seenSkills.has(id)) continue;
          const hit = skillById.get(id);
          if (!hit) continue;
          seenSkills.add(id);
          aiSkills.push({ ...hit.hit, score: Math.max(1, 100 - aiSkills.length * 5) });
          if (aiSkills.length >= query.limit) break;
        }
      }

      const aiResult: CapabilitySearchResult = {
        query: query.q,
        searchMode: 'ai',
        tools: aiTools,
        skills: aiSkills,
      };
      this.setCached(cacheKey, aiResult);
      return aiResult;
    } catch (err) {
      this.logger.debug(`语义能力搜索降级为关键词匹配: ${(err as Error).message}`);
      return keywordResult;
    }
  }
}
