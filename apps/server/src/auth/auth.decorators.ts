import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';
/** 标记无需登录的端点 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
export const ALLOW_INCOMPLETE_PROFILE = 'allowIncompleteProfile';
export const AllowIncompleteProfile = () => SetMetadata(ALLOW_INCOMPLETE_PROFILE, true);

export const ROLES_KEY = 'roles';
/** 标记仅特定平台角色可访问的端点 */
export const Roles = (...roles: Array<'admin' | 'member'>) => SetMetadata(ROLES_KEY, roles);

export const WEB_ONLY_KEY = 'webOnly';
/** 仅允许 Web 登录会话调用（禁止 CLI Token / API Key，防 Agent 越过审批或修改安全开关） */
export const WebOnly = () => SetMetadata(WEB_ONLY_KEY, true);

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member';
  tokenId: string;
  tokenKind?: 'web' | 'cli' | 'apikey';
  /** 开启后，CLI / MCP 申请本人原本已有权限的资源时需本人在网页或飞书确认 */
  requireCliSelfConfirm?: boolean;
}

/** 当前调用是否命中「CLI / MCP 申请本人已有权限资源时需本人确认」安全开关 */
export function needsSelfConfirm(user: AuthUser): boolean {
  return user.tokenKind !== 'web' && !!user.requireCliSelfConfirm;
}

/** 从请求中取当前登录用户（由 AuthGuard 注入） */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().authUser as AuthUser;
});
