import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { LayoutGrid, Plus } from 'lucide-react';
import { portalInputSchema, type PortalApp, type PortalCredentials, type UserListItem } from '@eat/shared';
import { api, getStoredUser } from '../api';
import { PageHeader } from '../components/page-header';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/ui/dialog';

export function PortalAuthorizePage() {
  const { uid } = useParams();
  const started = useRef('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!uid || started.current === uid) return;
    started.current = uid;
    api<{ next: string }>('POST', '/portal/authorize/' + encodeURIComponent(uid))
      .then(({ next }) => location.replace(next))
      .catch((err) => setError(err.message));
  }, [uid]);
  return <p role="status">{error || '正在使用 EAT 账号登录…'}</p>;
}

type Action = { kind: 'register' } | { kind: 'edit' | 'apply' | 'transfer' | 'credentials'; app: PortalApp };
const titles = {
  register: '注册应用',
  edit: '编辑应用',
  apply: '申请访问',
  transfer: '转让应用',
  credentials: 'OIDC 接入参数',
};

function PortalDialog({ action, close, saved }: { action: Action; close: () => void; saved: () => void }) {
  const app = 'app' in action ? action.app : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const users = useQuery({
    queryKey: ['portal', 'owners'],
    queryFn: () => api<UserListItem[]>('GET', '/api/users'),
    enabled: action.kind === 'transfer',
  });
  const credentials = useQuery({
    queryKey: ['portal', 'credentials', app?.id, getStoredUser()?.id],
    gcTime: 0,
    retry: false,
    queryFn: () => api<PortalCredentials>('GET', '/api/portal/apps/' + app!.id + '/credentials'),
    enabled: action.kind === 'credentials',
  });
  const editing = action.kind === 'edit' || action.kind === 'register';
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      if (editing) {
        const data = portalInputSchema.safeParse({
          ...values,
          requiresApproval: values.requiresApproval === 'yes',
        });
        if (!data.success) throw new Error(data.error.issues[0].message);
        await api(app ? 'PATCH' : 'POST', '/api/portal/apps' + (app ? '/' + app.id : ''), data.data);
      } else {
        await api('POST', '/api/portal/apps/' + app!.id + '/' + action.kind, values);
      }
      saved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>{titles[action.kind]}</DialogTitle>
        </DialogHeader>
        {action.kind === 'credentials' ? (
          <div className="space-y-3">
            {credentials.error && <p role="alert">{credentials.error.message}</p>}
            {credentials.data &&
              Object.entries(credentials.data).map(([key, value]) => (
                <label key={key} className="block text-sm">
                  {key}
                  <Input readOnly value={value} />
                </label>
              ))}
            <p className="text-sm text-muted-foreground">
              使用授权码模式和 PKCE S256，scope 填 openid profile。登录入口应自动发起 OIDC 登录。
            </p>
          </div>
        ) : (
          <form onSubmit={submit} className="grid gap-3 text-sm">
            {editing && (
              <>
                {(
                  [
                    ['name', '名称', 'text'],
                    ['description', '简介', 'text'],
                    ['logo', '图标地址', 'url'],
                    ['loginUrl', '应用登录入口', 'url'],
                    ['redirectUri', 'OIDC 回调地址', 'url'],
                  ] as const
                ).map(([key, label, type]) => (
                  <label key={key}>
                    {label}
                    <Input
                      name={key}
                      type={type}
                      defaultValue={app?.[key]}
                      required={['name', 'loginUrl', 'redirectUri'].includes(key)}
                    />
                  </label>
                ))}
                <label>
                  客户端类型
                  <select
                    name="clientType"
                    className="block w-full rounded border p-2"
                    defaultValue={app?.clientType}
                  >
                    <option value="confidential">有后端的应用</option>
                    <option value="public">公共客户端（PKCE）</option>
                  </select>
                </label>
                <label>
                  访问方式
                  <select
                    name="requiresApproval"
                    className="block w-full rounded border p-2"
                    defaultValue={app?.requiresApproval ? 'yes' : 'no'}
                  >
                    <option value="no">直接访问</option>
                    <option value="yes">需要 owner 审批</option>
                  </select>
                </label>
              </>
            )}
            {action.kind === 'transfer' && (
              <label>
                新 owner
                <select name="ownerId" required defaultValue="" className="block w-full rounded border p-2">
                  <option value="" disabled>
                    选择 EAT 账户
                  </option>
                  {users.data?.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name} · {user.email}
                    </option>
                  ))}
                </select>
                {users.error?.message}
              </label>
            )}
            {action.kind === 'apply' && (
              <label>
                申请理由
                <Input name="reason" required maxLength={1000} />
              </label>
            )}
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            <Button disabled={busy} type="submit">
              {busy ? '提交中…' : titles[action.kind]}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function PortalPage() {
  const user = getStoredUser()!;
  const [action, setAction] = useState<Action | null>(null);
  const apps = useQuery({
    queryKey: ['portal', 'apps', user.id],
    queryFn: () => api<PortalApp[]>('GET', '/api/portal/apps'),
    refetchInterval: 5000,
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="应用门户"
        actions={
          <Button onClick={() => setAction({ kind: 'register' })}>
            <Plus />
            注册应用
          </Button>
        }
      />
      {apps.isLoading && <p>正在加载应用…</p>}
      {apps.error && <p role="alert">{apps.error.message}</p>}
      {apps.data?.length === 0 && <p className="text-muted-foreground">还没有登记的门户应用。</p>}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {apps.data?.map((app) => {
          const owner = user.id === app.ownerId;
          const allowed = owner || !app.requiresApproval || app.status === 'approved';
          return (
            <article key={app.id} className="flex flex-col gap-3 rounded-xl border bg-card p-5">
              <div className="flex items-center gap-3">
                {app.logo ? (
                  <img alt="" src={app.logo} referrerPolicy="no-referrer" className="size-9 object-contain" />
                ) : (
                  <LayoutGrid />
                )}
                <div>
                  <h2 className="font-semibold">{app.name}</h2>
                  <p className="text-xs text-muted-foreground">Owner · {app.ownerName}</p>
                </div>
              </div>
              {app.description && <p className="text-sm">{app.description}</p>}
              {!allowed && app.rejectionReason && <p className="text-sm">驳回理由：{app.rejectionReason}</p>}
              <div className="mt-auto flex flex-wrap items-center gap-2">
                {!app.synced ? (
                  <Button disabled>{app.retrying ? '同步失败，等待重试' : '正在同步'}</Button>
                ) : allowed ? (
                  <Button asChild>
                    <a href={app.loginUrl}>进入应用</a>
                  </Button>
                ) : (
                  <Button
                    disabled={app.status === 'pending'}
                    onClick={() => setAction({ kind: 'apply', app })}
                  >
                    {app.status === 'pending' ? '审批中' : '申请访问'}
                  </Button>
                )}
                {owner && (
                  <>
                    <Button variant="ghost" onClick={() => setAction({ kind: 'edit', app })}>
                      编辑
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={!app.synced}
                      onClick={() => setAction({ kind: 'credentials', app })}
                    >
                      接入参数
                    </Button>
                  </>
                )}
                {user.role === 'admin' && (
                  <Button variant="ghost" onClick={() => setAction({ kind: 'transfer', app })}>
                    转让
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {action && (
        <PortalDialog
          action={action}
          close={() => setAction(null)}
          saved={() => {
            setAction(null);
            void apps.refetch();
          }}
        />
      )}
    </div>
  );
}
