import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type {
  BatchCallMcpToolsItemResult,
  BatchCallMcpToolsRequest,
  BatchCallMcpToolsResult,
  CallMcpToolRequest,
  McpHubServer,
  McpSubscriptionStatus,
  McpToolCallResult,
  McpToolSchemaDetail,
  McpToolSummary,
} from '@eat/shared';
import type { AuthUser } from '../auth/auth.decorators';
import { DB, type Db } from '../db/db.module';
import { mcpConfigs, mcpToolCatalog } from '../db/schema';
import { McpSubscriptionsService, type SubscriptionSets } from '../mcp-configs/mcp-subscriptions.service';
import { McpGatewayService } from '../mcp-gateway/mcp-gateway.service';
import { UpstreamRejected } from '../mcp-gateway/upstream';
import { McpCatalogService } from './mcp-catalog.service';
import { McpUpstreamClient, McpUpstreamError } from './mcp-upstream.client';

type ConfigRow = typeof mcpConfigs.$inferSelect;

const DEFAULT_CALL_TIMEOUT_MS = 60_000;

@Injectable()
export class McpHubService {
  private readonly logger = new Logger(McpHubService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly subs: McpSubscriptionsService,
    private readonly gateway: McpGatewayService,
    private readonly catalog: McpCatalogService,
    private readonly upstream: McpUpstreamClient,
  ) {}

  private canSee(row: ConfigRow, user: AuthUser, sets: SubscriptionSets): boolean {
    if (row.visibility === 'team' || row.ownerId === user.id || user.role === 'admin') return true;
    return sets.effective.has(row.id) || sets.pending.has(row.id);
  }

  private canManage(row: ConfigRow, user: AuthUser): boolean {
    return row.ownerId === user.id || user.role === 'admin';
  }

  private statusOf(configId: string, sets: SubscriptionSets): McpSubscriptionStatus {
    if (sets.effective.has(configId)) return 'approved';
    if (sets.pending.has(configId)) return 'pending';
    if (sets.rejected.has(configId)) return 'rejected';
    return 'none';
  }

  private async getVisibleConfig(user: AuthUser, slug: string): Promise<{ config: ConfigRow; sets: SubscriptionSets }> {
    const [config] = await this.db.select().from(mcpConfigs).where(eq(mcpConfigs.slug, slug)).limit(1);
    const sets = await this.subs.sets(user.id);
    if (!config || !this.canSee(config, user, sets)) {
      throw new NotFoundException({ error: 'NOT_FOUND', message: `MCP 服务 ${slug} 不存在或不可见` });
    }
    return { config, sets };
  }

  async listServers(user: AuthUser): Promise<McpHubServer[]> {
    const [rows, sets] = await Promise.all([
      this.db.select().from(mcpConfigs).orderBy(asc(mcpConfigs.slug)),
      this.subs.sets(user.id),
    ]);
    const visible = rows.filter((r) => this.canSee(r, user, sets));
    const counts = await this.catalog.countsByConfigIds(visible.map((r) => r.id));
    return visible.map((r) => {
      const c = counts.get(r.id) ?? { total: 0, enabled: 0 };
      return {
        slug: r.slug,
        name: r.name,
        description: r.description,
        transport: r.transport,
        callable: r.transport === 'http',
        gatewayEnabled: r.gatewayEnabled,
        subscribed: sets.effective.has(r.id),
        subscriptionStatus: this.statusOf(r.id, sets),
        toolCount: c.total,
        enabledToolCount: c.enabled,
        toolsSyncStatus: r.toolsSyncStatus,
        toolsSyncedAt: r.toolsSyncedAt?.toISOString() ?? null,
        toolsSyncError: this.canManage(r, user) ? r.toolsSyncError : null,
      };
    });
  }

  async listTools(
    user: AuthUser,
    slug: string,
    opts: { refresh?: boolean; includeDisabled?: boolean } = {},
  ): Promise<{ server: McpHubServer; tools: McpToolSummary[] }> {
    const { config, sets } = await this.getVisibleConfig(user, slug);
    const isManager = this.canManage(config, user);
    if (opts.refresh && config.transport === 'http') {
      if (!isManager) {
        throw new ForbiddenException({ error: 'FORBIDDEN', message: '仅配置 Owner 或管理员可刷新工具目录' });
      }
      await this.catalog.syncConfig(config.id, user);
    }
    const [freshConfig] = await this.db.select().from(mcpConfigs).where(eq(mcpConfigs.id, config.id)).limit(1);
    const current = freshConfig ?? config;
    const rows = await this.db
      .select()
      .from(mcpToolCatalog)
      .where(
        opts.includeDisabled && isManager
          ? and(eq(mcpToolCatalog.configId, current.id), isNull(mcpToolCatalog.missingAt))
          : and(eq(mcpToolCatalog.configId, current.id), eq(mcpToolCatalog.enabled, true), isNull(mcpToolCatalog.missingAt)),
      )
      .orderBy(asc(mcpToolCatalog.name));

    const subscribed = sets.effective.has(current.id);
    const subscriptionStatus = this.statusOf(current.id, sets);
    const counts = await this.catalog.countsByConfigIds([current.id]);
    const c = counts.get(current.id) ?? { total: 0, enabled: 0 };

    return {
      server: {
        slug: current.slug,
        name: current.name,
        description: current.description,
        transport: current.transport,
        callable: current.transport === 'http',
        gatewayEnabled: current.gatewayEnabled,
        subscribed,
        subscriptionStatus,
        toolCount: c.total,
        enabledToolCount: c.enabled,
        toolsSyncStatus: current.toolsSyncStatus,
        toolsSyncedAt: current.toolsSyncedAt?.toISOString() ?? null,
        toolsSyncError: isManager ? current.toolsSyncError : null,
      },
      tools: rows.map((t) => ({
        server: current.slug,
        serverName: current.name,
        name: t.name,
        description: t.description,
        annotations: t.annotations,
        enabled: t.enabled,
        subscribed,
        subscriptionStatus,
        syncedAt: t.syncedAt.toISOString(),
      })),
    };
  }

  async getToolSchema(user: AuthUser, slug: string, toolName: string): Promise<McpToolSchemaDetail> {
    const { config, sets } = await this.getVisibleConfig(user, slug);
    if (config.transport !== 'http') {
      throw new BadRequestException({
        error: 'MCP_STDIO_UNSUPPORTED',
        message: `${slug} 为 stdio 类型 MCP，仅支持配置分发，暂不支持通过平台统一查看 Schema 或调用`,
      });
    }
    const [tool] = await this.db
      .select()
      .from(mcpToolCatalog)
      .where(and(eq(mcpToolCatalog.configId, config.id), eq(mcpToolCatalog.name, toolName), isNull(mcpToolCatalog.missingAt)))
      .limit(1);
    if (!tool || (!tool.enabled && !this.canManage(config, user))) {
      throw new NotFoundException({ error: 'NOT_FOUND', message: `工具 ${slug}/${toolName} 不存在或已禁用` });
    }
    return {
      server: config.slug,
      serverName: config.name,
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? null,
      annotations: tool.annotations,
      enabled: tool.enabled,
      subscribed: sets.effective.has(config.id),
      subscriptionStatus: this.statusOf(config.id, sets),
      syncedAt: tool.syncedAt.toISOString(),
    };
  }

  async callTool(
    user: AuthUser,
    dto: CallMcpToolRequest,
    entry: 'cli' | 'mcp',
    ip?: string,
  ): Promise<McpToolCallResult> {
    const startedAt = Date.now();
    const { config, sets } = await this.getVisibleConfig(user, dto.server);

    if (config.transport !== 'http') {
      throw new BadRequestException({
        error: 'MCP_STDIO_UNSUPPORTED',
        message: `${config.slug} 为 stdio 类型 MCP，仅支持配置分发，暂不支持通过平台统一调用`,
      });
    }
    if (!sets.effective.has(config.id)) {
      const status = this.statusOf(config.id, sets);
      const hint =
        status === 'pending'
          ? `你的订阅申请正在审批中，请等待批准后重试（查看进度：eat requests list --type mcp）。`
          : `尚未订阅 MCP 服务 ${config.slug}。请先申请订阅：eat mcp subscribe ${config.slug} --reason "<用途>"`;
      throw new ForbiddenException({
        error: 'MCP_NOT_SUBSCRIBED',
        message: hint,
        details: { server: config.slug, subscriptionStatus: status },
      });
    }

    const [catalogEntry] = await this.db
      .select({ enabled: mcpToolCatalog.enabled, missingAt: mcpToolCatalog.missingAt })
      .from(mcpToolCatalog)
      .where(and(eq(mcpToolCatalog.configId, config.id), eq(mcpToolCatalog.name, dto.tool)))
      .limit(1);
    if (catalogEntry && !catalogEntry.enabled) {
      throw new ForbiddenException({
        error: 'MCP_TOOL_DISABLED',
        message: `工具 ${config.slug}/${dto.tool} 已被管理员或负责人禁用`,
      });
    }
    // 已成功同步过目录的配置按白名单 fail-closed：未收录或已下线的工具拒绝调用，避免改名/幽灵工具绕过管控
    if (config.toolsSyncStatus === 'ok' && (!catalogEntry || catalogEntry.missingAt !== null)) {
      throw new NotFoundException({
        error: 'NOT_FOUND',
        message: `工具 ${config.slug}/${dto.tool} 不在当前工具目录中或已下线，请让配置负责人刷新工具目录`,
      });
    }

    let status = 0;
    let errorMsg: string | null = null;
    try {
      const target = config.gatewayEnabled
        ? await this.gateway.resolveUpstream(config)
        : await this.catalog.resolveDirectUpstreamForUser(config, user, ip);
      // 调用方传入的 timeoutMs 不能超过配置负责人设定的上限或全局 300s 上限
      const maxTimeoutMs = config.callTimeoutMs ?? 300_000;
      const timeoutMs = Math.min(dto.timeoutMs ?? config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, maxTimeoutMs);
      const out = await this.upstream.callTool(target, dto.tool, dto.arguments ?? {}, timeoutMs);
      status = out.httpStatus;
      if (out.isError) errorMsg = 'tool_returned_error';
      return {
        server: config.slug,
        tool: dto.tool,
        content: out.content,
        ...(out.structuredContent ? { structuredContent: out.structuredContent } : {}),
        isError: out.isError,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (err instanceof UpstreamRejected) {
        status = 502;
        errorMsg = err.message;
        this.logger.warn(`MCP Hub 上游拒绝 slug=${config.slug} tool=${dto.tool} reason=${err.message}`);
        throw new BadGatewayException({ error: 'MCP_UPSTREAM_REJECTED', message: err.message });
      }
      if (err instanceof McpUpstreamError) {
        status = err.httpStatus;
        errorMsg = err.message;
        this.logger.warn(`MCP Hub 上游错误 slug=${config.slug} tool=${dto.tool} code=${err.code} status=${err.httpStatus} msg=${err.message}`);
        if (err.httpStatus === 504) {
          throw new GatewayTimeoutException({ error: err.code, message: err.message });
        }
        throw new BadGatewayException({ error: err.code, message: err.message });
      }
      if (err instanceof HttpException) {
        status = err.getStatus();
        errorMsg = err.message;
        throw err;
      }
      status = 502;
      errorMsg = '调用上游 MCP 失败';
      this.logger.warn(`MCP Hub 未预期异常 slug=${config.slug} tool=${dto.tool} err=${(err as Error)?.name ?? 'Error'}: ${(err as Error)?.message ?? String(err)}`);
      throw new BadGatewayException({ error: 'MCP_UPSTREAM_ERROR', message: errorMsg });
    } finally {
      // 严守既有基线：只记 method、工具名、入口和耗时，绝不记 arguments
      await this.gateway.recordCall({
        tokenId: user.tokenId,
        userId: user.id,
        configId: config.id,
        method: 'tools/call',
        toolName: dto.tool,
        status,
        durationMs: Date.now() - startedAt,
        error: errorMsg,
        entry,
      });
    }
  }

  async batchCall(
    user: AuthUser,
    dto: BatchCallMcpToolsRequest,
    entry: 'cli' | 'mcp',
    ip?: string,
  ): Promise<BatchCallMcpToolsResult> {
    const results: BatchCallMcpToolsItemResult[] = await Promise.all(
      dto.calls.map(async (call, index): Promise<BatchCallMcpToolsItemResult> => {
        try {
          const result = await this.callTool(user, call, entry, ip);
          return { index, server: call.server, tool: call.tool, ok: !result.isError, result };
        } catch (err) {
          if (err instanceof HttpException) {
            const res = err.getResponse();
            if (typeof res === 'object' && res !== null && 'error' in res && 'message' in res) {
              const typed = res as { error: string; message: string; details?: unknown };
              return { index, server: call.server, tool: call.tool, ok: false, error: { code: typed.error, message: typed.message, details: typed.details } };
            }
            return { index, server: call.server, tool: call.tool, ok: false, error: { code: 'ERROR', message: err.message } };
          }
          return { index, server: call.server, tool: call.tool, ok: false, error: { code: 'ERROR', message: (err as Error)?.message ?? '调用失败' } };
        }
      }),
    );
    return { results };
  }
}
