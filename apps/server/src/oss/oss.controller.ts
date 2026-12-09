import { OssMigrationService } from './oss-migration.service';
import { RequestsService } from '../requests/requests.service';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Header,
} from '@nestjs/common';
import {
  executeOssMigrationSchema,
  type ExecuteOssMigration,
  requestOssSpaceSchema,
  updateOssSpaceSchema,
  updateOssSettingsSchema,
  ossPublicReadSchema,
  ossRejectSchema,
  type RequestOssSpace,
  type UpdateOssSpace,
  type UpdateOssSettings,
} from '@eat/shared';
import { CurrentUser, Roles, WebOnly, type AuthUser } from '../auth/auth.decorators';
import { ZodValidationPipe } from '../common/zod.pipe';
import { AuditService } from '../audit/audit.service';
import { OssService } from './oss.service';
import { OssMigrationPreviewService } from './oss-migration-preview.service';

@Controller('api/oss')
export class OssController {
  constructor(private readonly oss: OssService,private readonly requests:RequestsService) {}
  @Get('capability') capability() {
    return this.oss.capability();
  }
  @Get('spaces') list(@CurrentUser() u: AuthUser, @Query('all') all?: string) {
    return this.oss.list(u, all === 'true');
  }
  @Post('spaces') request(
    @CurrentUser() u: AuthUser,
    @Body(new ZodValidationPipe(requestOssSpaceSchema)) body: RequestOssSpace,
  ) {
    return this.oss.request(u, body);
  }
  @Get('spaces/:id') get(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.oss.get(u, id);
  }
  @Patch('spaces/:id') update(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateOssSpaceSchema)) body: UpdateOssSpace,
  ) {
    return this.oss.update(u, id, body);
  }
  @Put('spaces/:id/public-read') publicRead(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(ossPublicReadSchema))
    body: { enabled: boolean },
  ) {
    return this.oss.publicRead(u, id, body.enabled);
  }
  @Post('spaces/:id/approve') @Roles('admin') @WebOnly() async approve(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.requests.decideSource(u,'oss',id,{decision:'approved'});
    return this.oss.get(u,id);
  }
  @Post('spaces/:id/reject') @Roles('admin') @WebOnly() async reject(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(ossRejectSchema)) body: { reason: string },
  ) {
    await this.requests.decideSource(u,'oss',id,{decision:'rejected',reason:body.reason});
    return this.oss.get(u,id);
  }
  @Post('spaces/:id/revoke') @Roles('admin') revoke(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.oss.decide(u, id, 'revoke');
  }
  @Post('spaces/:id/retry') @Roles('admin') retry(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.oss.decide(u, id, 'retry');
  }
  @Get('me/account') account(@CurrentUser() u: AuthUser) {
    return this.oss.accountInfo(u);
  }
  @Post('me/credentials') @Header('Cache-Control', 'no-store') credentials(
    @CurrentUser() u: AuthUser,
  ) {
    return this.oss.credentials(u);
  }
  @Post('me/credentials/reset') reset(@CurrentUser() u: AuthUser) {
    return this.oss.resetCredentials(u);
  }
  @Get('operations/:id') operation(
    @CurrentUser() u: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.oss.operation(u, id);
  }
}

@Controller('api/admin/oss-settings')
@Roles('admin')
export class OssSettingsController {
  constructor(
    private readonly oss: OssService,
    private readonly audit: AuditService,
    private readonly migrationPreview: OssMigrationPreviewService,
    private readonly migration: OssMigrationService,
  ) {}
  @Get() get() {
    return this.oss.store.info();
  }
  @Put() async save(
    @CurrentUser() u: AuthUser,
    @Body(new ZodValidationPipe(updateOssSettingsSchema))
    body: UpdateOssSettings,
  ) {
    const result = await this.oss.store.save(body);
    await this.audit.record({
      actorId: u.id,
      action: 'oss_settings.saved',
      targetType: 'oss_setting',
      targetId: '1',
    });
    return result;
  }
  @Get('migration-preview') @Header('Cache-Control', 'no-store') preview() {
    return this.migrationPreview.preview();
  }
  @Get('migration') @Header('Cache-Control', 'no-store') migrationStatus() { return this.migration.status(); }
  @Post('migration') migrate(@CurrentUser() u: AuthUser, @Body(new ZodValidationPipe(executeOssMigrationSchema)) body: ExecuteOssMigration) {
    return this.migration.execute(u, body);
  }
  @Get('domains') domains() {
    return this.oss.store.domains();
  }
  @Post('enable') enable(@CurrentUser() u: AuthUser) {
    return this.oss.setup(u);
  }
  @Post('disable') disable(@CurrentUser() u: AuthUser) {
    return this.oss.disable(u);
  }
}
