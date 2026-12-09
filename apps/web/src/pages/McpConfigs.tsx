import { Link } from 'react-router-dom';
import { ResourceRequests } from '../components/resource-requests';
import type {
  McpConfigInfo,
  McpGatewayCallList,
  McpGatewayUrl,
  McpHubServer,
  McpSubscriber,
  McpSubscriptionRequest,
  McpToolSummary,
  SubscribeMcpConfigResult,
  UpsertMcpConfigRequest,
} from '@eat/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ClipboardCheck, Link2, Plus, RefreshCw, Trash2, UserCog, Wrench, X } from 'lucide-react';
import { useState } from 'react';
import { upsertMcpConfigSchema } from '@eat/shared';
import { zodResolver } from '@hookform/resolvers/zod';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { api, ApiError, getStoredUser } from '../api';
import { CodeBlock, CopyButton, InlineCode } from '../components/code';
import { Combobox } from '../components/combobox';
import { Confirm } from '../components/confirm';
import { DataTable, type DataTableColumn } from '../components/data-table';
import { Empty } from '../components/empty';
import { Field } from '../components/form';
import { PageHeader } from '../components/page-header';
import { Segmented } from '../components/segmented';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Tip } from '../components/ui/tooltip';
import { Card, CardContent } from '../components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input, Textarea } from '../components/ui/input';
import { Switch } from '../components/ui/switch';
import { TableSkeleton } from '../components/ui/skeleton';
import { formatDateTime } from '../lib/format';
import { z } from '../lib/zod';

const REQUESTS_KEY = 'mcp-subscription-requests';

export function McpConfigsPage() {
  const queryClient = useQueryClient();
  const me = getStoredUser();
  const [editing, setEditing] = useState<McpConfigInfo | 'new' | null>(null);
  const [requesting, setRequesting] = useState<McpConfigInfo | null>(null);
  const [managing, setManaging] = useState<McpConfigInfo | null>(null);
  const [accessing, setAccessing] = useState<McpConfigInfo | null>(null);
  const [viewingTools, setViewingTools] = useState<McpConfigInfo | null>(null);
  const [viewingCalls, setViewingCalls] = useState(false);

  const configs = useQuery({ queryKey: ['mcp-configs'], queryFn: () => api<McpConfigInfo[]>('GET', '/api/mcp-configs') });
  const list = configs.data ?? [];
  /** 审批人 = 配置 Owner 或管理员；一个配置都不 Own 的普通成员看不到审批入口 */
  const canApprove = (c: McpConfigInfo) => c.ownerId === me?.id || me?.role === 'admin';
  const canApproveAny = me?.role === 'admin' || list.some((c) => c.ownerId === me?.id);

  const pending = useQuery({
    queryKey: [REQUESTS_KEY, 'pending'],
    queryFn: () => api<McpSubscriptionRequest[]>('GET', '/api/mcp-configs/subscription-requests?status=pending'),
    enabled: canApproveAny,
  });
  const pendingCount = pending.data?.length ?? 0;

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['mcp-configs'] });
    void queryClient.invalidateQueries({ queryKey: [REQUESTS_KEY] });
  };

  const upsert = useMutation({
    mutationFn: (v: UpsertMcpConfigRequest) => api('POST', '/api/mcp-configs', v),
    onSuccess: () => {
      toast.success('已保存');
      setEditing(null);
      invalidate();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '保存失败'),
  });

  const subscribe = useMutation({
    mutationFn: (v: { slug: string; reason: string }) =>
      api<SubscribeMcpConfigResult>('POST', `/api/mcp-configs/${v.slug}/subscribe`, { reason: v.reason }),
    onSuccess: (res) => {
      toast.success(res.status === 'approved' ? '已订阅，下次 eat sync 生效' : '申请已提交，等待审批');
      setRequesting(null);
      invalidate();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '操作失败'),
  });

  const unsubscribe = useMutation({
    mutationFn: (c: McpConfigInfo) => api('DELETE', `/api/mcp-configs/${c.slug}/subscribe`),
    onSuccess: () => invalidate(),
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '操作失败'),
  });

  const remove = useMutation({
    mutationFn: (slug: string) => api('DELETE', `/api/mcp-configs/${slug}`),
    onSuccess: () => {
      toast.success('已删除');
      invalidate();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '删除失败'),
  });

  const columns: DataTableColumn<McpConfigInfo>[] = [
    {
      id: 'config',
      header: '配置',
      cell: ({ row: { original: c } }) => (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <InlineCode>{c.slug}</InlineCode>
            <span className="font-medium">{c.name}</span>
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground md:hidden">{c.description}</div>
          {['pending', 'rejected'].includes(c.subscriptionStatus) && <ResourceRequests type="mcp" resourceId={c.id} />}
        </>
      ),
    },
    {
      accessorKey: 'description',
      header: '说明',
      meta: { hideBelow: 'md', cellClassName: 'max-w-xs truncate text-muted-foreground' },
    },
    {
      id: 'transport',
      header: '传输',
      meta: { className: 'w-18', hideBelow: 'sm' },
      cell: ({ row: { original: c } }) => (
        <div className="flex flex-col items-start gap-1">
          <Badge variant="secondary">{c.transport}</Badge>
          {c.gatewayEnabled && (
            <Tip content="平台代理到上游，成员拿到的是专属接入地址">
              <Badge variant="outline">经平台分发</Badge>
            </Tip>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'ownerName',
      header: '作者',
      meta: { className: 'w-24', cellClassName: 'whitespace-nowrap text-muted-foreground', hideBelow: 'lg' },
    },
    {
      id: 'visibility',
      header: '可见性',
      meta: { className: 'w-24', hideBelow: 'sm' },
      cell: ({ row: { original: c } }) =>
        c.visibility === 'private' ? (
          <Tip content="不出现在其他成员的清单里，只能由 Owner / 管理员分配">
            <Badge variant="outline">不公开</Badge>
          </Tip>
        ) : (
          <Tip content="全员可见，可自助申请订阅">
            <Badge>团队可见</Badge>
          </Tip>
        ),
    },
    {
      id: 'actions',
      header: '操作',
      // 窄屏不锁死宽度：操作按钮本来就会换行，锁了只会把配置名挤成一列一个字
      meta: { className: 'w-auto lg:w-80' },
      cell: ({ row: { original: c } }) => {
        const canManage = canApprove(c);
        return (
          <div className="flex flex-wrap items-center gap-1.5 lg:flex-nowrap">
            <SubscribeAction
              config={c}
              canApprove={canManage}
              pending={subscribe.isPending || unsubscribe.isPending}
              onSubscribe={() => subscribe.mutate({ slug: c.slug, reason: '' })}
              onRequest={() => setRequesting(c)}
              onUnsubscribe={() => unsubscribe.mutate(c)}
            />
            {c.transport === 'http' && (
              <Button size="sm" variant="outline" onClick={() => setViewingTools(c)}>
                <Wrench />
                工具{typeof c.toolCount === 'number' && c.toolCount > 0 ? ` (${c.toolCount})` : ''}
              </Button>
            )}
            {c.gatewayUrl && (
              <Button size="sm" variant="outline" onClick={() => setAccessing(c)}>
                <Link2 />
                接入地址
              </Button>
            )}
            {canManage && (
              <>
                <Button size="sm" variant="outline" onClick={() => setManaging(c)}>
                  订阅者
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEditing(c)}>
                  编辑
                </Button>
                <Confirm
                  title={`删除配置 ${c.slug}？`}
                  description="订阅者本地的该配置会在下次 sync 时移除。"
                  confirmText="删除"
                  onConfirm={() => remove.mutate(c.slug)}
                >
                  <Button size="sm" variant="outline-destructive">
                    删除
                  </Button>
                </Confirm>
              </>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="MCP 配置"
        description={
          <>
            团队共享的 MCP Server 配置，凭证写成引用 <InlineCode>{'${env:环境slug/KEY}'}</InlineCode>。订阅经审批通过后{' '}
            <InlineCode>eat sync</InlineCode> 落到本地：<b>经平台分发</b>的配置给你一条专属接入地址（看不到上游地址与凭证）；
            <b>直连</b>的配置按你的环境变量权限渲染（无权限的引用保留占位并提示申请）。
          </>
        }
        actions={
          <>
            {canApproveAny && (
              <>
                <Button variant="outline" onClick={() => setViewingCalls(true)}>
                  <Activity />
                  调用记录
                </Button>
                <Button variant="outline" asChild><Link to="/requests?type=mcp">
                  <ClipboardCheck />
                  订阅申请
                  {pendingCount > 0 && (
                    <span className="size-1.5 rounded-full bg-warning" role="img" aria-label={`${pendingCount} 条待审批`} />
                  )}
                </Link></Button>
              </>
            )}
            <Button onClick={() => setEditing('new')}>
              <Plus />
              新建配置
            </Button>
          </>
        }
      />
      <Card>
        <CardContent>
          <DataTable
            columns={columns}
            data={list}
            loading={configs.isLoading}
            getRowId={(c) => c.id}
            empty={<Empty text="还没有 MCP 配置" />}
          />
        </CardContent>
      </Card>

      {editing !== null && (
        <McpConfigDialog
          editing={editing}
          pending={upsert.isPending}
          onClose={() => setEditing(null)}
          onSubmit={(v) => upsert.mutate(v)}
        />
      )}
      {requesting && (
        <RequestSubscribeDialog
          config={requesting}
          pending={subscribe.isPending}
          onClose={() => setRequesting(null)}
          onSubmit={(reason) => subscribe.mutate({ slug: requesting.slug, reason })}
        />
      )}
      {managing && <SubscribersDialog config={managing} onClose={() => setManaging(null)} />}
      {accessing && <AccessUrlDialog config={accessing} onClose={() => setAccessing(null)} />}
      {viewingTools && (
        <ToolCatalogDialog
          config={viewingTools}
          canManage={canApprove(viewingTools)}
          onClose={() => setViewingTools(null)}
          onChanged={invalidate}
        />
      )}
      {viewingCalls && <GatewayCallsDialog onClose={() => setViewingCalls(false)} />}
    </div>
  );
}

/** 订阅按钮按关系分级：没订过 → 申请 / 待审批 → 撤回 / 已驳回 → 重新申请 / 已订阅 → 退订 */
function SubscribeAction({
  config,
  canApprove,
  pending,
  onSubscribe,
  onRequest,
  onUnsubscribe,
}: {
  config: McpConfigInfo;
  canApprove: boolean;
  pending: boolean;
  onSubscribe: () => void;
  onRequest: () => void;
  onUnsubscribe: () => void;
}) {
  if (config.subscriptionStatus === 'approved') {
    return (
      <Button size="sm" variant="outline" loading={pending} onClick={onUnsubscribe}>
        退订
      </Button>
    );
  }
  if (config.subscriptionStatus === 'pending') {
    return (
      <>
        <Badge variant="warning">待审批</Badge>
        <Button size="sm" variant="ghost" loading={pending} onClick={onUnsubscribe}>
          撤回
        </Button>
      </>
    );
  }
  if (config.subscriptionStatus === 'rejected') {
    return (
      <>
        <Badge variant="destructive">已驳回</Badge>
        <Button size="sm" variant="outline" loading={pending} onClick={onRequest}>
          重新申请
        </Button>
      </>
    );
  }
  // 自己能审批的配置不用绕一圈申请自己批自己
  return (
    <Button size="sm" loading={pending} onClick={canApprove ? onSubscribe : onRequest}>
      {canApprove ? '订阅' : '申请订阅'}
    </Button>
  );
}

function RequestSubscribeDialog({
  config,
  pending,
  onClose,
  onSubmit,
}: {
  config: McpConfigInfo;
  pending: boolean;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>申请订阅 {config.name}</DialogTitle>
          <DialogDescription>
            配置 Owner（{config.ownerName}）或管理员批准后，这个 MCP 会在你下次 <InlineCode>eat sync</InlineCode> 时落地。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <Field label="申请理由" htmlFor="mcp-reason" hint="选填，写清用途能让审批快一些">
            <Textarea
              id="mcp-reason"
              rows={3}
              placeholder="例如：接手内部工单系统的自动化，需要这个 MCP 查工单"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          <Button loading={pending} onClick={() => onSubmit(reason)} className="w-full">
            提交申请
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 我的专属接入地址：看一眼、复制走、疑似泄漏就换一条 */
function AccessUrlDialog({ config, onClose }: { config: McpConfigInfo; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState(config.gatewayUrl ?? '');

  const regenerate = useMutation({
    mutationFn: () => api<McpGatewayUrl>('POST', `/api/mcp-configs/${config.slug}/gateway-url/regenerate`),
    onSuccess: (res) => {
      setUrl(res.url);
      toast.success('已生成新地址，旧地址立即失效');
      void queryClient.invalidateQueries({ queryKey: ['mcp-configs'] });
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '生成失败'),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{config.name} 的接入地址</DialogTitle>
          <DialogDescription>
            只属于你的一条地址，直接填进 MCP 客户端即可——平台会代理到真正的服务并补上凭证。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-2">
            <CodeBlock className="min-w-0 flex-1 break-all">{url}</CodeBlock>
            <CopyButton text={url} />
          </div>
          <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm text-muted-foreground">
            <b className="text-foreground">这条地址等同于密钥。</b>
            别提交进仓库（尤其是项目里的 <InlineCode>.mcp.json</InlineCode>）、别贴进聊天或工单。
            退订后它立即失效；重新拿到权限会换成新的一条。
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">怀疑泄漏过？换一条，旧的立刻作废。</span>
            <Confirm
              title="重新生成接入地址？"
              description="旧地址会立即失效，所有已经配好这条地址的客户端都要改成新的。"
              confirmText="重新生成"
              onConfirm={() => regenerate.mutate()}
            >
              <Button variant="outline" size="sm" loading={regenerate.isPending}>
                <RefreshCw />
                重新生成
              </Button>
            </Confirm>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

type GatewayCallRow = McpGatewayCallList['items'][number];

const CALL_COLUMNS: DataTableColumn<GatewayCallRow>[] = [
  {
    id: 'createdAt',
    header: '时间',
    meta: { cellClassName: 'whitespace-nowrap text-muted-foreground' },
    cell: ({ row: { original: r } }) => formatDateTime(r.createdAt),
  },
  { accessorKey: 'userName', header: '成员', meta: { cellClassName: 'whitespace-nowrap' } },
  {
    id: 'config',
    header: '配置',
    meta: { hideBelow: 'sm' },
    cell: ({ row: { original: r } }) => <InlineCode>{r.configSlug}</InlineCode>,
  },
  {
    id: 'call',
    header: '调用',
    cell: ({ row: { original: r } }) => (
      <>
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-xs">{r.toolName ?? r.method ?? '—'}</span>
          {r.entry && (
            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
              {r.entry === 'cli' ? 'CLI' : r.entry === 'mcp' ? 'MCP' : '网关'}
            </Badge>
          )}
        </div>
        {r.toolName && <div className="text-xs text-muted-foreground">{r.method}</div>}
      </>
    ),
  },
  {
    id: 'duration',
    header: '耗时',
    meta: { className: 'w-20', cellClassName: 'whitespace-nowrap text-muted-foreground', hideBelow: 'md' },
    cell: ({ row: { original: r } }) => `${r.durationMs} ms`,
  },
  {
    id: 'status',
    header: '结果',
    meta: { className: 'w-16' },
    cell: ({ row: { original: r } }) =>
      r.status === 0 ? (
        // 失败原因直接摊开：藏在 title 里等于没有，排查时要看的就是这一句
        <div className="space-y-1">
          <Badge variant="destructive">失败</Badge>
          {r.error && <div className="max-w-56 break-words text-xs text-muted-foreground">{r.error}</div>}
        </div>
      ) : r.status < 400 ? (
        <Badge variant="success">{r.status}</Badge>
      ) : (
        <Badge variant="warning">{r.status}</Badge>
      ),
  },
];

/** 网关调用记录：谁、什么时候、调了哪个工具。只记 method 与工具名，不记参数 */
function GatewayCallsDialog({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState(1);
  const calls = useQuery({
    queryKey: ['mcp-gateway-calls', page],
    queryFn: () => api<McpGatewayCallList>('GET', `/api/mcp-gateway/calls?page=${page}&pageSize=20`),
  });
  const data = calls.data;
  const rows = data?.items ?? [];
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>调用记录</DialogTitle>
          <DialogDescription>
            经平台分发的 MCP 上的调用；你 Own 的配置可见，管理员可见全部。只记方法与工具名，不记调用参数。
          </DialogDescription>
        </DialogHeader>
        {calls.isPending ? (
          <TableSkeleton rows={3} />
        ) : rows.length === 0 ? (
          <Empty text="还没有调用记录" className="py-6" />
        ) : (
          <>
            <DataTable columns={CALL_COLUMNS} data={rows} getRowId={(r) => r.id} />
            {totalPages > 1 && (
              <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
                <span>
                  共 {data?.total} 条 · 第 {page} / {totalPages} 页
                </span>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((v) => v - 1)}>
                    上一页
                  </Button>
                  <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage((v) => v + 1)}>
                    下一页
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const SUBSCRIBER_SOURCE_LABEL: Record<McpSubscriber['source'], string> = {
  manual: '自助订阅',
  admin: '主动分配',
  template: '角色模板',
};

interface UserRow {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member';
  status?: 'active' | 'disabled';
}

/**
 * 订阅者明细与主动分配（Owner / 管理员）。
 * 不公开的配置只有这条路能到成员手里，所以「添加订阅者」直接放在弹窗里，不再套一层。
 */
function SubscribersDialog({ config, onClose }: { config: McpConfigInfo; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [userId, setUserId] = useState<string | null>(null);

  const subscribers = useQuery({
    queryKey: ['mcp-subscribers', config.slug],
    queryFn: () => api<McpSubscriber[]>('GET', `/api/mcp-configs/${config.slug}/subscribers`),
  });
  const users = useQuery({ queryKey: ['users'], queryFn: () => api<UserRow[]>('GET', '/api/users') });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['mcp-subscribers', config.slug] });
    void queryClient.invalidateQueries({ queryKey: ['mcp-configs'] });
    void queryClient.invalidateQueries({ queryKey: [REQUESTS_KEY] });
  };

  const add = useMutation({
    mutationFn: (id: string) => api('POST', `/api/mcp-configs/${config.slug}/subscribers`, { userId: id }),
    onSuccess: () => {
      toast.success('已分配，对方下次 eat sync 时落地');
      setUserId(null);
      invalidate();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '操作失败'),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api('DELETE', `/api/mcp-configs/${config.slug}/subscribers/${id}`),
    onSuccess: () => {
      toast.success('已取消该用户的订阅');
      invalidate();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '操作失败'),
  });

  const rows = subscribers.data ?? [];
  const options = (users.data ?? [])
    .filter((u) => u.status !== 'disabled' && !rows.some((r) => r.userId === u.id))
    .map((u) => ({ value: u.id, label: u.name, hint: u.email }));

  const subscriberColumns: DataTableColumn<McpSubscriber>[] = [
    {
      id: 'member',
      header: '成员',
      cell: ({ row: { original: r } }) => (
        <>
          <span className="font-medium">{r.name}</span>
          {r.role === 'admin' && (
            <Badge variant="outline" className="ml-2">
              管理员
            </Badge>
          )}
          <div className="truncate text-xs text-muted-foreground">{r.email}</div>
          <div className="text-xs text-muted-foreground sm:hidden">{SUBSCRIBER_SOURCE_LABEL[r.source]}</div>
        </>
      ),
    },
    {
      id: 'source',
      header: '来源',
      meta: { className: 'w-24', hideBelow: 'sm' },
      cell: ({ row: { original: r } }) => <Badge variant="secondary">{SUBSCRIBER_SOURCE_LABEL[r.source]}</Badge>,
    },
    {
      id: 'subscribedAt',
      header: '生效时间',
      meta: { className: 'w-40', cellClassName: 'text-muted-foreground', hideBelow: 'md' },
      cell: ({ row: { original: r } }) => (r.subscribedAt ? formatDateTime(r.subscribedAt) : '—'),
    },
    {
      id: 'actions',
      header: '',
      meta: { className: 'w-12' },
      cell: ({ row: { original: r } }) =>
        r.removable && (
          <Confirm
            title={`取消 ${r.name} 的订阅？`}
            description="对方下次 eat sync 时会从本地移除这个 MCP 配置。"
            confirmText="取消订阅"
            onConfirm={() => remove.mutate(r.userId)}
          >
            <Button variant="ghost" size="icon-sm" aria-label={`取消 ${r.name} 的订阅`}>
              <X />
            </Button>
          </Confirm>
        ),
    },
  ];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{config.name} 的订阅者</DialogTitle>
          <DialogDescription>
            {config.visibility === 'private'
              ? '这个配置不公开，成员在清单里看不到它——只有在这里分配才能拿到。'
              : '成员可以自助申请订阅；这里也能直接分配，分配即视为已批准。'}
          </DialogDescription>
        </DialogHeader>
        <Field label="添加订阅者" hint="分配后无需审批，对方下次 eat sync 就会拿到这个配置">
          <div className="flex items-center gap-2">
            <Combobox
              groups={[{ options }]}
              value={userId}
              onChange={setUserId}
              className="flex-1"
              placeholder={options.length === 0 ? '没有可添加的成员' : '选择成员…'}
              searchPlaceholder="搜索姓名 / 邮箱…"
            />
            <Button disabled={!userId} loading={add.isPending} onClick={() => userId && add.mutate(userId)}>
              <UserCog />
              分配
            </Button>
          </div>
        </Field>
        <DataTable
          columns={subscriberColumns}
          data={rows}
          loading={subscribers.isPending}
          skeletonRows={2}
          getRowId={(r) => r.userId}
          empty={<Empty text="还没有人订阅" className="py-6" />}
        />
      </DialogContent>
    </Dialog>
  );
}

const mcpShape = upsertMcpConfigSchema.shape;
const kvRecord = mcpShape.headers.unwrap();
const kvPairSchema = z.object({ key: kvRecord.keyType, value: kvRecord.valueType });

/**
 * 表单形态与请求体不同（参数是一行文本、header / env 是键值对数组），字段规则从契约里逐个取；
 * 「stdio 要 command、http 要 url」契约里是整体 refine，这里拆到对应字段上报错。
 */
const mcpConfigFormSchema = z
  .object({
    slug: mcpShape.slug,
    name: mcpShape.name,
    description: mcpShape.description,
    transport: mcpShape.transport,
    command: mcpShape.command.unwrap(),
    argsText: z.string(),
    url: mcpShape.url.unwrap(),
    headerPairs: z.array(kvPairSchema),
    envPairs: z.array(kvPairSchema),
    visibility: mcpShape.visibility.unwrap(),
    gatewayEnabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.transport === 'stdio' && !v.command.trim()) ctx.addIssue({ code: 'custom', path: ['command'], message: '请输入命令' });
    if (v.transport === 'http' && !v.url.trim()) ctx.addIssue({ code: 'custom', path: ['url'], message: '请输入 URL' });
  });
type FormValues = z.output<typeof mcpConfigFormSchema>;

function McpConfigDialog({
  editing,
  pending,
  onClose,
  onSubmit,
}: {
  editing: McpConfigInfo | 'new';
  pending: boolean;
  onClose: () => void;
  onSubmit: (v: UpsertMcpConfigRequest) => void;
}) {
  const isNew = editing === 'new';
  const { register, handleSubmit, control, watch, formState: { errors } } = useForm({
    resolver: zodResolver(mcpConfigFormSchema),
    defaultValues: isNew
      ? {
          slug: '',
          name: '',
          description: '',
          transport: 'stdio',
          command: '',
          argsText: '',
          url: '',
          headerPairs: [],
          envPairs: [],
          visibility: 'team',
          gatewayEnabled: true,
        }
      : {
          slug: editing.slug,
          name: editing.name,
          description: editing.description,
          transport: editing.transport,
          command: editing.command ?? '',
          argsText: editing.args.join(' '),
          url: editing.url ?? '',
          headerPairs: Object.entries(editing.headers).map(([key, value]) => ({ key, value })),
          envPairs: Object.entries(editing.env).map(([key, value]) => ({ key, value })),
          visibility: editing.visibility,
          gatewayEnabled: editing.gatewayEnabled,
        },
  });
  const { fields, append, remove } = useFieldArray({ control, name: 'envPairs' });
  const headerFields = useFieldArray({ control, name: 'headerPairs' });
  const transport = watch('transport');
  const visibility = watch('visibility');
  const gatewayEnabled = watch('gatewayEnabled');

  function toPayload(v: FormValues): UpsertMcpConfigRequest {
    return {
      slug: v.slug,
      name: v.name,
      description: v.description ?? '',
      transport: v.transport,
      command: v.transport === 'stdio' ? v.command : undefined,
      args: v.transport === 'stdio' && v.argsText ? v.argsText.split(/\s+/).filter(Boolean) : [],
      url: v.transport === 'http' ? v.url : undefined,
      headers:
        v.transport === 'http'
          ? Object.fromEntries(v.headerPairs.filter((p) => p.key).map((p) => [p.key, p.value ?? '']))
          : {},
      env:
        v.transport === 'stdio'
          ? Object.fromEntries(v.envPairs.filter((p) => p.key).map((p) => [p.key, p.value ?? '']))
          : {},
      visibility: v.visibility,
      // stdio 没有可代理的端点，服务端也会强制关掉，这里保持一致别让界面自相矛盾
      gatewayEnabled: v.transport === 'http' ? v.gatewayEnabled : false,
    };
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{isNew ? '新建 MCP 配置' : `编辑 ${editing.slug}`}</DialogTitle>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={handleSubmit((v) => onSubmit(toPayload(v)))}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="标识（slug）" htmlFor="mcp-slug" required error={errors.slug?.message}>
              <Input
                id="mcp-slug"
                placeholder="internal-api"
                className="font-mono"
                disabled={!isNew}
                aria-invalid={!!errors.slug}
                {...register('slug')}
              />
            </Field>
            <Field label="名称" htmlFor="mcp-name" required error={errors.name?.message}>
              <Input id="mcp-name" aria-invalid={!!errors.name} {...register('name')} />
            </Field>
          </div>
          <Field label="说明" htmlFor="mcp-desc" hint="这个 MCP 能做什么">
            <Textarea id="mcp-desc" rows={2} {...register('description')} />
          </Field>
          <Field label="传输方式" required>
            <Controller
              control={control}
              name="transport"
              render={({ field }) => (
                <Segmented
                  value={field.value}
                  onChange={field.onChange}
                  options={[
                    { label: 'stdio（本地命令）', value: 'stdio' },
                    { label: 'http', value: 'http' },
                  ]}
                />
              )}
            />
          </Field>
          {transport === 'stdio' ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="命令" htmlFor="mcp-command" required error={errors.command?.message}>
                  <Input
                    id="mcp-command"
                    placeholder="npx"
                    className="font-mono"
                    aria-invalid={!!errors.command}
                    {...register('command')}
                  />
                </Field>
                <Field label="参数" htmlFor="mcp-args" hint="空格分隔">
                  <Input id="mcp-args" placeholder="-y some-mcp-server" className="font-mono" {...register('argsText')} />
                </Field>
              </div>
              <Field
                label="环境变量"
                hint={
                  <>
                    本地进程的环境变量，这个服务需要的凭证写在这里；值可用{' '}
                    <InlineCode>{'${env:slug/KEY}'}</InlineCode> 引用平台环境变量
                  </>
                }
              >
                <div className="flex flex-col gap-2">
                  {fields.map((field, index) => (
                    <div key={field.id} className="flex items-center gap-2">
                      <Input
                        placeholder="API_TOKEN"
                        className="w-2/5 font-mono"
                        {...register(`envPairs.${index}.key`)}
                      />
                      <Input
                        placeholder={'${env:internal/API_TOKEN}'}
                        className="flex-1 font-mono"
                        {...register(`envPairs.${index}.value`)}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="删除该变量"
                        onClick={() => remove(index)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    onClick={() => append({ key: '', value: '' })}
                  >
                    <Plus />
                    添加变量
                  </Button>
                </div>
              </Field>
            </>
          ) : (
            <>
              <Field label="URL" htmlFor="mcp-url" required error={errors.url?.message}>
                <Input
                  id="mcp-url"
                  placeholder="https://mcp.internal.example.com/mcp"
                  className="font-mono"
                  aria-invalid={!!errors.url}
                  {...register('url')}
                />
              </Field>
              <Field
                label="请求头"
                hint={
                  <>
                    上游需要的凭证写在这里，值可用 <InlineCode>{'${env:slug/KEY}'}</InlineCode> 引用平台环境变量
                  </>
                }
              >
                <div className="flex flex-col gap-2">
                  {headerFields.fields.map((field, index) => (
                    <div key={field.id} className="flex items-center gap-2">
                      <Input
                        placeholder="Authorization"
                        className="w-2/5 font-mono"
                        {...register(`headerPairs.${index}.key`)}
                      />
                      <Input
                        placeholder={'Bearer ${env:internal/API_TOKEN}'}
                        className="flex-1 font-mono"
                        {...register(`headerPairs.${index}.value`)}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="删除该请求头"
                        onClick={() => headerFields.remove(index)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    onClick={() => headerFields.append({ key: '', value: '' })}
                  >
                    <Plus />
                    添加请求头
                  </Button>
                </div>
              </Field>
              <Field
                label="分发方式"
                hint={
                  gatewayEnabled
                    ? '平台代理到这个服务：成员拿到的是只属于自己的接入地址，看不到上面的 URL 与请求头，凭证不落他们的磁盘。需要平台能访问到这个地址。'
                    : '成员直接连这个服务：上面的 URL 与请求头会随 eat sync 下发到他们本地，凭证引用按各自的环境变量权限解析。'
                }
              >
                <Controller
                  control={control}
                  name="gatewayEnabled"
                  render={({ field }) => (
                    <Segmented
                      value={field.value ? 'gateway' : 'direct'}
                      onChange={(v) => field.onChange(v === 'gateway')}
                      options={[
                        { label: '经平台分发', value: 'gateway' },
                        { label: '直连', value: 'direct' },
                      ]}
                    />
                  )}
                />
              </Field>
            </>
          )}
          <Field
            label="可见性"
            hint={
              visibility === 'private'
                ? '不出现在其他成员的清单里，只能由你或管理员在「订阅者」里分配'
                : '全员看得到名称与说明，可自助申请订阅（订阅需你或管理员批准）'
            }
          >
            <Controller
              control={control}
              name="visibility"
              render={({ field }) => (
                <Segmented
                  value={field.value}
                  onChange={field.onChange}
                  options={[
                    { label: '团队可见', value: 'team' },
                    { label: '不公开（仅分配）', value: 'private' },
                  ]}
                />
              )}
            />
          </Field>
          <Button type="submit" loading={pending} className="w-full">
            保存
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** HTTP MCP 工具目录：查看同步到的工具、手动刷新、单工具启停、一键复制 CLI 调用示例 */
function ToolCatalogDialog({
  config,
  canManage,
  onClose,
  onChanged,
}: {
  config: McpConfigInfo;
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['mcp-hub-tools', config.slug, canManage],
    queryFn: () =>
      api<{ server: McpHubServer; tools: McpToolSummary[] }>(
        'GET',
        `/api/mcp-hub/servers/${encodeURIComponent(config.slug)}/tools${canManage ? '?all=1' : ''}`,
      ),
  });

  const sync = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; toolCount: number; error: string | null }>(
        'POST',
        `/api/mcp-configs/${encodeURIComponent(config.slug)}/sync-tools`,
      ),
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(`已同步 ${res.toolCount} 个工具`);
      } else {
        toast.error(res.error ?? '同步失败');
      }
      void queryClient.invalidateQueries({ queryKey: ['mcp-hub-tools', config.slug] });
      onChanged();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '同步失败'),
  });

  const toggle = useMutation({
    mutationFn: ({ toolName, enabled }: { toolName: string; enabled: boolean }) =>
      api('PATCH', `/api/mcp-configs/${encodeURIComponent(config.slug)}/tools/${encodeURIComponent(toolName)}`, {
        enabled,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['mcp-hub-tools', config.slug] });
      onChanged();
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : '更新失败'),
  });

  const server = query.data?.server;
  const tools = query.data?.tools ?? [];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-2 pr-6">
            <span>
              工具目录 · <InlineCode>{config.slug}</InlineCode>
            </span>
            {canManage && (
              <Button size="sm" variant="outline" loading={sync.isPending} onClick={() => sync.mutate()}>
                <RefreshCw className="size-3.5" />
                刷新目录
              </Button>
            )}
          </DialogTitle>
          <DialogDescription>
            {server?.toolsSyncedAt
              ? `最近同步：${formatDateTime(server.toolsSyncedAt)} · 共 ${tools.length} 个工具`
              : '尚未同步工具目录'}
            {server?.toolsSyncStatus === 'error' && server.toolsSyncError && (
              <span className="ml-2 text-destructive">（同步异常：{server.toolsSyncError}）</span>
            )}
            {!config.gatewayEnabled && (
              <span className="mt-1 block text-xs text-muted-foreground">
                注意：当前为「直连」分发模式，工具启停开关仅对经平台调用（eat mcp call / 云端 MCP）生效，无法拦住已拿到上游地址的直连客户端。
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        {query.isPending ? (
          <TableSkeleton rows={3} />
        ) : tools.length === 0 ? (
          <Empty
            text={canManage ? '尚未同步到工具，可点击右上角「刷新目录」尝试拉取' : '该 MCP 暂无可用工具'}
            className="py-8"
          />
        ) : (
          <div className="max-h-[60vh] divide-y overflow-y-auto rounded-lg border">
            {tools.map((t) => {
              const cliCmd = `eat mcp call ${config.slug}/${t.name} '{}'`;
              return (
                <div key={t.name} className="flex items-start justify-between gap-4 p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <InlineCode>{t.name}</InlineCode>
                      {t.annotations?.readOnlyHint && <Badge variant="secondary">只读</Badge>}
                      {t.annotations?.destructiveHint && <Badge variant="destructive">破坏性</Badge>}
                      {!t.enabled && <Badge variant="outline">已禁用</Badge>}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">{t.description || '无描述'}</p>
                    <div className="flex items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
                      <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{cliCmd}</code>
                      <CopyButton text={cliCmd} />
                    </div>
                  </div>
                  {canManage && (
                    <Switch
                      aria-label={`启用或禁用工具 ${t.name}`}
                      disabled={toggle.isPending}
                      checked={t.enabled}
                      onCheckedChange={(enabled) => toggle.mutate({ toolName: t.name, enabled })}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
