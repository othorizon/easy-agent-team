import { Module } from '@nestjs/common';
import { EnvsModule } from '../envs/envs.module';
import { McpSubscriptionsModule } from '../mcp-configs/mcp-subscriptions.module';
import { McpGatewayModule } from '../mcp-gateway/mcp-gateway.module';
import { McpCatalogService } from './mcp-catalog.service';
import { McpHubController } from './mcp-hub.controller';
import { McpHubService } from './mcp-hub.service';
import { McpUpstreamClient } from './mcp-upstream.client';

@Module({
  imports: [EnvsModule, McpSubscriptionsModule, McpGatewayModule],
  controllers: [McpHubController],
  providers: [McpUpstreamClient, McpCatalogService, McpHubService],
  exports: [McpCatalogService, McpHubService],
})
export class McpHubModule {}
