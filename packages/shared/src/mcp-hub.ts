import { z } from 'zod';

/** MCP 工具目录与统一能力搜索契约 */

export const mcpToolAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .passthrough();
export type McpToolAnnotations = z.infer<typeof mcpToolAnnotationsSchema>;

export const mcpToolSyncStatusSchema = z.enum(['idle', 'ok', 'error']);
export type McpToolSyncStatus = z.infer<typeof mcpToolSyncStatusSchema>;

export const mcpHubServerSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  transport: z.enum(['stdio', 'http']),
  callable: z.boolean(),
  gatewayEnabled: z.boolean(),
  subscribed: z.boolean(),
  subscriptionStatus: z.enum(['none', 'pending', 'approved', 'rejected']),
  toolCount: z.number().int(),
  enabledToolCount: z.number().int(),
  toolsSyncStatus: mcpToolSyncStatusSchema,
  toolsSyncedAt: z.string().nullable(),
  toolsSyncError: z.string().nullable(),
});
export type McpHubServer = z.infer<typeof mcpHubServerSchema>;

export const mcpToolSummarySchema = z.object({
  server: z.string(),
  serverName: z.string(),
  name: z.string(),
  description: z.string(),
  annotations: mcpToolAnnotationsSchema,
  enabled: z.boolean(),
  subscribed: z.boolean(),
  subscriptionStatus: z.enum(['none', 'pending', 'approved', 'rejected']),
  syncedAt: z.string(),
});
export type McpToolSummary = z.infer<typeof mcpToolSummarySchema>;

export const mcpToolSchemaDetailSchema = mcpToolSummarySchema.extend({
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).nullable(),
});
export type McpToolSchemaDetail = z.infer<typeof mcpToolSchemaDetailSchema>;

export const callMcpToolRequestSchema = z.object({
  server: z.string().min(1).max(100),
  tool: z.string().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: z.coerce.number().int().min(1000).max(600_000).optional(),
});
export type CallMcpToolRequest = z.infer<typeof callMcpToolRequestSchema>;

export const MCP_HUB_BATCH_MAX = 10;

export const batchCallMcpToolsRequestSchema = z.object({
  calls: z.array(callMcpToolRequestSchema).min(1).max(MCP_HUB_BATCH_MAX),
});
export type BatchCallMcpToolsRequest = z.infer<typeof batchCallMcpToolsRequestSchema>;

export interface McpToolCallResult {
  server: string;
  tool: string;
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
  durationMs: number;
}

export interface BatchCallMcpToolsItemResult {
  index: number;
  server: string;
  tool: string;
  ok: boolean;
  result?: McpToolCallResult;
  error?: { code: string; message: string; details?: unknown };
}

export interface BatchCallMcpToolsResult {
  results: BatchCallMcpToolsItemResult[];
}

export const toggleMcpToolSchema = z.object({
  enabled: z.boolean(),
});
export type ToggleMcpToolRequest = z.infer<typeof toggleMcpToolSchema>;

export const capabilitySearchTypeSchema = z.enum(['all', 'mcp', 'skill']);
export type CapabilitySearchType = z.infer<typeof capabilitySearchTypeSchema>;

export const capabilitySearchQuerySchema = z.object({
  q: z.string().trim().min(1, '请输入搜索关键词或意图').max(200),
  type: capabilitySearchTypeSchema.default('all'),
  server: z.string().trim().max(100).optional(),
  subscribed: z
    .preprocess((v) => (v === '1' || v === 'true' || v === true ? true : v === '0' || v === 'false' || v === false ? false : undefined), z.boolean().optional()),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  ai: z
    .preprocess((v) => (v === '0' || v === 'false' || v === false ? false : true), z.boolean())
    .default(true),
});
export type CapabilitySearchQuery = z.infer<typeof capabilitySearchQuerySchema>;

export interface CapabilitySearchToolHit {
  server: string;
  serverName: string;
  name: string;
  description: string;
  annotations: McpToolAnnotations;
  subscribed: boolean;
  subscriptionStatus: 'none' | 'pending' | 'approved' | 'rejected';
  score: number;
}

export interface CapabilitySearchSkillHit {
  slug: string;
  name: string;
  description: string;
  source: 'manual' | 'experience';
  bundled: boolean;
  subscribed: boolean;
  ownerName: string;
  currentVersion: number;
  score: number;
}

export interface CapabilitySearchResult {
  query: string;
  searchMode: 'ai' | 'keyword';
  tools: CapabilitySearchToolHit[];
  skills: CapabilitySearchSkillHit[];
}

/** Skill 订阅请求体（CLI/MCP 开启本人确认开关时可附带用途说明） */
export const subscribeSkillSchema = z.preprocess(
  (v) => v ?? {},
  z.object({
    reason: z.string().max(500).default(''),
  }),
);
export type SubscribeSkillRequest = z.infer<typeof subscribeSkillSchema>;

export interface SubscribeSkillResult {
  ok: true;
  status: 'approved' | 'pending';
  requestId?: string | null;
  selfConfirm?: boolean;
}
