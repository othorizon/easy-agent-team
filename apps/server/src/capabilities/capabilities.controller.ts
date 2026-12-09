import { Controller, Get, Query } from '@nestjs/common';
import { capabilitySearchQuerySchema, type CapabilitySearchQuery } from '@eat/shared';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { ZodValidationPipe } from '../common/zod.pipe';
import { CapabilitiesService } from './capabilities.service';

@Controller('api/capabilities')
export class CapabilitiesController {
  constructor(private readonly capabilities: CapabilitiesService) {}

  @Get('search')
  search(
    @Query(new ZodValidationPipe(capabilitySearchQuerySchema)) query: CapabilitySearchQuery,
    @CurrentUser() user: AuthUser,
  ) {
    return this.capabilities.search(user, query);
  }
}
