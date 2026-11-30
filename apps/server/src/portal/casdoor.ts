import { BadGatewayException } from '@nestjs/common';
import { decryptSecret } from '../common/crypto';
import { portalConnection } from './connection';

export interface PortalRow {
  id: string;
  name: string;
  description: string;
  logo: string;
  login_url: string;
  redirect_uri: string;
  owner_id: string;
  requires_approval: boolean;
  secret: string;
  client_type: 'public' | 'confidential';
}

export async function publishClient(app: PortalRow, members: string[]) {
  const cfg = portalConnection();
  const name = 'eat-' + app.id;
  async function call(method: string, resource: string, id: string, body?: Record<string, unknown>) {
    const url = new URL('/api/' + method + '-' + resource, cfg.origin);
    if (method !== 'add') url.searchParams.set('id', id);
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        authorization: 'Basic ' + Buffer.from(cfg.manager + ':' + cfg.managerSecret).toString('base64'),
        'content-type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
    const result = (await response.json()) as {
      status: string;
      data: Record<string, unknown> | string | null;
    };
    if (!response.ok || result.status !== 'ok' || result.data === 'Unaffected')
      throw new BadGatewayException('Casdoor 未完成 ' + method + '-' + resource);
    return result.data;
  }
  async function save(resource: string, owner: string, fields: Record<string, unknown>) {
    const id = owner + '/' + name;
    const old = await call('get', resource, id);
    await call(old ? 'update' : 'add', resource, id, {
      ...(typeof old === 'object' && old),
      owner,
      name,
      displayName: app.name,
      ...fields,
    });
  }
  // Write the allow-list before the client exists, including UUIDs of employees who have never signed in.
  await save('permission', cfg.org, {
    resourceType: 'Application',
    resources: [name],
    actions: ['Read'],
    effect: 'Allow',
    state: 'Approved',
    isEnabled: app.requires_approval,
    users: members.map((id) => cfg.org + '/' + id),
  });
  await save('application', 'admin', {
    organization: cfg.org,
    clientId: name,
    clientSecret: decryptSecret(app.secret),
    cert: cfg.cert,
    tags: ['dcr'], // Casdoor restricts this credential to sign-in APIs (ordinary app credentials act as org admins).
    homepageUrl: app.login_url,
    redirectUris: [app.redirect_uri],
    logo: app.logo,
    description: app.description,
    grantTypes: ['authorization_code'],
    tokenFormat: 'JWT-Standard',
    tokenSigningMethod: 'RS256',
    expireInHours: 1,
    enableSignUp: true,
    disableSelfSignup: true,
    enablePassword: false,
    enableSigninSession: true,
    enableAutoSignin: true,
    providers: [
      {
        owner: 'admin',
        name: cfg.provider,
        canSignIn: true,
        canSignUp: true,
        canUnlink: false,
        bindingRule: [],
      },
    ],
    signinItems: [{ name: 'OAuth', visible: true }],
    signinMethods: [],
  });
}
