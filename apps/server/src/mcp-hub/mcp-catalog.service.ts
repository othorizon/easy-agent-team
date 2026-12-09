import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { and, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { ENV_REF_PATTERN } from '@eat/shared';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../auth/auth.decorators';
import { DB, type Db } from '../db/db.module';
import { mcpConfigs, mcpToolCatalog } from '../db/schema';
import { EnvsService } from '../envs/envs.service';
import { McpGatewayService, type UpstreamTarget } from '../mcp-gateway/mcp-gateway.service';
import { assertSafeUpstream, UpstreamRejected } from '../mcp-gateway/upstream';
import { McpUpstreamClient, McpUpstreamError } from './mcp-upstream.client';

type ConfigRow = typeof mcpConfigs.$inferSelect;

/** 进程内低频目录刷新周期（6 小时），不引入额外队列依赖 */
const CATALOG_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 直连模式下按 (userId, configId) 缓存解析后的上游目标 60s，避免每次工具调用都刷 secret.read 审计 */
const DIRECT_UPSTREAM_CACHE_MS = 60_000;
/** 工具同步版本号，驱动能力搜索缓存自动失效 */
let catalogVersionCounter = 1;

export function getMcpCatalogVersion(): number {
  return catalogVersionCounter;
}

export function bumpMcpCatalogVersion(): void {
  catalogVersionCounter += 1;
}

/**
 * 服务端 HTTP MCP 工具目录同步与单工具管控。
 *
 * 凭证解析严守边界：
 * - gatewayEnabled=true：走 McpGatewayService.resolveUpstream（服务端代解，订阅即授权）
 * - gatewayEnabled=false：无 ${env:...} 引用时直接校验 URL；有引用时必须由当前操作用户
 *   按自身 env 权限解析（envs.pullValues），绝不越权替直连配置代解他人变量。
 */
@Injectable()
export class McpCatalogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(McpCatalogService.name);
  private readonly inflight = new Map<string, Promise<SyncResult>>();
  private readonly directCache = new Map<string, { target: UpstreamTarget; stamp: number; expiresAt: number }>();
  private refreshTimer?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly envs: EnvsService,
    private readonly gateway: McpGatewayService,
    private readonly upstream: McpUpstreamClient,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.refreshTimer = setInterval(() => void this.refreshAllBackground(), CATALOG_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  private hasEnvRefs(config: Pick<ConfigRow, 'url' | 'headers'>): boolean {
    // 绝不直接对共享 /g 正则调 .test()，否则会留下非零 lastIndex 污染后续 matchAll
    const pattern = new RegExp(ENV_REF_PATTERN.source);
    if (pattern.test(config.url ?? '')) return true;
    for (const v of Object.values(config.headers)) {
      if (pattern.test(v)) return true;
    }
    return false;
  }

  /** 配置被修改时清理该配置下所有用户的直连解析缓存 */
  invalidateDirectCache(configId: string): void {
    const suffix = `:${configId}`;
    for (const key of this.directCache.keys()) {
      if (key.endsWith(suffix)) this.directCache.delete(key);
    }
  }

  /** 按当前用户权限解析直连 HTTP MCP 的 URL 与请求头（带 60s 缓存防止审计洪水） */
  async resolveDirectUpstreamForUser(config: ConfigRow, user: AuthUser, ip?: string): Promise<UpstreamTarget> {
    const cacheKey = `${user.id}:${config.id}`;
    const stamp = config.updatedAt.getTime();
    const cached = this.directCache.get(cacheKey);
    if (cached && cached.stamp === stamp && cached.expiresAt > Date.now()) {
      return cached.target;
    }

    const refs = new Map<string, Set<string>>();
    const collect = (value: string) => {
      for (const m of value.matchAll(new RegExp(ENV_REF_PATTERN.source, 'g'))) {
        if (!refs.has(m[1])) refs.set(m[1], new Set());
        refs.get(m[1])!.add(m[2]);
      }
    };
    collect(config.url ?? '');
    Object.values(config.headers).forEach(collect);

    const resolved = new Map<string, string>();
    const denied: Array<{ environment: string; key: string; howToRequest: string }> = [];
    for (const [envSlug, keys] of refs) {
      try {
        const res = await this.envs.pullValues(user, envSlug, [...keys], ip);
        for (const [k, v] of Object.entries(res.values)) resolved.set(`${envSlug}/${k}`, v);
        for (const d of res.denied) denied.push({ environment: envSlug, key: d.key, howToRequest: d.howToRequest });
      } catch {
        for (const k of keys) {
          denied.push({ environment: envSlug, key: k, howToRequest: `环境 ${envSlug} 不存在或不可见` });
        }
      }
    }
    if (denied.length > 0) {
      throw new ForbiddenException({
        error: 'PERMISSION_REQUIRED',
        message: `调用该直连 MCP 缺少环境变量读取权限：${denied.map((d) => `${d.environment}/${d.key}`).join('、')}`,
        details: { denied },
      });
    }
    const render = (value: string) =>
      value.replace(ENV_REF_PATTERN, (_whole, envSlug: string, key: string) => resolved.get(`${envSlug}/${key}`) ?? '');
    const rawUrl = render(config.url ?? '');
    const headers = Object.fromEntries(Object.entries(config.headers).map(([k, v]) => [k, render(v)]));
    const url = await assertSafeUpstream(rawUrl);
    const target: UpstreamTarget = { url, headers };
    this.directCache.set(cacheKey, { target, stamp, expiresAt: Date.now() + DIRECT_UPSTREAM_CACHE_MS });
    return target;
  }

  private async resolveForSync(config: ConfigRow, actor?: AuthUser): Promise<UpstreamTarget> {
    if (config.gatewayEnabled) {
      return this.gateway.resolveUpstream(config);
    }
    if (this.hasEnvRefs(config)) {
      if (!actor) {
        throw new UpstreamRejected('直连 MCP 包含环境变量引用，需由有权限的配置负责人手动刷新工具目录');
      }
      return this.resolveDirectUpstreamForUser(config, actor);
    }
    const url = await assertSafeUpstream(config.url ?? '');
    return { url, headers: { ...config.headers } };
  }

  /** 触发某个配置的同步（同一配置并发去重） */
  syncConfig(configId: string, actor?: AuthUser): Promise<SyncResult> {
    const existing = this.inflight.get(configId);
    if (existing) return existing;
    const task = this.doSyncConfig(configId, actor).finally(() => {
      this.inflight.delete(configId);
    });
    this.inflight.set(configId, task);
    return task;
  }

  /** 配置更新后后台异步触发，绝不阻塞保存接口 */
  triggerAsyncSync(configId: string, actor?: AuthUser): void {
    void this.syncConfig(configId, actor).catch((err) => {
      this.logger.debug(`异步同步 MCP 工具目录失败(${configId}): ${(err as Error).message}`);
    });
  }

  private async doSyncConfig(configId: string, actor?: AuthUser): Promise<SyncResult> {
    const [config] = await this.db.select().from(mcpConfigs).where(eq(mcpConfigs.id, configId)).limit(1);
    if (!config || config.transport !== 'http') {
      return { ok: false, toolCount: 0, error: '仅 HTTP 类型的 MCP 支持同步工具目录' };
    }
    try {
      const target = await this.resolveForSync(config, actor);
      const discovered = await this.upstream.listTools(target, config.callTimeoutMs ?? 30_000);
      const now = new Date();

      await this.db.transaction(async (tx) => {
        // 软标记本次 tools/list 暂未返回的工具（missingAt），绝不硬删：
        // 避免上游偶发返回空列表/残缺列表把管理员设置的 enabled=false 擦除导致高危工具重新放开
        const names = discovered.map((t) => t.name);
        if (names.length === 0) {
          await tx
            .update(mcpToolCatalog)
            .set({ missingAt: now })
            .where(and(eq(mcpToolCatalog.configId, config.id), isNull(mcpToolCatalog.missingAt)));
        } else {
          await tx
            .update(mcpToolCatalog)
            .set({ missingAt: now })
            .where(
              and(
                eq(mcpToolCatalog.configId, config.id),
                isNull(mcpToolCatalog.missingAt),
                notInArray(mcpToolCatalog.name, names),
              ),
            );
          for (const t of discovered) {
            await tx
              .insert(mcpToolCatalog)
              .values({
                configId: config.id,
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
                outputSchema: t.outputSchema,
                annotations: t.annotations,
                syncedAt: now,
                missingAt: null,
              })
              .onConflictDoUpdate({
                target: [mcpToolCatalog.configId, mcpToolCatalog.name],
                set: {
                  description: t.description,
                  inputSchema: t.inputSchema,
                  outputSchema: t.outputSchema,
                  annotations: t.annotations,
                  syncedAt: now,
                  missingAt: null,
                },
              });
          }
        }
        await tx
          .update(mcpConfigs)
          .set({ toolsSyncedAt: now, toolsSyncStatus: 'ok', toolsSyncError: null })
          .where(eq(mcpConfigs.id, config.id));
      });
      bumpMcpCatalogVersion();
      return { ok: true, toolCount: discovered.length, error: null };
    } catch (err) {
      const message =
        err instanceof UpstreamRejected || err instanceof McpUpstreamError || err instanceof ForbiddenException
          ? (err as Error).message
          : '同步工具目录失败，请检查上游 MCP 服务状态';
      await this.db
        .update(mcpConfigs)
        .set({ toolsSyncStatus: 'error', toolsSyncError: message.slice(0, 500) })
        .where(eq(mcpConfigs.id, config.id))
        .catch(() => undefined);
      return { ok: false, toolCount: 0, error: message };
    }
  }

  private async refreshAllBackground(): Promise<void> {
    try {
      const rows = await this.db
        .select({ id: mcpConfigs.id, gatewayEnabled: mcpConfigs.gatewayEnabled, url: mcpConfigs.url, headers: mcpConfigs.headers })
        .from(mcpConfigs)
        .where(eq(mcpConfigs.transport, 'http'));
      for (const r of rows) {
        if (!r.gatewayEnabled && this.hasEnvRefs(r)) continue;
        await this.syncConfig(r.id);
      }
    } catch {
      // 定时刷目录失败不影响主服务
    }
  }

  /** Owner 或管理员手动刷新某个 HTTP MCP 的工具目录 */
  async syncBySlug(user: AuthUser, slug: string): Promise<SyncResult> {
    const [config] = await this.db.select().from(mcpConfigs).where(eq(mcpConfigs.slug, slug)).limit(1);
    if (!config) throw new NotFoundException({ error: 'NOT_FOUND', message: `MCP 配置 ${slug} 不存在` });
    if (config.ownerId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException({ error: 'FORBIDDEN', message: '仅配置 Owner 或管理员可手动刷新工具目录' });
    }
    if (config.transport !== 'http') {
      throw new BadRequestException({ error: 'MCP_STDIO_UNSUPPORTED', message: 'stdio 类型的 MCP 暂不支持工具目录同步' });
    }
    return this.syncConfig(config.id, user);
  }

  /** Owner 或管理员启用/禁用单个工具 */
  async toggleTool(user: AuthUser, slug: string, toolName: string, enabled: boolean) {
    const [config] = await this.db.select().from(mcpConfigs).where(eq(mcpConfigs.slug, slug)).limit(1);
    if (!config) throw new NotFoundException({ error: 'NOT_FOUND', message: `MCP 配置 ${slug} 不存在` });
    if (config.ownerId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException({ error: 'FORBIDDEN', message: '仅配置 Owner 或管理员可启停单个工具' });
    }
    const [updated] = await this.db
      .update(mcpToolCatalog)
      .set({ enabled })
      .where(and(eq(mcpToolCatalog.configId, config.id), eq(mcpToolCatalog.name, toolName)))
      .returning();
    if (!updated) {
      throw new NotFoundException({ error: 'NOT_FOUND', message: `工具 ${slug}/${toolName} 不存在` });
    }
    bumpMcpCatalogVersion();
    await this.audit.record({
      actorId: user.id,
      actorTokenId: user.tokenId,
      action: 'mcp_config.tool_toggled',
      targetType: 'mcp_config',
      targetId: config.id,
      meta: { slug, toolName, enabled },
    });
    return {
      server: slug,
      name: updated.name,
      enabled: updated.enabled,
    };
  }

  /** 按 configId 列表统计工具总数与启用数（供列表接口批量聚合） */
  async countsByConfigIds(configIds: string[]): Promise<Map<string, { total: number; enabled: number }>> {
    const out = new Map<string, { total: number; enabled: number }>();
    if (configIds.length === 0) return out;
    const rows = await this.db
      .select({ configId: mcpToolCatalog.configId, enabled: mcpToolCatalog.enabled })
      .from(mcpToolCatalog)
      .where(and(inArray(mcpToolCatalog.configId, configIds), isNull(mcpToolCatalog.missingAt)));
    for (const r of rows) {
      const cur = out.get(r.configId) ?? { total: 0, enabled: 0 };
      cur.total += 1;
      if (r.enabled) cur.enabled += 1;
      out.set(r.configId, cur);
    }
    return out;
  }
}

export interface SyncResult {
  ok: boolean;
  toolCount: number;
  error: string | null;
}
