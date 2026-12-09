import { Injectable, Logger } from '@nestjs/common';
import type * as http from 'node:http';
import type { McpToolAnnotations } from '@eat/shared';
import type { UpstreamTarget } from '../mcp-gateway/mcp-gateway.service';
import { requestUpstream, UpstreamRejected } from '../mcp-gateway/upstream';

/** 上游响应体字节上限：防止恶意或异常 MCP 一次吐几百 MB 把服务端打 OOM */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
/** tools/list 最多翻页数，防止上游返回死循环 nextCursor */
const MAX_TOOL_PAGES = 20;
/** MCP 协议版本（主流 Streamable HTTP 服务端均兼容） */
const MCP_PROTOCOL_VERSION = '2025-03-26';

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: McpToolAnnotations;
}

export interface UpstreamCallToolOutput {
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
  httpStatus: number;
}

export class McpUpstreamError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
    public readonly code: string = 'MCP_UPSTREAM_ERROR',
  ) {
    super(message);
  }
}

interface JsonRpcResponseEnvelope {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function drainResponse(res: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    if (res.complete || res.readableEnded || res.destroyed) {
      resolve();
      return;
    }
    const finish = () => resolve();
    res.once('end', finish);
    res.once('close', finish);
    res.once('error', finish);
    res.resume();
  });
}

function readBodyLimited(res: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };
    res.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        fail(new McpUpstreamError(`上游 MCP 响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 限制`, 502, 'MCP_RESPONSE_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    res.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    res.on('close', () => {
      if (settled) return;
      settled = true;
      reject(new McpUpstreamError('上游 MCP 连接意外中断', 502, 'MCP_UPSTREAM_CLOSED'));
    });
    res.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

/**
 * 增量读取 Streamable HTTP SSE 响应：一旦收到匹配 expectedId 的 JSON-RPC 帧就立即返回并断开流，
 * 避免上游保持 SSE 长连接开启导致请求一直等到超时（M4）。
 */
function readSseResponseIncremental(
  res: http.IncomingMessage,
  expectedId: number,
  maxBytes: number,
): Promise<JsonRpcResponseEnvelope> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let total = 0;
    let settled = false;
    let fallback: JsonRpcResponseEnvelope | null = null;

    const tryConsumeBlock = (block: string): JsonRpcResponseEnvelope | null => {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) return null;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') return null;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponseEnvelope;
        if (parsed && typeof parsed === 'object') {
          if (parsed.id === expectedId || String(parsed.id) === String(expectedId)) return parsed;
          if ('result' in parsed || 'error' in parsed) fallback = parsed;
        }
      } catch {
        // 忽略非 JSON 事件（例如心跳或注释）
      }
      return null;
    };

    const done = (envelope: JsonRpcResponseEnvelope) => {
      if (settled) return;
      settled = true;
      if (!res.complete && !res.readableEnded) res.destroy();
      resolve(envelope);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };

    res.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        fail(new McpUpstreamError(`上游 MCP 响应超过 ${Math.round(maxBytes / 1024 / 1024)}MB 限制`, 502, 'MCP_RESPONSE_TOO_LARGE'));
        return;
      }
      buffer += buf.toString('utf8');
      let sepIdx = buffer.search(/\r?\n\r?\n/);
      while (sepIdx >= 0) {
        const block = buffer.slice(0, sepIdx);
        const match = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(sepIdx + (match ? match[0].length : 2));
        const hit = tryConsumeBlock(block);
        if (hit) {
          done(hit);
          return;
        }
        sepIdx = buffer.search(/\r?\n\r?\n/);
      }
    });
    res.on('end', () => {
      if (settled) return;
      if (buffer.trim()) {
        const hit = tryConsumeBlock(buffer);
        if (hit) {
          settled = true;
          resolve(hit);
          return;
        }
      }
      if (fallback) {
        settled = true;
        resolve(fallback);
        return;
      }
      settled = true;
      reject(new McpUpstreamError('上游 MCP SSE 流未返回有效 JSON-RPC 响应', 502));
    });
    res.on('close', () => {
      if (settled) return;
      settled = true;
      reject(new McpUpstreamError('上游 MCP 连接意外中断', 502, 'MCP_UPSTREAM_CLOSED'));
    });
    res.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

/**
 * 解析 Streamable HTTP 的 JSON 或 text/event-stream 响应，提取对应 JSON-RPC id 的响应信封。
 * 兼容：
 * - 直接返回 application/json（单对象或批量数组）
 * - 返回 text/event-stream（多条 event/data 帧，其中可能混入通知帧，按 id 精确匹配）
 */
export function parseMcpHttpResponse(
  contentType: string,
  rawBody: string,
  expectedId: number,
): JsonRpcResponseEnvelope {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/event-stream')) {
    const events = rawBody.split(/\r?\n\r?\n/);
    let fallback: JsonRpcResponseEnvelope | null = null;
    for (const block of events) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponseEnvelope;
        if (parsed && typeof parsed === 'object') {
          if (parsed.id === expectedId || String(parsed.id) === String(expectedId)) return parsed;
          if ('result' in parsed || 'error' in parsed) fallback = parsed;
        }
      } catch {
        // 忽略非 JSON 事件（例如心跳或注释）
      }
    }
    if (fallback) return fallback;
    throw new McpUpstreamError('上游 MCP SSE 流未返回有效 JSON-RPC 响应', 502);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new McpUpstreamError('上游 MCP 返回了非 JSON 响应', 502);
  }
  if (Array.isArray(parsed)) {
    const match = parsed.find((m) => m && typeof m === 'object' && (m as JsonRpcResponseEnvelope).id === expectedId);
    if (match) return match as JsonRpcResponseEnvelope;
    throw new McpUpstreamError('上游 MCP 批量响应中缺少对应请求的结果', 502);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new McpUpstreamError('上游 MCP 响应格式无效', 502);
  }
  return parsed as JsonRpcResponseEnvelope;
}

/**
 * 服务端 Streamable HTTP MCP 客户端。
 *
 * 直接基于 mcp-gateway/upstream.ts 的 requestUpstream 发起请求，从而 100% 复用：
 * - 不跟随 3xx 重定向（防 SSRF 重定向绕过）
 * - TCP KeepAlive（防长耗时调用被中间 NAT 掐断）
 * - 无 undici 5 分钟硬超时限制（完全由 AbortSignal 管控）
 * - 响应体大小上限与脱敏错误（不把上游真实 URL 与凭证回给调用方）
 */
@Injectable()
export class McpUpstreamClient {
  private readonly logger = new Logger(McpUpstreamClient.name);

  private async sendRpc(
    target: UpstreamTarget,
    body: Record<string, unknown>,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<{ status: number; sessionId?: string; envelope?: JsonRpcResponseEnvelope }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
      ...target.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    };
    try {
      const res = await requestUpstream(target.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const status = res.statusCode ?? 0;
      const nextSession =
        typeof res.headers['mcp-session-id'] === 'string'
          ? res.headers['mcp-session-id']
          : sessionId;

      if (status >= 300 && status < 400) {
        res.destroy();
        throw new McpUpstreamError('上游 MCP 服务返回重定向，平台出于安全策略拒绝跟随', 502, 'MCP_UPSTREAM_REDIRECT');
      }
      if (status === 202 || status === 204) {
        await drainResponse(res);
        return { status, sessionId: nextSession };
      }

      const id = typeof body.id === 'number' ? body.id : 0;
      const contentType = String(res.headers['content-type'] ?? 'application/json');

      if (status < 200 || status >= 300) {
        res.destroy();
        if (status === 401 || status === 403) {
          throw new McpUpstreamError('上游 MCP 鉴权失败，请联系配置负责人检查凭证', status, 'MCP_UPSTREAM_AUTH_FAILED');
        }
        throw new McpUpstreamError(`上游 MCP 服务返回 HTTP ${status}`, status >= 500 ? 502 : status);
      }

      if (contentType.toLowerCase().includes('text/event-stream')) {
        const envelope = await readSseResponseIncremental(res, id, MAX_RESPONSE_BYTES);
        return { status, sessionId: nextSession, envelope };
      }

      const raw = await readBodyLimited(res, MAX_RESPONSE_BYTES);
      if (!raw.trim()) return { status, sessionId: nextSession };
      const envelope = parseMcpHttpResponse(contentType, raw, id);
      return { status, sessionId: nextSession, envelope };
    } catch (err) {
      if (err instanceof McpUpstreamError || err instanceof UpstreamRejected) throw err;
      if (controller.signal.aborted) {
        throw new McpUpstreamError(`调用上游 MCP 超时（${Math.round(timeoutMs / 1000)} 秒）`, 504, 'MCP_UPSTREAM_TIMEOUT');
      }
      const e = err as { code?: unknown; message?: unknown };
      this.logger.warn(
        `MCP 上游请求异常 method=${String(body.method ?? '-')} code=${String(e?.code ?? '-')} msg=${String(e?.message ?? err).slice(0, 200)}`,
      );
      throw new McpUpstreamError('无法连接到上游 MCP 服务，请稍后重试或联系配置负责人', 502, 'MCP_UPSTREAM_UNREACHABLE');
    } finally {
      clearTimeout(timer);
    }
  }

  private async closeSession(target: UpstreamTarget, sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const res = await requestUpstream(target.url, {
        method: 'DELETE',
        headers: {
          ...target.headers,
          'mcp-session-id': sessionId,
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
        },
        signal: controller.signal,
      });
      await drainResponse(res);
    } catch {
      // 会话清理失败不影响主流程
    } finally {
      clearTimeout(timer);
    }
  }

  private async withSession<T>(
    target: UpstreamTarget,
    timeoutMs: number,
    fn: (sessionId: string | undefined, nextId: () => number) => Promise<T>,
  ): Promise<T> {
    let seq = 1;
    const nextId = () => seq++;
    const init = await this.sendRpc(
      target,
      {
        jsonrpc: '2.0',
        id: nextId(),
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'easy-agent-team-hub', version: '1.0.0' },
        },
      },
      undefined,
      Math.min(timeoutMs, 30_000),
    );
    if (init.envelope?.error) {
      throw new McpUpstreamError('上游 MCP 初始化失败，请联系配置负责人检查服务状态', 502);
    }
    const sessionId = init.sessionId;
    try {
      // notifications/initialized：无状态服务端可能直接忽略或返回 202，失败不阻断
      await this.sendRpc(
        target,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        sessionId,
        Math.min(timeoutMs, 10_000),
      ).catch(() => undefined);
      return await fn(sessionId, nextId);
    } finally {
      void this.closeSession(target, sessionId);
    }
  }

  async listTools(target: UpstreamTarget, timeoutMs = 30_000): Promise<DiscoveredMcpTool[]> {
    return this.withSession(target, timeoutMs, async (sessionId, nextId) => {
      const tools: DiscoveredMcpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const res = await this.sendRpc(
          target,
          {
            jsonrpc: '2.0',
            id: nextId(),
            method: 'tools/list',
            params: cursor ? { cursor } : {},
          },
          sessionId,
          timeoutMs,
        );
        if (res.envelope?.error) {
          throw new McpUpstreamError('拉取上游 MCP 工具目录失败，请联系配置负责人检查服务状态', 502);
        }
        const result = (res.envelope?.result ?? {}) as {
          tools?: Array<Record<string, unknown>>;
          nextCursor?: unknown;
        };
        const batch = Array.isArray(result.tools) ? result.tools : [];
        for (const t of batch) {
          if (typeof t.name !== 'string' || !t.name.trim()) continue;
          tools.push({
            name: t.name.trim(),
            description: typeof t.description === 'string' ? t.description : '',
            inputSchema:
              t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
                ? (t.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
            outputSchema:
              t.outputSchema && typeof t.outputSchema === 'object' && !Array.isArray(t.outputSchema)
                ? (t.outputSchema as Record<string, unknown>)
                : null,
            annotations:
              t.annotations && typeof t.annotations === 'object' && !Array.isArray(t.annotations)
                ? (t.annotations as McpToolAnnotations)
                : {},
          });
        }
        if (typeof result.nextCursor === 'string' && result.nextCursor) {
          cursor = result.nextCursor;
        } else {
          break;
        }
      }
      return tools;
    });
  }

  async callTool(
    target: UpstreamTarget,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<UpstreamCallToolOutput> {
    return this.withSession(target, timeoutMs, async (sessionId, nextId) => {
      const res = await this.sendRpc(
        target,
        {
          jsonrpc: '2.0',
          id: nextId(),
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        },
        sessionId,
        timeoutMs,
      );
      if (res.envelope?.error) {
        return {
          content: [{ type: 'text', text: res.envelope.error.message ?? '上游工具返回协议错误' }],
          isError: true,
          httpStatus: res.status,
        };
      }
      const result = (res.envelope?.result ?? {}) as {
        content?: unknown;
        structuredContent?: unknown;
        isError?: unknown;
      };
      const content = Array.isArray(result.content)
        ? (result.content as Array<Record<string, unknown>>)
        : [];
      const structuredContent =
        result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)
          ? (result.structuredContent as Record<string, unknown>)
          : undefined;
      return {
        content,
        ...(structuredContent ? { structuredContent } : {}),
        isError: result.isError === true,
        httpStatus: res.status,
      };
    });
  }
}
