import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { AuthUser, IS_PUBLIC_KEY, ROLES_KEY, ALLOW_INCOMPLETE_PROFILE, WEB_ONLY_KEY } from './auth.decorators';
import { AuthService } from './auth.service';
import { AccountService } from './account.service';

/** 全局 Bearer Token 鉴权 + 角色检查（Token 解析逻辑在 AuthService.authenticate，与 HTTP MCP 端点共用） */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly account: AccountService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<FastifyRequest & { authUser?: AuthUser }>();
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      throw new UnauthorizedException({ error: 'UNAUTHORIZED', message: '缺少访问令牌，请先登录' });
    }

    const user = await this.auth.authenticate(token);
    if (!user) {
      throw new UnauthorizedException({ error: 'UNAUTHORIZED', message: '令牌无效或已过期，请重新登录' });
    }
    request.authUser = user;

    const roles = this.reflector.getAllAndOverride<Array<'admin' | 'member'>>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (roles && roles.length > 0 && !roles.includes(user.role)) {
      throw new ForbiddenException({ error: 'FORBIDDEN', message: '需要管理员权限' });
    }
    const webOnly = this.reflector.getAllAndOverride<boolean>(WEB_ONLY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (webOnly && user.tokenKind !== 'web') {
      throw new ForbiddenException({
        error: 'WEB_ONLY',
        message: '该操作仅支持在 Web 控制台或飞书审批卡片中完成，不允许通过 CLI / API Key 执行',
      });
    }
    const allowIncomplete = this.reflector.getAllAndOverride<boolean>(ALLOW_INCOMPLETE_PROFILE, [
      context.getHandler(), context.getClass(),
    ]);
    if (user.role !== 'admin' && user.tokenKind === 'web' && !allowIncomplete) {
      if ((await this.account.onboarding(user)).required) {
        throw new ForbiddenException({
          error: 'PROFILE_INCOMPLETE', message: '请先完成个人简介和通知配置', redirect: '/complete-profile',
        });
      }
    }
    return true;
  }
}
