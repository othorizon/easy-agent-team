import { OssModule } from '../oss/oss.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CapabilitiesModule } from '../capabilities/capabilities.module';
import { DbsModule } from '../dbs/dbs.module';
import { DeployModule } from '../deploy/deploy.module';
import { EnvsModule } from '../envs/envs.module';
import { HelpModule } from '../help/help.module';
import { McpConfigsModule } from '../mcp-configs/mcp-configs.module';
import { McpHubModule } from '../mcp-hub/mcp-hub.module';
import { SitesModule } from '../sites/sites.module';
import { SkillsModule } from '../skills/skills.module';
import { McpServerController } from './mcp-server.controller';
import { McpServerService } from './mcp-server.service';
import { McpToolsService } from './mcp-tools.service';

/** 平台自身能力的 MCP 端点（决策 55）：工具实现直接复用各业务 Service */
@Module({
  imports: [
    AuthModule,
    CapabilitiesModule,
    EnvsModule,
    HelpModule,
    DeployModule,
    DbsModule,
    SitesModule,
    OssModule,
    McpConfigsModule,
    McpHubModule,
    SkillsModule,
  ],
  controllers: [McpServerController],
  providers: [McpServerService, McpToolsService],
})
export class McpServerModule {}
