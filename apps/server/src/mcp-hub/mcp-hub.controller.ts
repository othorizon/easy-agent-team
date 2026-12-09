import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  batchCallMcpToolsRequestSchema,
  callMcpToolRequestSchema,
  toggleMcpToolSchema,
  type BatchCallMcpToolsRequest,
  type CallMcpToolRequest,
  type ToggleMcpToolRequest,
} from '@eat/shared';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { ZodValidationPipe } from '../common/zod.pipe';
import { McpCatalogService } from './mcp-catalog.service';
import { McpHubService } from './mcp-hub.service';

@Controller('api')
export class McpHubController {
  constructor(
    private readonly hub: McpHubService,
    private readonly catalog: McpCatalogService,
  ) {}

  @Get('mcp-hub/servers')
  servers(@CurrentUser() user: AuthUser) {
    return this.hub.listServers(user);
  }

  @Get('mcp-hub/servers/:slug/tools')
  tools(
    @Param('slug') slug: string,
    @Query('refresh') refresh: string | undefined,
    @Query('all') all: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.hub.listTools(user, slug, {
      refresh: refresh === '1' || refresh === 'true',
      includeDisabled: all === '1' || all === 'true',
    });
  }

  @Get('mcp-hub/servers/:slug/tools/:toolName')
  schema(
    @Param('slug') slug: string,
    @Param('toolName') toolName: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.hub.getToolSchema(user, slug, toolName);
  }

  @Post('mcp-hub/call')
  call(
    @Body(new ZodValidationPipe(callMcpToolRequestSchema)) body: CallMcpToolRequest,
    @CurrentUser() user: AuthUser,
    @Req() req: FastifyRequest,
  ) {
    const client = String(req.headers['x-eat-client'] ?? '');
    const entry = client.startsWith('eat-mcp/') || user.tokenKind === 'apikey' ? 'mcp' : 'cli';
    return this.hub.callTool(user, body, entry, req.ip);
  }

  @Post('mcp-hub/batch')
  batch(
    @Body(new ZodValidationPipe(batchCallMcpToolsRequestSchema)) body: BatchCallMcpToolsRequest,
    @CurrentUser() user: AuthUser,
    @Req() req: FastifyRequest,
  ) {
    const client = String(req.headers['x-eat-client'] ?? '');
    const entry = client.startsWith('eat-mcp/') || user.tokenKind === 'apikey' ? 'mcp' : 'cli';
    return this.hub.batchCall(user, body, entry, req.ip);
  }

  @Post('mcp-configs/:slug/sync-tools')
  syncTools(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.catalog.syncBySlug(user, slug);
  }

  @Patch('mcp-configs/:slug/tools/:toolName')
  toggleTool(
    @Param('slug') slug: string,
    @Param('toolName') toolName: string,
    @Body(new ZodValidationPipe(toggleMcpToolSchema)) body: ToggleMcpToolRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.catalog.toggleTool(user, slug, toolName, body.enabled);
  }
}
