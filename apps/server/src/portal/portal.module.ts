import {
  Body,
  Inject,
  Put,
  Controller,
  Get,
  Header,
  Module,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { z } from 'zod';
import { portalInputSchema, type PortalInput } from '@eat/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CurrentUser, Roles, type AuthUser } from '../auth/auth.decorators';
import { ZodValidationPipe } from '../common/zod.pipe';
import { PortalService } from './portal.service';
import { PortalIdentity } from './oidc.service';
import { SkillsModule } from '../skills/skills.module';
import { SkillsService } from '../skills/skills.service';
import { portalSkill } from './login-skill';
import { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import { portalEnabled, settingsInfo, saveSettings, settingsSchema } from './connection';

@Controller()
class PortalController {
  constructor(
    private portal: PortalService,
    private identity: PortalIdentity,
    private skills: SkillsService,
    @Inject(PG_POOL) private pool: Pool,
  ) {}

  @Roles('admin')
  @Get('api/admin/portal/settings')
  settings() {
    return settingsInfo(this.pool);
  }

  @Roles('admin')
  @Put('api/admin/portal/settings')
  saveSettings(@Body(new ZodValidationPipe(settingsSchema)) input: z.infer<typeof settingsSchema>) {
    return saveSettings(this.pool, input);
  }

  @Roles('admin')
  @Post('api/admin/portal/login-skill')
  addSkill(@CurrentUser() user: AuthUser) {
    return this.skills.push(user, portalSkill, true);
  }

  @Get('api/portal/status')
  status() {
    return { enabled: portalEnabled() };
  }

  @Get('api/portal/apps')
  list(@CurrentUser() user: AuthUser) {
    return this.portal.list(user);
  }

  @Post('api/portal/apps')
  create(@CurrentUser() user: AuthUser, @Body(new ZodValidationPipe(portalInputSchema)) input: PortalInput) {
    return this.portal.save(user, input);
  }

  @Patch('api/portal/apps/:id')
  edit(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(portalInputSchema)) input: PortalInput,
  ) {
    return this.portal.save(user, input, id);
  }

  @Post('api/portal/apps/:id/apply')
  apply(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(z.object({ reason: z.string().trim().max(1000) }))) input: { reason: string },
  ) {
    return this.portal.apply(user, id, input.reason);
  }

  @Post('api/portal/apps/:id/transfer')
  @Roles('admin')
  transfer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(z.object({ ownerId: z.uuid() }))) input: { ownerId: string },
  ) {
    return this.portal.transfer(user, id, input.ownerId);
  }

  @Get('api/portal/apps/:id/credentials')
  @Header('Cache-Control', 'no-store')
  credentials(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.portal.credentials(user, id);
  }

  @Post('portal/authorize/:uid')
  @Header('Cache-Control', 'no-store')
  complete(
    @CurrentUser() user: AuthUser,
    @Param('uid') uid: string,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.identity.complete(uid, user, req, reply);
  }
}

@Module({
  imports: [SkillsModule],
  controllers: [PortalController],
  providers: [PortalService, PortalIdentity],
})
export class PortalModule {}
