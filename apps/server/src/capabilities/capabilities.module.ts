import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { McpSubscriptionsModule } from '../mcp-configs/mcp-subscriptions.module';
import { CapabilitiesController } from './capabilities.controller';
import { CapabilitiesService } from './capabilities.service';

@Module({
  imports: [AiModule, McpSubscriptionsModule],
  controllers: [CapabilitiesController],
  providers: [CapabilitiesService],
  exports: [CapabilitiesService],
})
export class CapabilitiesModule {}
