import {
  Database,
  HardDrive,
  Download,
  Files,
  KeyRound,
  LayoutGrid,
  LifeBuoy,
  LogOut,
  Menu,
  MonitorSmartphone,
  Network,
  Plug,
  Rocket,
  Settings,
  ShieldCheck,
  Sparkles,
  UserRound,
  Users,
} from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { OnboardingStatus, ApprovalRequestPage, AliyunAvailability } from '@eat/shared';
import { AliyunPage } from './pages/Aliyun';
import { AccountPage } from './pages/Account';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, clearSession, getStoredUser, getToken } from './api';
import { BrandLogo } from './components/brand-logo';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from './components/ui/sheet';
import { cn } from './lib/utils';
import { AuthorizedDevicesPage } from './pages/AuthorizedDevices';
import { DbAssignmentDetailPage } from './pages/DbAssignmentDetail';
import { OssPage, OssDetailPage } from './pages/Oss';
import { DbsPage } from './pages/Dbs';
import { DevicePage } from './pages/Device';
import { EnvDetailPage } from './pages/EnvDetail';
import { EnvsPage } from './pages/Envs';
import { HelpPage } from './pages/Help';
import { HelpDetailPage } from './pages/HelpDetail';
import { ReplyRedirectPage } from './pages/ReplyRedirect';
import { InstallPage } from './pages/Install';
import { LoginPage } from './pages/Login';
import { McpConfigsPage } from './pages/McpConfigs';
import { AppsPage } from './pages/Apps';
import { AppDetailPage } from './pages/AppDetail';
import { RequestsPage } from './pages/Requests';
import { RequestApprovePage } from './pages/RequestApprove';
import { SettingsPage } from './pages/Settings';
import { LlmGatewayPage } from './pages/LlmGateway';
import { SkillDetailPage } from './pages/SkillDetail';
import { SkillsPage } from './pages/Skills';
import { TemplatesPage } from './pages/Templates';
import { UsersPage } from './pages/Users';
import { FoliosPage, FolioDetailPage, FolioAuthorizePage } from './pages/Folios';
import { FolioCommentPanelPage, FolioCommentLoginPage } from './pages/FolioComments';

import { PortalPage, PortalAuthorizePage } from './pages/Portal';

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** 详情页路径前缀，用于高亮父级菜单 */
  match?: string[];
  count?: number;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: '能力分发',
    items: [
      { to: '/', label: '环境变量', icon: KeyRound, match: ['/envs'] },
      { to: '/skills', label: 'Skill', icon: Sparkles },
      { to: '/mcp-configs', label: 'MCP 配置', icon: Plug },
      { to: '/templates', label: '角色模板', icon: LayoutGrid },
    ],
  },
  {
    label: '协作',
    items: [
      { to: '/help', label: '求助', icon: LifeBuoy },
      { to: '/requests', label: '权限申请', icon: ShieldCheck },
    ],
  },
  {
    label: '资源',
    items: [
      { to: '/db', label: '数据库', icon: Database },
      { to: '/oss', label: 'OSS 对象存储', icon: HardDrive, match: ['/oss'] },
      { to: '/aliyun', label: '阿里云权限', icon: ShieldCheck },
      { to: '/llm-gateway', label: 'LLM API 网关', icon: Network },
      { to: '/apps', label: '应用', icon: Rocket },
      { to: '/portal', label: '门户', icon: LayoutGrid },
      { to: '/folios', label: 'Folio', icon: Files },
    ],
  },
  {
    label: '接入',
    items: [
      { to: '/install', label: '安装与接入', icon: Download },
      { to: '/device', label: '设备授权', icon: MonitorSmartphone },
    ],
  },
];

const ADMIN_GROUP: NavGroup = {
  label: '管理',
  items: [
    { to: '/users', label: '用户', icon: Users },
    { to: '/settings', label: '系统设置', icon: Settings },
  ],
};

function isActive(item: NavItem, pathname: string): boolean {
  if (item.to === '/') return pathname === '/' || (item.match ?? []).some((m) => pathname.startsWith(m));
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

function Brand() {
  return (
    <Link to="/" aria-label="EAT 首页" className="flex items-center rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <BrandLogo className="h-9 w-auto shrink-0" />
    </Link>
  );
}

function NavList({ groups, onNavigate }: { groups: NavGroup[]; onNavigate?: () => void }) {
  const { pathname } = useLocation();
  return (
    <nav className="flex flex-1 flex-col gap-5 overflow-y-auto px-3 py-4">
      {groups.map((group) => (
        <div key={group.label}>
          <div className="px-2 pb-1.5 text-[11px] font-medium tracking-wider text-muted-foreground/70">
            {group.label}
          </div>
          <div className="flex flex-col gap-0.5">
            {group.items.map((item) => {
              const active = isActive(item, pathname);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  onClick={onNavigate}
                  className={cn(
                    'flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    active
                      ? 'bg-primary/8 font-medium text-primary'
                      : 'text-foreground/70 hover:bg-accent hover:text-foreground',
                  )}
                >
                  <item.icon className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-muted-foreground')} />
                  {item.label}
                  {!!item.count && <Badge variant="secondary" className="ml-auto px-1.5 text-xs">{item.count}</Badge>}
                </Link>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}

function UserMenu({ compact }: { compact?: boolean }) {
  const user = getStoredUser();
  const navigate = useNavigate();
  const initial = (user?.name ?? '?').slice(0, 1).toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {compact ? (
          <button
            aria-label="账号菜单"
            className="flex size-8 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            {initial}
          </button>
        ) : (
          <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">
              {initial}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                {user?.name}
                {user?.role === 'admin' && <Badge variant="secondary" className="px-1.5 text-[10px]">管理员</Badge>}
              </span>
              <span className="block truncate text-xs text-muted-foreground">{user?.email}</span>
            </span>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side={compact ? 'bottom' : 'top'} className="w-52">
        <DropdownMenuLabel>
          <div className="text-sm font-medium text-foreground">{user?.name}</div>
          <div className="truncate">{user?.email}</div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => navigate('/account')}>
          <UserRound />个人中心
        </DropdownMenuItem>
        <DropdownMenuItem
          destructive
          onSelect={() => {
            clearSession();
            navigate('/login');
          }}
        >
          <LogOut />
          退出登录
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const user = getStoredUser();
  const { pathname } = useLocation();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const approvalCount=useQuery({queryKey:['requests','nav-count'],queryFn:()=>api<ApprovalRequestPage>('GET','/api/requests?scope=inbox&pageSize=1'),refetchInterval:30000});
  const aliyun = useQuery({ queryKey: ['aliyun', 'status'], queryFn: () => api<AliyunAvailability>('GET', '/api/aliyun/status') });
  const portal = useQuery({ queryKey: ['portal', 'status'], queryFn: () => api<{enabled: boolean}>('GET', '/api/portal/status') });
  const groups: NavGroup[] = [...NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items
      .filter((item) => item.to !== '/portal' || portal.data?.enabled)
      .filter((item) => item.to !== '/aliyun' || aliyun.data?.available)
      .map((item) => item.to === '/requests' ? { ...item, count: approvalCount.data?.pendingCount } : item),
  })), {
    label: '管理',
    items: [
      { to: '/account', label: '个人中心', icon: UserRound },
      ...(user?.role === 'admin' ? ADMIN_GROUP.items : []),
    ],
  }];

  return (
    <div className="min-h-dvh">
      {/* 桌面侧边栏 */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-48 flex-col border-r bg-sidebar lg:flex">
        <div className="flex h-14 items-center border-b px-3">
          <Brand />
        </div>
        <NavList groups={groups} />
        <div className="border-t p-2">
          <UserMenu />
        </div>
      </aside>

      {/* 移动端顶栏 */}
      <header className="sticky top-0 z-30 flex h-13 items-center gap-1 border-b bg-background/90 px-3 backdrop-blur lg:hidden">
        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="打开导航">
              <Menu className="size-5" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" aria-describedby={undefined}>
            <div className="flex h-14 items-center border-b px-3">
              <SheetTitle asChild>
                <Brand />
              </SheetTitle>
            </div>
            <NavList groups={groups} onNavigate={() => setMobileNavOpen(false)} />
          </SheetContent>
        </Sheet>
        <div className="flex-1">
          <Brand />
        </div>
        <UserMenu compact />
      </header>

      {/* 内容区 */}
      <main className="lg:pl-48">
        <div className={cn(
          'mx-auto w-full px-4 py-6 sm:px-6 lg:py-8',
          pathname === '/folios' ? 'max-w-[1600px]' : pathname === '/settings' ? 'max-w-6xl' : 'max-w-5xl',
        )}>{children}</div>
      </main>
    </div>
  );
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const token = getToken();
  // 设备授权用于 CLI 登录，不受网站补全流程限制。
  const exempt = location.pathname === '/device';
  const status = useQuery({
    queryKey: ['onboarding', token, location.pathname],
    queryFn: () => api<OnboardingStatus>('GET', '/api/account/onboarding'),
    enabled: !!token && !exempt,
    staleTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: true, refetchInterval: 30_000,
  });
  if (!token) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  if (!exempt) {
    if (status.isError) return <div className="p-8 space-y-4"><p>账号状态加载失败：{status.error.message}</p><Button onClick={() => void status.refetch()}>重试</Button></div>;
    if (!status.data) return <p className="p-8 text-muted-foreground">正在检查账号状态…</p>;
    if (status.data.required) return <Navigate to={`/complete-profile?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  }
  return <Shell>{children}</Shell>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/redirect" element={<ReplyRedirectPage />} />
      <Route path="/complete-profile" element={<AccountPage completion />} />
      <Route path="/account" element={<RequireAuth><AccountPage /></RequireAuth>} />
      <Route path="/" element={<RequireAuth><EnvsPage /></RequireAuth>} />
      <Route path="/envs/:slug" element={<RequireAuth><EnvDetailPage /></RequireAuth>} />
      <Route path="/skills" element={<RequireAuth><SkillsPage /></RequireAuth>} />
      <Route path="/skills/:slug" element={<RequireAuth><SkillDetailPage /></RequireAuth>} />
      <Route path="/templates" element={<RequireAuth><TemplatesPage /></RequireAuth>} />
      {/* /mcp 留给平台自己的 MCP 端点（决策 55），控制台页面挪到 /mcp-configs */}
      <Route path="/mcp-configs" element={<RequireAuth><McpConfigsPage /></RequireAuth>} />
      <Route path="/db" element={<RequireAuth><DbsPage /></RequireAuth>} />
      <Route path="/oss" element={<RequireAuth><OssPage /></RequireAuth>} />
      <Route path="/aliyun" element={<RequireAuth><AliyunPage /></RequireAuth>} />
      <Route path="/oss/:id" element={<RequireAuth><OssDetailPage /></RequireAuth>} />
      <Route path="/db/:id" element={<RequireAuth><DbAssignmentDetailPage /></RequireAuth>} />
      <Route path="/apps" element={<RequireAuth><AppsPage /></RequireAuth>} />
      <Route path="/apps/:slug" element={<RequireAuth><AppDetailPage /></RequireAuth>} />
      <Route path="/portal" element={<RequireAuth><PortalPage /></RequireAuth>} />
      <Route path="/portal/authorize/:uid" element={<RequireAuth><PortalAuthorizePage /></RequireAuth>} />
      <Route path="/folios" element={<RequireAuth><FoliosPage /></RequireAuth>} />
      <Route path="/folios/authorize" element={<RequireAuth><FolioAuthorizePage /></RequireAuth>} />
      <Route path="/folios/:slug" element={<RequireAuth><FolioDetailPage /></RequireAuth>} />
      <Route path="/folio-comments/:slug" element={<FolioCommentPanelPage />} />
      <Route path="/folio-comment-login" element={<RequireAuth><FolioCommentLoginPage /></RequireAuth>} />
      <Route path="/requests" element={<RequireAuth><RequestsPage /></RequireAuth>} />
      <Route path="/requests/:id/approve" element={<RequireAuth><RequestApprovePage /></RequireAuth>} />
      <Route path="/help" element={<RequireAuth><HelpPage /></RequireAuth>} />
      <Route path="/help/:id" element={<RequireAuth><HelpDetailPage /></RequireAuth>} />
      <Route path="/settings" element={<RequireAuth><SettingsPage /></RequireAuth>} />
      <Route path="/llm-gateway" element={<RequireAuth><LlmGatewayPage /></RequireAuth>} />
      <Route path="/users" element={<RequireAuth><UsersPage /></RequireAuth>} />
      <Route path="/install" element={<RequireAuth><InstallPage /></RequireAuth>} />
      <Route path="/device" element={<RequireAuth><DevicePage /></RequireAuth>} />
      <Route path="/device/authorized" element={<RequireAuth><AuthorizedDevicesPage /></RequireAuth>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
