import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { SettingsSection } from '../components/settings';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { api } from '../api';

const fields = {
  origin: 'Casdoor HTTPS 地址',
  org: '员工组织',
  provider: 'EAT 身份提供方名称',
  cert: 'Casdoor 签名证书名称',
  manager: 'Casdoor 管理客户端 ID',
  upstreamId: 'EAT 上游客户端 ID',
};
type Info = Record<keyof typeof fields, string> & {
  enabled: boolean;
  hasManagerSecret: boolean;
  hasUpstreamSecret: boolean;
  restartRequired: boolean;
  startupFailed: boolean;
  issuer: string;
};

export function PortalSettings() {
  const cache = useQueryClient();
  const settings = useQuery({
    queryKey: ['portal-settings'],
    queryFn: () => api<Info>('GET', '/api/admin/portal/settings'),
  });
  const [skill, setSkill] = useState('');
  const save = useMutation({
    mutationFn: (data: FormData) =>
      api<Info>('PUT', '/api/admin/portal/settings', {
        ...Object.fromEntries(data),
        enabled: data.get('enabled') === 'on',
      }),
    onSuccess(data) {
      cache.setQueryData(['portal-settings'], data);
      toast.success('配置已保存');
    },
  });
  const add = useMutation({
    mutationFn: () => api<{ slug: string }>('POST', '/api/admin/portal/login-skill'),
    onSuccess(data) {
      setSkill(data.slug);
      void cache.invalidateQueries({ queryKey: ['skills'] });
      toast.success('已创建团队 Skill');
    },
  });
  return (
    <SettingsSection title="门户 OIDC 配置" description="配置员工身份提供方与 Casdoor 应用管理连接。">
      {settings.error && <p role="alert">{settings.error.message}</p>}
      {settings.data && (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            save.mutate(new FormData(form), {
              onSuccess: () => {
                for (const input of form.querySelectorAll<HTMLInputElement>('input[type=password]'))
                  input.value = '';
              },
            });
          }}
        >
          <label>
            <input type="checkbox" name="enabled" defaultChecked={settings.data.enabled} /> 启用门户
          </label>
          {Object.entries(fields).map(([key, label]) => (
            <label key={key}>
              {label}
              <Input name={key} defaultValue={settings.data![key as keyof typeof fields]} />
            </label>
          ))}
          <label>
            Casdoor 管理客户端密钥
            <Input
              type="password"
              autoComplete="new-password"
              name="managerSecret"
              placeholder={settings.data.hasManagerSecret ? '已保存，留空保留' : ''}
            />
          </label>
          <label>
            EAT 上游客户端密钥
            <Input
              type="password"
              autoComplete="new-password"
              name="upstreamSecret"
              placeholder={settings.data.hasUpstreamSecret ? '已保存，留空保留' : ''}
            />
          </label>
          <p className="text-sm">
            在 Casdoor 的 EAT 身份提供方填写 issuer <code>{settings.data.issuer}</code>。配置变更在 EAT
            服务重启后生效。
          </p>
          {settings.data.restartRequired && <p role="status">配置等待服务重启生效。</p>}
          {settings.data.startupFailed && (
            <p role="alert">门户 OIDC 启动失败，请检查连接配置、数据库迁移和 EAT_KEK 后重启。</p>
          )}
          {save.error && <p role="alert">{save.error.message}</p>}
          <Button type="submit" disabled={save.isPending}>
            保存配置
          </Button>
        </form>
      )}
      <div className="mt-6 space-y-2">
        <h3 className="font-semibold">门户登录接入 Skill</h3>
        <p className="text-sm">添加后，成员可在 Skill 列表中订阅，用于指导 Agent 给业务应用接入统一登录。</p>
        <Button variant="outline" disabled={add.isPending} onClick={() => add.mutate()}>
          添加 Skill
        </Button>
        {skill && (
          <Link className="ml-3 underline" to={'/skills/' + skill}>
            查看 Skill
          </Link>
        )}
        {add.error && <p role="alert">{add.error.message}</p>}
      </div>
    </SettingsSection>
  );
}
