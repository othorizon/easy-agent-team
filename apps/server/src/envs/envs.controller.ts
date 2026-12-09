import { RequestsService } from '../requests/requests.service';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  accessRequestHistoryQuerySchema,
  createAccessRequestSchema,
  createEnvironmentSchema,
  createGrantSchema,
  decideAccessRequestSchema,
  envListQuerySchema,
  importVariablesSchema,
  pullValuesRequestSchema,
  updateEnvironmentSchema,
  upsertVariableSchema,
  type AccessRequestHistoryQuery,
  type CreateAccessRequest,
  type CreateEnvironmentRequest,
  type CreateGrantRequest,
  type DecideAccessRequest,
  type EnvListQuery,
  type ImportVariablesRequest,
  type PullValuesRequest,
  type UpdateEnvironmentRequest,
  type UpsertVariableRequest,
} from '@eat/shared';
import { CurrentUser, WebOnly, type AuthUser } from '../auth/auth.decorators';
import { ZodValidationPipe } from '../common/zod.pipe';
import { AccessRequestsService } from './access-requests.service';
import { EnvsService } from './envs.service';

@Controller('api')
export class EnvsController {
  constructor(
    private readonly envs: EnvsService,
    private readonly accessRequests: AccessRequestsService,
    private readonly requests: RequestsService,
  ) {}

  // ---------- 环境 ----------

  /** 清单：分页信封 + 关键词 / 来源筛选（决策 39） */
  @Get('envs')
  listEnvironments(@Query(new ZodValidationPipe(envListQuerySchema)) query: EnvListQuery, @CurrentUser() user: AuthUser) {
    return this.envs.listEnvironments(user, query);
  }

  @Get('envs/:slug')
  getEnvironment(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.envs.getEnvironment(user, slug);
  }

  @Post('envs')
  createEnvironment(
    @Body(new ZodValidationPipe(createEnvironmentSchema)) body: CreateEnvironmentRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.envs.createEnvironment(user, body);
  }

  @Patch('envs/:slug')
  updateEnvironment(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(updateEnvironmentSchema)) body: UpdateEnvironmentRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.envs.updateEnvironment(user, slug, body);
  }

  @Delete('envs/:slug')
  deleteEnvironment(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.envs.deleteEnvironment(user, slug);
  }

  // ---------- 变量 ----------

  /** 全量清单（跨环境，不含值），供 CLI / MCP 认路 */
  @Get('catalog')
  catalog(@CurrentUser() user: AuthUser) {
    return this.envs.catalog(user);
  }

  @Get('envs/:slug/variables')
  listVariables(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.envs.listVariables(user, slug);
  }

  @Post('envs/:slug/variables')
  upsertVariable(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(upsertVariableSchema)) body: UpsertVariableRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.envs.upsertVariable(user, slug, body);
  }

  /** 批量导入（`eat env push`）：默认只增改，prune 时删掉没提供的 key；只回 key 级差异 */
  @Post('envs/:slug/variables/import')
  importVariables(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(importVariablesSchema)) body: ImportVariablesRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.envs.importVariables(user, slug, body);
  }

  @Delete('envs/:slug/variables/:key')
  deleteVariable(@Param('slug') slug: string, @Param('key') key: string, @CurrentUser() user: AuthUser) {
    return this.envs.deleteVariable(user, slug, key);
  }

  /** 拉取变量值（敏感读取，审计落库） */
  @Post('envs/:slug/values')
  pullValues(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(pullValuesRequestSchema)) body: PullValuesRequest,
    @CurrentUser() user: AuthUser,
    @Req() req: FastifyRequest,
  ) {
    return this.envs.pullValues(user, slug, body.keys, req.ip);
  }

  // ---------- 授权 ----------

  @Get('envs/:slug/grants')
  listGrants(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.envs.listGrants(user, slug);
  }

  @Post('envs/:slug/grants')
  @WebOnly()
  createGrant(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(createGrantSchema)) body: CreateGrantRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.envs.createGrant(user, slug, body);
  }

  @Delete('grants/:id')
  revokeGrant(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.envs.revokeGrant(user, id);
  }

  // ---------- 权限申请 ----------

  @Post('access-requests')
  createAccessRequest(
    @Body(new ZodValidationPipe(createAccessRequestSchema)) body: CreateAccessRequest,
    @CurrentUser() user: AuthUser,
  ) {
    return this.accessRequests.create(user, body);
  }

  @Get('access-requests/mine')
  myAccessRequests(@CurrentUser() user: AuthUser) {
    return this.accessRequests.listMine(user);
  }

  @Get('access-requests/inbox')
  inbox(@CurrentUser() user: AuthUser) {
    return this.accessRequests.listInbox(user);
  }

  /** 历史审批：我审批范围内已处理的申请，分页 + 按结果筛选（决策 45） */
  @Get('access-requests/history')
  history(
    @Query(new ZodValidationPipe(accessRequestHistoryQuerySchema)) query: AccessRequestHistoryQuery,
    @CurrentUser() user: AuthUser,
  ) {
    return this.accessRequests.listHistory(user, query);
  }

  @Get('access-requests/:id')
  getAccessRequest(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.accessRequests.get(user, id);
  }

  @Post('access-requests/:id/decision')
  @WebOnly()
  async decide(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decideAccessRequestSchema)) body: DecideAccessRequest,
    @CurrentUser() user: AuthUser,
  ) {
    await this.requests.decideSource(user, 'env', id, body);
    return this.accessRequests.get(user,id);
  }
}
