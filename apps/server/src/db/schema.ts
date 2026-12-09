import {
  boolean,
  bigserial,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { SiteAnchor, SiteCapabilityStatus, SiteManifest, SiteSetupCheck, SiteCdnStatus, OssCheck, OssSpaceStatus } from '@eat/shared';
import type { OssStatement } from '../oss/oss-policy';

export const users = pgTable('user', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  bio: text('bio').notNull().default(''),
  allowHelp: boolean('allow_help').notNull().default(true),
  canNotifyAll: boolean('can_notify_all').notNull().default(false),
  /** 开启后，CLI / MCP 申请本人原本已有权限的资源时需本人在网页或飞书确认 */
  requireCliSelfConfirm: boolean('require_cli_self_confirm').notNull().default(false),
  email: text('email').notNull().unique(),
  role: text('role', { enum: ['admin', 'member'] })
    .notNull()
    .default('member'),
  passwordHash: text('password_hash').notNull(),
  status: text('status', { enum: ['active', 'disabled'] })
    .notNull()
    .default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 平台级个人通知；待验证配置与当前有效配置分开保存。 */
export const userNotifications = pgTable('user_notification', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  webhookUrl: text('webhook_url'),
  webhookSecretEncrypted: text('webhook_secret_encrypted'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  notifyHelp: boolean('notify_help').notNull().default(true),
  notifyReply: boolean('notify_reply').notNull().default(true),
  notifyMention: boolean('notify_mention').notNull().default(true),
  notifyApprovalRequest: boolean('notify_approval_request').notNull().default(true),
  notifyApprovalResult: boolean('notify_approval_result').notNull().default(true),
  pendingUrl: text('pending_url'),
  pendingSecretEncrypted: text('pending_secret_encrypted'),
  challengeId: uuid('challenge_id'),
  codeHash: text('code_hash'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
});

/**
 * 通知渠道与飞书自建应用（单行，决策 92）。
 * channel 是平台级互斥单选；应用凭据与检查结果独立保存，切回 webhook 不清空。
 */
export const feishuSettings = pgTable(
  'feishu_setting',
  {
    id: integer('id').primaryKey().default(1),
    channel: text('channel').$type<import('@eat/shared').NotificationChannel>().notNull().default('webhook'),
    appId: text('app_id').notNull().default(''),
    appSecretEncrypted: text('app_secret_encrypted'),
    verificationTokenEncrypted: text('verification_token_encrypted'),
    encryptKeyEncrypted: text('encrypt_key_encrypted'),
    botName: text('bot_name'),
    botAvatarUrl: text('bot_avatar_url'),
    lastCheck: jsonb('last_check').$type<import('@eat/shared').FeishuAppCheck>(),
    /** 最近一次通过签名校验的飞书请求，说明开发者后台的请求地址已配好 */
    callbackVerifiedAt: timestamp('callback_verified_at', { withTimezone: true }),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('feishu_setting_singleton', sql`${t.id} = 1`), check('feishu_setting_channel', sql`${t.channel} IN ('webhook','app')`)],
);

/** 成员与飞书账号的绑定。open_id 按应用区分：记下 app_id，管理员换应用后旧绑定自动失效 */
export const feishuBindings = pgTable(
  'feishu_binding',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    appId: text('app_id').notNull(),
    openId: text('open_id').notNull(),
    unionId: text('union_id'),
    boundAt: timestamp('bound_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('feishu_binding_open_id_idx').on(t.appId, t.openId)],
);

/** 绑定码只存哈希：拿到绑定码的人能让自己的飞书账号代表该用户审批，按凭证对待 */
export const feishuBindCodes = pgTable('feishu_bind_code', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 机器人发出的审批卡片：申请状态变化（无论在哪处理）时按 state 回写成最新样子 */
export const feishuCards = pgTable(
  'feishu_card',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 发卡片的应用；换应用后旧应用发出的卡片不再尝试更新 */
    appId: text('app_id').notNull(),
    messageId: text('message_id').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    requestId: uuid('request_id').notNull(),
    /** 卡片当前呈现的申请状态（`status:execution`），与申请不一致时需要更新 */
    state: text('state').notNull(),
    updateError: text('update_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('feishu_card_request_idx').on(t.requestId)],
);

/** 飞书事件会重推，按 event_id 去重；定期清扫 */
export const feishuEvents = pgTable('feishu_event', {
  eventId: text('event_id').primaryKey(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const ossSettings = pgTable('oss_setting', {
  id: integer('id').primaryKey().default(1),
  instanceId: uuid('instance_id').notNull().defaultRandom(),
  migrationState: text('migration_state').$type<'pending' | 'running' | 'partial' | 'complete'>().notNull().default('pending'),
  bucket: text('bucket').notNull(),
  region: text('region').notNull(),
  accountId: text('account_id'),
  accessKeyIdEncrypted: text('access_key_id_encrypted').notNull(),
  accessKeySecretEncrypted: text('access_key_secret_encrypted').notNull(),
  status: text('status').$type<'disabled' | 'checking' | 'enabled' | 'failed'>().notNull().default('disabled'),
  customDomainsEnabled: boolean('custom_domains_enabled').notNull().default(false),
  domains: jsonb('domains').$type<{ domain: string; cdn: boolean }[]>().notNull().default([]),
  managedPolicy: jsonb('managed_policy').$type<OssStatement[]>().notNull().default([]),
  pendingPolicy: jsonb('pending_policy').$type<OssStatement[] | null>(),
  checks: jsonb('checks').$type<OssCheck[]>().notNull().default([]),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export const ossAccounts = pgTable('oss_account', {
  identityId: uuid('identity_id').references(() => cloudIdentities.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').primaryKey().references(() => users.id),
  ramName: text('ram_name').notNull().unique(),
  policyName: text('policy_name').notNull().unique(),
  keyIdEncrypted: text('key_id_encrypted'),
  keySecretEncrypted: text('key_secret_encrypted'),
  keyReadyAt: timestamp('key_ready_at', { withTimezone: true }),
  // Persist before creating a key. New cloud keys outside this baseline are recoverable orphans.
  keyBaseline: jsonb('key_baseline').$type<string[] | null>(),
  retiringKeyIds: jsonb('retiring_key_ids').$type<string[]>().notNull().default([]),
  keyGeneration: integer('key_generation').notNull().default(0),
  userEnabled: boolean('user_enabled').notNull().default(true),
  syncPending: boolean('sync_pending').notNull().default(false),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export const ossSpaces = pgTable('oss_space', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  requestId: uuid('request_id').notNull(),
  name: text('name').notNull(),
  purpose: text('purpose').notNull(),
  prefix: text('prefix').notNull().unique(),
  status: text('status').$type<OssSpaceStatus>().notNull().default('pending'),
  publicRead: boolean('public_read').notNull().default(false),
  requestedPublicRead: boolean('requested_public_read').notNull().default(false),
  operationPending: boolean('operation_pending').notNull().default(false),
  lastError: text('last_error'),
  rejectionReason: text('rejection_reason'),
  decidedBy: uuid('decided_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('oss_space_request_idx').on(t.ownerId, t.requestId), index('oss_space_owner_idx').on(t.ownerId)]);
export const ossOperations = pgTable('oss_operation', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').$type<'setup' | 'approve' | 'revoke' | 'public' | 'reset' | 'sync'>().notNull(),
  actorId: uuid('actor_id').notNull(),
  userId: uuid('user_id'),
  spaceId: uuid('space_id'),
  state: text('state').$type<'pending' | 'running' | 'failed' | 'complete'>().notNull().default('pending'),
  context: jsonb('context').$type<{ objectsStarted?: boolean; ramStarted?: boolean; publicTouched?: boolean; multipartStarted?: boolean; generation?: number; probeId?: string; cleanup?: boolean; probeError?: string; keyId?: string; keySecretEncrypted?: string; keyBaseline?: string[] }>().notNull().default({}),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('oss_operation_state_idx').on(t.state)]);

export const llmGatewaySettings = pgTable('llm_gateway_setting', {
  id: integer('id').primaryKey().default(1),
  apiUrl: text('api_url').notNull(),
  accessTokenEncrypted: text('access_token_encrypted').notNull(),
  accountId: integer('account_id').notNull(),
  accountName: text('account_name').notNull(),
  defaultQuota: bigint('default_quota', { mode: 'number' }).notNull().default(0),
  currency: jsonb('currency').$type<import('@eat/shared').LlmCurrency>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const llmGatewayUsers = pgTable('llm_gateway_user', {
  userId: uuid('user_id').primaryKey().references(() => users.id),
  initialQuota: bigint('initial_quota', { mode: 'number' }),
  giftClaimed: boolean('gift_claimed').notNull().default(false),
  disabled: boolean('disabled').notNull().default(false),
  /** Desired lifetime allocation; consumption remains authoritative in New API. */
  allocatedQuota: bigint('allocated_quota', { mode: 'number' }).notNull().default(0),
  userEnabled: boolean('user_enabled').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const llmGatewayKeys = pgTable('llm_gateway_key', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  upstreamId: integer('upstream_id').unique(),
  upstreamName: text('upstream_name').notNull().unique(),
  state: text('state').$type<'creating' | 'current' | 'retired'>().notNull().default('creating'),
  creationAttempted: boolean('creation_attempted').notNull().default(false),
  maskedKey: text('masked_key').notNull().default(''),
  upstreamStatus: integer('upstream_status').notNull().default(1),
  remainingQuota: bigint('remaining_quota', { mode: 'number' }).notNull().default(0),
  usedQuota: bigint('used_quota', { mode: 'number' }).notNull().default(0),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('llm_gateway_one_current_key').on(t.userId).where(sql`${t.state} <> 'retired'`),
  index('llm_gateway_key_owner').on(t.userId),
]);

export const llmGatewayOperations = pgTable('llm_gateway_operation', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  kind: text('kind').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  applied: boolean('applied').notNull().default(false),
  state: text('state').$type<'pending' | 'failed' | 'done'>().notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('llm_gateway_operations_owner').on(t.userId)]);

/** 页面：访问策略属于页面，所有历史发布共用；文件快照保持不可变。 */
export const sites = pgTable('site', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  access: text('access', { enum: ['authenticated', 'public', 'password'] }).notNull().default('authenticated'),
  passwordHash: text('password_hash'),
  accessRevision: integer('access_revision').notNull().default(1),
  spa: boolean('spa').notNull().default(false),
  commentsEnabled: boolean('comments_enabled').notNull().default(true),
  currentVersionId: uuid('current_version_id'),
  nextVersion: integer('next_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 静态发布能力配置：默认停用，由管理员在控制台保存并执行启用检查。 */
export const siteSettings = pgTable('site_setting', {
  id: integer('id').primaryKey().default(1),
  status: text('status').$type<SiteCapabilityStatus>().notNull().default('disabled'),
  domain: text('domain').notNull(),
  platformUrl: text('platform_url').notNull().default(''),
  ossRegion: text('oss_region').notNull(),
  ossBucket: text('oss_bucket').notNull(),
  ossAccessKeyIdEncrypted: text('oss_access_key_id_encrypted').notNull(),
  ossAccessKeySecretEncrypted: text('oss_access_key_secret_encrypted').notNull(),
  tlsMode: text('tls_mode').$type<'alidns' | 'cloudflare' | 'certificate' | 'resolver'>().notNull(),
  acmeEmail: text('acme_email').notNull().default(''),
  dnsAccessKeyIdEncrypted: text('dns_access_key_id_encrypted'),
  dnsAccessKeySecretEncrypted: text('dns_access_key_secret_encrypted'),
  certificateId: text('certificate_id').notNull().default(''),
  resolverName: text('resolver_name').notNull().default(''),
  platformApplicationId: text('platform_application_id').notNull(),
  upstreamUrl: text('upstream_url').notNull().default(''),
  upstreamPort: integer('upstream_port').notNull().default(3000),
  gatewayTarget: text('gateway_target').notNull(),
  autoDns: boolean('auto_dns').notNull().default(false),
  routeConfigured: boolean('route_configured').notNull().default(false),
  resourceKey: uuid('resource_key').notNull().defaultRandom(),
  serverId: text('server_id'),
  operationId: uuid('operation_id'),
  operationStartedAt: timestamp('operation_started_at', { withTimezone: true }),
  checks: jsonb('checks').$type<SiteSetupCheck[]>().notNull().default([]),
  lastError: text('last_error').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** CDN desired state is independent of Folio availability. No secrets in the resource journal. */
export interface SiteCdnResources {
  domain?: string;
  creating?: boolean;
  owned?: boolean;
  configured?: boolean;
  dnsSwitched?: boolean;
  previousDns?: { id: string; name: string; type: string; content: string; ttl: number }[];
  managedDns?: { id: string; name: string; type: string; content: string; ttl: number };
  verification?: { name: string; value: string; id?: string };
  dnsNames?: string[];
  dnsScanIndex?: number;
  extraDns?: {
    previous: { id: string; name: string; type: string; content: string; ttl: number };
    managed: { id: string; name: string; type: string; content: string; ttl: number };
  }[];
  configDigest?: string;
  cacheModel?: 'origin-v1';
  legacyConfigRemoval?: { id: string; digest: string }[];
  certificateVerificationArg?: 'enable' | 'enabled';
  certificateVerificationChange?: {
    from: string;
    to: string;
    enabled: boolean;
    arg: 'enable' | 'enabled';
  };
  certificateFingerprint?: string;
}
export const siteCdn = pgTable('site_cdn', {
  id: integer('id').primaryKey().default(1),
  enabled: boolean('enabled').notNull().default(false),
  scope: text('scope').$type<'domestic' | 'global' | 'overseas'>().notNull().default('global'),
  credentialSource: text('credential_source')
    .$type<'independent' | 'alidns'>()
    .notNull()
    .default('independent'),
  accessKeyIdEncrypted: text('access_key_id_encrypted'),
  accessKeySecretEncrypted: text('access_key_secret_encrypted'),
  originSecretEncrypted: text('origin_secret_encrypted').notNull(),
  autoDns: boolean('auto_dns').notNull().default(false),
  verifyOriginCertificate: boolean('verify_origin_certificate').notNull().default(false),
  status: text('status').$type<SiteCdnStatus>().notNull().default('disabled'),
  connected: boolean('connected').notNull().default(false),
  phase: text('phase').notNull().default(''),
  lastError: text('last_error').notNull().default(''),
  cname: text('cname').notNull().default(''),
  resources: jsonb('resources').$type<SiteCdnResources>().notNull().default({}),
  dnsInstructions: jsonb('dns_instructions')
    .$type<{ name: string; type: string; value: string }[]>()
    .notNull()
    .default([]),
  certificateExpiresAt: timestamp('certificate_expires_at', { withTimezone: true }),
  originCertificateCheckedAt: timestamp('origin_certificate_checked_at', { withTimezone: true }),
  certificateSyncedAt: timestamp('certificate_synced_at', { withTimezone: true }),
  certificateSyncError: text('certificate_sync_error').notNull().default(''),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  drainUntil: timestamp('drain_until', { withTimezone: true }),
  actorId: uuid('actor_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Permission/deletion invalidation outbox. No FK: work must survive deletion of its Folio. */
export const siteCdnPurges = pgTable('site_cdn_purge', {
  id: uuid('id').primaryKey().defaultRandom(),
  url: text('url').notNull(),
  taskIds: jsonb('task_ids').$type<string[]>().notNull().default([]),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  retryAt: timestamp('retry_at', { withTimezone: true }).notNull().defaultNow(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('site_cdn_purge_pending_idx').on(t.retryAt).where(sql`${t.completedAt} is null`)]);

export const siteVersions = pgTable('site_version', {
  id: uuid('id').primaryKey(),
  siteId: uuid('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  message: text('message').notNull().default(''),
  publisherId: uuid('publisher_id').notNull().references(() => users.id),
  fileCount: integer('file_count').notNull(),
  totalBytes: integer('total_bytes').notNull(),
  /** 固定 OSS 元数据；保留列以便回滚到上一版已支持 blobs 的服务。 */
  storage: text('storage', { enum: ['oss'] }).notNull().default('oss'),
  /** 显式标记清单格式；所有版本均从私有 OSS 内容库读取。 */
  layout: text('layout', { enum: ['blobs-v1'] }).notNull().default('blobs-v1'),
  manifest: jsonb('manifest').$type<SiteManifest>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('site_version_number_idx').on(t.siteId, t.number),
  check('site_version_layout_check', sql`${t.layout} = 'blobs-v1'`),
  check('site_version_storage_check', sql`${t.storage} = 'oss'`),
]);

/** Durable direct-upload sessions. Completed results survive response loss and restart. */
export const siteUploads = pgTable('site_upload', {
  id: uuid('id').primaryKey(),
  siteId: uuid('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  publisherId: uuid('publisher_id').notNull().references(() => users.id),
  requestId: uuid('request_id').notNull(),
  files: jsonb('files').$type<import('@eat/shared').SiteManifestFile[]>().notNull(),
  message: text('message').notNull(),
  state: text('state', { enum: ['uploading', 'verifying', 'completed'] }).notNull().default('uploading'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  signedUntil: timestamp('signed_until', { withTimezone: true }),
  lease: uuid('lease'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  result: jsonb('result').$type<import('@eat/shared').SiteVersion>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('site_upload_request_idx').on(t.siteId, t.requestId), index('site_upload_expiry_idx').on(t.expiresAt)]);
export const siteBlobs = pgTable('site_blob', {
  siteId: uuid('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  hash: text('hash').notNull(),
  size: integer('size').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('site_blob_hash_idx').on(t.siteId, t.hash)]);
/** Tombstone kept independently of site FK: late PUTs and in-flight sealing need another prefix sweep. */
export const siteCleanups = pgTable('site_cleanup', {
  siteId: uuid('site_id').primaryKey(),
  notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 一次性登录兑换码与受限会话，始终绑定站点、域名和原始平台 Token。 */
export const siteSessions = pgTable('site_session', {
  id: uuid('id').primaryKey().defaultRandom(),
  siteId: uuid('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  purpose: text('purpose', { enum: ['ticket', 'view', 'comment', 'comment_ticket'] }).notNull(),
  tokenId: uuid('token_id').references(() => apiTokens.id, { onDelete: 'cascade' }),
  revision: integer('revision').notNull(),
  host: text('host').notNull().default(''),
  returnPath: text('return_path').notNull().default('/'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [index('site_session_expiry_idx').on(t.expiresAt)]);

export const siteThreads = pgTable('site_thread', {
  id: uuid('id').primaryKey().defaultRandom(),
  siteId: uuid('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id').notNull().references(() => siteVersions.id),
  page: text('page').notNull(),
  anchor: jsonb('anchor').$type<SiteAnchor>().notNull(),
  authorId: uuid('author_id').notNull().references(() => users.id),
  status: text('status', { enum: ['open', 'resolved'] }).notNull().default('open'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('site_thread_page_idx').on(t.siteId, t.page)]);

export const siteComments = pgTable('site_comment', {
  id: uuid('id').primaryKey().defaultRandom(),
  threadId: uuid('thread_id').notNull().references(() => siteThreads.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id').notNull().references(() => siteVersions.id),
  authorId: uuid('author_id').notNull().references(() => users.id),
  content: text('content').notNull(),
  mentions: jsonb('mentions').$type<string[]>().notNull().default([]),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('site_comment_thread_idx').on(t.threadId)]);

export const apiTokens = pgTable(
  'api_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    /** web = 网页登录会话；cli = 设备码授权（CLI / 本地 stdio MCP）；apikey = 用户生成的 API Key（HTTP MCP 接入，决策 55） */
    kind: text('kind', { enum: ['web', 'cli', 'apikey'] }).notNull().default('cli'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('api_token_hash_idx').on(t.tokenHash)],
);

/** 设备码授权流的中间状态，短生命周期 */
export const deviceAuths = pgTable(
  'device_auth',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceCodeHash: text('device_code_hash').notNull(),
    userCode: text('user_code').notNull(),
    status: text('status', { enum: ['pending', 'approved', 'delivered', 'expired'] })
      .notNull()
      .default('pending'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** 授权后暂存的 Token（KEK 加密），CLI 轮询取走后即清空 */
    issuedTokenEncrypted: text('issued_token_encrypted'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('device_auth_code_idx').on(t.deviceCodeHash),
    uniqueIndex('device_auth_user_code_idx').on(t.userCode),
  ],
);

export const environments = pgTable('environment', {
  visibility: text('visibility', { enum: ['team', 'private'] }).notNull().default('team'),
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const envVariables = pgTable(
  'env_variable',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    /** 敏感变量的加密值；非敏感变量此列为空 */
    valueEncrypted: text('value_encrypted'),
    /** 非敏感变量的明文值（secret=false 时使用，平台上可直接查看） */
    valuePlain: text('value_plain'),
    /** 是否敏感：敏感值加密存储、读取需授权并审计；非敏感值明文存储、全员可读 */
    secret: boolean('secret').notNull().default(true),
    description: text('description').notNull().default(''),
    /** 无权限时是否在清单中可见（默认可见：AI 能看懂用途，取值另需权限） */
    visibleWithoutPermission: boolean('visible_without_permission').notNull().default(true),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('env_variable_env_key_idx').on(t.environmentId, t.key)],
);

/** 读值授权：variableId / environmentId 二选一（环境级 = 该环境全部变量） */
export const variableGrants = pgTable(
  'variable_grant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    variableId: uuid('variable_id').references(() => envVariables.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id').references(() => environments.id, {
      onDelete: 'cascade',
    }),
    grantedBy: uuid('granted_by')
      .notNull()
      .references(() => users.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('variable_grant_user_idx').on(t.userId)],
);

export const accessRequests = pgTable(
  'access_request',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    environmentId: uuid('environment_id')
      .notNull()
      .references(() => environments.id, { onDelete: 'cascade' }),
    keys: jsonb('keys').$type<string[]>().notNull(),
    reason: text('reason').notNull(),
    rejectionReason:text('rejection_reason'),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'withdrawn', 'invalid'] })
      .notNull()
      .default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    grantExpiresAt: timestamp('grant_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('access_request_status_idx').on(t.status)],
);

export const skills = pgTable('skill', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id),
  visibility: text('visibility', { enum: ['team', 'granted', 'private'] })
    .notNull()
    .default('team'),
  /** 是否允许对此 skill 发起求助（P1 求助系统入口） */
  allowHelp: boolean('allow_help').notNull().default(false),
  /**
   * 捆绑模式（决策 37）：管理员开启后，所有非管理员成员恒为已订阅、不可退订，
   * eat sync 总会带上；管理员自己不受影响，仍按订阅记录算。要求 visibility='team'。
   */
  bundled: boolean('bundled').notNull().default(false),
  source: text('source', { enum: ['manual', 'experience'] })
    .notNull()
    .default('manual'),
  currentVersion: integer('current_version').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export interface SkillFileRow {
  path: string;
  encoding: 'utf8' | 'base64';
  content: string;
  executable: boolean;
}

export const skillVersions = pgTable(
  'skill_version',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** SKILL.md 正文 */
    content: text('content').notNull(),
    files: jsonb('files').$type<SkillFileRow[]>().notNull().default([]),
    changelog: text('changelog').notNull().default(''),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('skill_version_idx').on(t.skillId, t.version)],
);

export const skillSubscriptions = pgTable(
  'skill_subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    source: text('source', { enum: ['manual', 'template', 'experience'] })
      .notNull()
      .default('manual'),
    /** 对模板派生的 skill 的"排除"标记：用户主动退掉模板里的某一项 */
    excluded: boolean('excluded').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('skill_subscription_user_skill_idx').on(t.userId, t.skillId)],
);

/** 角色模板：管理员预定义的能力套餐 */
export const roleTemplates = pgTable('role_template', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const templateItems = pgTable(
  'template_item',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    templateId: uuid('template_id')
      .notNull()
      .references(() => roleTemplates.id, { onDelete: 'cascade' }),
    itemType: text('item_type', { enum: ['skill', 'mcp_config', 'environment'] }).notNull(),
    itemId: uuid('item_id').notNull(),
  },
  (t) => [uniqueIndex('template_item_idx').on(t.templateId, t.itemType, t.itemId)],
);

/** 成员选用的模板（一人一个，可换可清） */
export const userTemplateSelections = pgTable('user_template_selection', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  templateId: uuid('template_id')
    .notNull()
    .references(() => roleTemplates.id, { onDelete: 'cascade' }),
  selectedAt: timestamp('selected_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 分发的 MCP Server 配置；env/headers 的值可写 ${env:slug/KEY} 引用 */
export const mcpConfigs = pgTable('mcp_config', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  transport: text('transport', { enum: ['stdio', 'http'] }).notNull(),
  command: text('command'),
  args: jsonb('args').$type<string[]>().notNull().default([]),
  url: text('url'),
  /** 仅 http：请求头，凭证放这里。stdio 恒为空（没有 HTTP 请求，这个字段无处可用） */
  headers: jsonb('headers').$type<Record<string, string>>().notNull().default({}),
  /**
   * 仅 stdio：本地进程的环境变量，凭证放这里。http 恒为空——
   * HTTP MCP 客户端靠请求头鉴权，配置里的 env 会被直接忽略，
   * 留着只会让人把凭证填错地方，而且填错是静默失效（尤其经网关分发时）。
   */
  env: jsonb('env').$type<Record<string, string>>().notNull().default({}),
  visibility: text('visibility', { enum: ['team', 'private'] })
    .notNull()
    .default('team'),
  /**
   * 经网关分发（决策 51）：平台代理这个 MCP 服务，成员拿到的是专属 URL，
   * 上游地址与 header 不下发。只对 transport=http 有意义——stdio 是用户机器上的本地进程，
   * 没有可代理的端点，建/改配置时会被强制为 false。
   */
  gatewayEnabled: boolean('gateway_enabled').notNull().default(true),
  /** 工具目录同步状态（仅 transport=http） */
  toolsSyncedAt: timestamp('tools_synced_at', { withTimezone: true }),
  toolsSyncStatus: text('tools_sync_status', { enum: ['idle', 'ok', 'error'] })
    .notNull()
    .default('idle'),
  toolsSyncError: text('tools_sync_error'),
  /** 可选单配置工具调用超时覆盖（毫秒） */
  callTimeoutMs: integer('call_timeout_ms'),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * MCP 订阅关系。决策 50 起自助订阅要审批：成员点订阅先落一条 `pending`，
 * 配置 Owner / 管理员批准后才是 `approved`（= 进入 sync 范围）。
 * `source=admin` 是管理员主动分配（不公开的配置只有这一条路），建行时即 `approved`。
 * 模板派生的订阅没有行（选了模板即生效），只有排除时才写一条 `excluded`。
 */
export const mcpSubscriptions = pgTable(
  'mcp_subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    configId: uuid('config_id')
      .notNull()
      .references(() => mcpConfigs.id, { onDelete: 'cascade' }),
    source: text('source', { enum: ['manual', 'template', 'admin'] }).notNull().default('manual'),
    rejectionReason:text('rejection_reason'),
    status: text('status', { enum: ['pending', 'approved', 'rejected'] })
      .notNull()
      .default('approved'),
    /** 申请理由（自助订阅时填，管理员分配为空） */
    reason: text('reason').notNull().default(''),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** 触发自「CLI/MCP 本人确认」安全开关，仅申请人本人可见可批 */
    selfConfirm: boolean('self_confirm').notNull().default(false),
    excluded: boolean('excluded').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mcp_subscription_user_config_idx').on(t.userId, t.configId),
    index('mcp_subscription_status_idx').on(t.status),
  ],
);

/**
 * 网关接入 token（决策 51）：一行 = 某个用户对某个 MCP 配置的专属 URL。
 * 只存 SHA-256，明文仅在签发那一刻返回一次。
 *
 * **(user, config) 上不设唯一约束**：吊销过的行要留着（旧 URL 必须永久作废，
 * 不能因为重新授权就复活），所以同一对上会有多行，靠 `revoked_at is null` 取当前那条。
 */
export const mcpGatewayTokens = pgTable(
  'mcp_gateway_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    configId: uuid('config_id')
      .notNull()
      .references(() => mcpConfigs.id, { onDelete: 'cascade' }),
    /** 查询用的不可逆指纹，唯一索引，请求进来按它一次命中 */
    tokenHash: text('token_hash').notNull(),
    /**
     * 可逆存储的 token（信封加密，同 KEK）。
     * **这里必须可逆**：用户每次 `eat sync`、每次打开控制台都要能重新拿到同一条 URL，
     * 只存哈希会导致「每次同步都换一个地址」——已配好的客户端全废、多台机器也用不了。
     * 上游凭证本来就以同样方式存在这套 KEK 下，这条 token 不比它更敏感。
     */
    tokenEncrypted: text('token_encrypted').notNull(),
    /** 明文前几位，仅用于界面上认出「这是哪条」与排障，不足以还原 token */
    prefix: text('prefix').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mcp_gateway_token_hash_idx').on(t.tokenHash),
    index('mcp_gateway_token_user_config_idx').on(t.userId, t.configId),
  ],
);

/**
 * 网关调用记录（决策 51）。刻意**不写 audit_log**：那张表是安全事件，
 * 这里是每次工具调用一行的流量数据，量级差几个数量级，混在一起两边都不好查。
 * 照 audit_log 的惯例用裸 uuid 不加外键——配置或用户被删后记录仍要留住，且有保留期自动清理。
 * **只记 method 与工具名，不记 arguments**（里面是业务数据，也可能带密钥）。
 */
export const mcpGatewayCalls = pgTable(
  'mcp_gateway_call',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenId: uuid('token_id'),
    userId: uuid('user_id'),
    configId: uuid('config_id'),
    /** JSON-RPC method，如 initialize / tools/list / tools/call；非 JSON-RPC 请求（GET/DELETE）记 http 动作 */
    method: text('method'),
    /** tools/call 时的 params.name */
    toolName: text('tool_name'),
    /** 上游 HTTP 状态码；网关自己拒掉或上游不可达时为 0 */
    status: integer('status').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    /** 网关侧拒绝或上游失败的简短原因（脱敏后），成功为空 */
    error: text('error'),
    /** 调用入口：gateway=专属网关 URL 直连 / cli=eat mcp call / mcp=云端或本地 /mcp 元工具 */
    entry: text('entry', { enum: ['gateway', 'cli', 'mcp'] })
      .notNull()
      .default('gateway'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('mcp_gateway_call_config_idx').on(t.configId, t.createdAt),
    index('mcp_gateway_call_user_idx').on(t.userId, t.createdAt),
    index('mcp_gateway_call_created_idx').on(t.createdAt),
  ],
);

/** HTTP MCP 工具目录索引（服务端同步缓存，供统一搜索、Schema 查阅、单工具管控开关使用） */
export const mcpToolCatalog = pgTable(
  'mcp_tool_catalog',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    configId: uuid('config_id')
      .notNull()
      .references(() => mcpConfigs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    inputSchema: jsonb('input_schema').$type<Record<string, unknown>>().notNull().default({}),
    outputSchema: jsonb('output_schema').$type<Record<string, unknown> | null>(),
    annotations: jsonb('annotations').$type<Record<string, unknown>>().notNull().default({}),
    enabled: boolean('enabled').notNull().default(true),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
    /** 上游 tools/list 暂未返回时软标记，保留 enabled=false 禁用配置，重新出现时清零 */
    missingAt: timestamp('missing_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('mcp_tool_catalog_config_name_idx').on(t.configId, t.name),
    index('mcp_tool_catalog_config_enabled_idx').on(t.configId, t.enabled),
  ],
);

/** 团队共享数据库实例（管理凭证加密存储） */
export const dbInstances = pgTable('db_instance', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  engine: text('engine', { enum: ['postgres', 'mysql'] }).notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull(),
  adminUser: text('admin_user').notNull(),
  adminPasswordEncrypted: text('admin_password_encrypted').notNull(),
  note: text('note').notNull().default(''),
  // 删除开始后持久阻止新授权；远端成功而平台写回失败时仍可幂等重试。
  cleanupError: text('cleanup_error'),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 库 + 专属账号的分配记录；连接凭证存在记录自身上（决策 91），不再生成环境 */
export const dbAssignments = pgTable(
  'db_assignment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbInstances.id, { onDelete: 'cascade' }),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    dbName: text('db_name').notNull(),
    dbUser: text('db_user').notNull(),
    purpose: text('purpose').notNull(),
    rejectionReason:text('rejection_reason'),
    status: text('status', { enum: ['pending', 'provisioning', 'active', 'failed', 'rejected', 'disabled', 'deleted', 'withdrawn'] })
      .notNull()
      .default('pending'),
    /**
     * 旧版本批准时生成的凭证环境（决策 39）。决策 91 起不再生成、新代码不读不写，
     * 只留给 `pnpm db:migrate` 里的 repair-db-credentials 把存量凭证搬回来——搬完即置空。
     * 线上可能有还没跑过搬迁的库，别在同一个版本里删这一列
     */
    environmentId: uuid('environment_id').references(() => environments.id, { onDelete: 'set null' }),
    /** 分配账号的密码（信封加密，同 EAT_KEK）；主机 / 端口取实例、库名 / 账号取本行。删除分配时清空 */
    passwordEncrypted: text('password_encrypted'),
    error: text('error'),
    decidedBy: uuid('decided_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('db_assignment_requester_idx').on(t.requesterId),
    uniqueIndex('db_assignment_instance_dbname_idx').on(t.instanceId, t.dbName),
  ],
);

/** 旧版可求助登记，仅保留历史表结构；0028 起资料和通知分别使用 user / user_notification。 */
export const helperProfiles = pgTable('helper_profile', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  description: text('description').notNull(),
  webhookUrl: text('webhook_url'),
  webhookSecretEncrypted: text('webhook_secret_encrypted'),
  /** webhook 开关：接收找我的新求助 / 接收我参与求助的新回复 */
  notifyHelp: boolean('notify_help').notNull().default(true),
  notifyReply: boolean('notify_reply').notNull().default(true),
  available: boolean('available').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const helpRequests = pgTable(
  'help_request',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    helperId: uuid('helper_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    skillId: uuid('skill_id').references(() => skills.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    description: text('description').notNull(),
    tried: text('tried').notNull().default(''),
    replyCallbackUrl: text('reply_callback_url'),
    status: text('status', { enum: ['open', 'answered', 'resolved', 'closed'] })
      .notNull()
      .default('open'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('help_request_helper_idx').on(t.helperId), index('help_request_requester_idx').on(t.requesterId)],
);

export const helpMessages = pgTable(
  'help_message',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => helpRequests.id, { onDelete: 'cascade' }),
    senderId: uuid('sender_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('help_message_request_idx').on(t.requestId)],
);

/** 经验沉淀：求助 ↔ 沉淀出的 skill 的关联与配置 */
export const experiences = pgTable('experience', {
  id: uuid('id').primaryKey().defaultRandom(),
  helpRequestId: uuid('help_request_id')
    .notNull()
    .unique()
    .references(() => helpRequests.id, { onDelete: 'cascade' }),
  skillId: uuid('skill_id')
    .notNull()
    .references(() => skills.id, { onDelete: 'cascade' }),
  public: boolean('public').notNull(),
  grantedToRequester: boolean('granted_to_requester').notNull().default(true),
  grantedToHelper: boolean('granted_to_helper').notNull().default(true),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = pgTable(
  'webhook_delivery',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: text('event_type').notNull(),
    targetUrl: text('target_url').notNull(),
    /** 摘要信息（不含敏感正文） */
    summary: text('summary').notNull().default(''),
    status: text('status', { enum: ['pending', 'success', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('webhook_delivery_status_idx').on(t.status)],
);

/** 平台 AI 接入配置（单行；OpenAI 接口范式） */
/** 开放注册设置（单行）：管理员开启后，登录页提供自助注册 */
export const registrationSettings = pgTable('registration_setting', {
  id: uuid('id').primaryKey().defaultRandom(),
  enabled: boolean('enabled').notNull().default(false),
  /** 允许的邮箱后缀（小写、含 @ 前缀）；空数组 = 任意邮箱 */
  allowedEmailSuffixes: jsonb('allowed_email_suffixes').$type<string[]>().notNull().default([]),
  requireBio: boolean('require_bio').notNull().default(false),
  requireNotification: boolean('require_notification').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiSettings = pgTable('ai_setting', {
  id: uuid('id').primaryKey().defaultRandom(),
  apiBaseUrl: text('api_base_url').notNull(),
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  model: text('model').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aiCallLogs = pgTable(
  'ai_call_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: text('purpose').notNull(),
    model: text('model').notNull(),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    status: text('status', { enum: ['success', 'failed'] }).notNull(),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_call_log_purpose_idx').on(t.purpose)],
);

/** Dokploy 接入配置（单行）。项目 / 环境 / SSH key 三项是自助建应用的落点（决策 31） */
export const dokploySettings = pgTable('dokploy_setting', {
  id: uuid('id').primaryKey().defaultRandom(),
  apiUrl: text('api_url').notNull(),
  apiTokenEncrypted: text('api_token_encrypted').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** 自助创建的应用建在 Dokploy 的哪个项目 / 环境下；空串 = 未配置 */
  projectId: text('project_id').notNull().default(''),
  environmentId: text('environment_id').notNull().default(''),
  /** 自助创建的应用绑哪把 SSH key 拉仓库；空串 = 不绑（只能拉公开仓库） */
  sshKeyId: text('ssh_key_id').notNull().default(''),
  /** 自动分配域名的后缀（决策 32）：建应用时绑 `<slug>.<后缀>`；空串 = 不自动分配 */
  domainSuffix: text('domain_suffix').notNull().default(''),
  /** 自动分配的域名是否走 HTTPS（Let's Encrypt） */
  domainHttps: boolean('domain_https').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 应用（决策 31）：与 Dokploy 的 application 一一对应。
 * managed=true 的是平台在 Dokploy 上自动建出来的（Git 源 / SSH key / 构建方式都由平台写入、删除时连带删除）；
 * managed=false 的是管理员挂载的既有 application，构建配置归 Dokploy 侧维护、平台不替它记。
 */
export const apps = pgTable('app', {
  repoVersion: integer('repo_version').notNull().default(1),
  approvedRepoVersion: integer('approved_repo_version'),
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  repoUrl: text('repo_url').notNull().default(''),
  branch: text('branch').notNull().default('main'),
  /** 构建方式；挂载的应用为 null */
  buildType: text('build_type', { enum: ['static', 'dockerfile'] }),
  dockerfile: text('dockerfile').notNull().default('Dockerfile'),
  dockerContextPath: text('docker_context_path').notNull().default(''),
  publishDirectory: text('publish_directory').notNull().default('.'),
  staticSpa: boolean('static_spa').notNull().default(false),
  /** dockerfile 应用的容器监听端口，自动分配的域名把流量转发到它（static 固定 80） */
  port: integer('port').notNull().default(3000),
  /** 创建时自动分配的域名（决策 32）；没配后缀时建的、以及挂载的应用为 null */
  domain: text('domain'),
  /** 分配时是否按 HTTPS 建的（管理员之后改开关不影响已分配的域名，访问地址得按当时的算） */
  domainHttps: boolean('domain_https').notNull().default(false),
  /** Dokploy 上这条域名记录的 id：改端口时要靠它回写 */
  dokployDomainId: text('dokploy_domain_id'),
  dokployApplicationId: text('dokploy_application_id').notNull(),
  description: text('description').notNull().default(''),
  ownerId: uuid('owner_id')
    .notNull()
    .references(() => users.id),
  managed: boolean('managed').notNull().default(true),
  /**
   * 部署授权（决策 31）：用户自建的应用首次部署要管理员放行一次，放行后不再拦。
   * 管理员自己建的 / 挂载的应用创建即视为已授权。
   */
  deployApproved: boolean('deploy_approved').notNull().default(false),
  /** 管理员开启 CLI/MCP 本人确认后，经 CLI/MCP 建应用的部署授权仅由本人确认 */
  deploySelfConfirm: boolean('deploy_self_confirm').notNull().default(false),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  /** 最近一次因未授权被拒的部署尝试：控制台据此把应用标成「待授权」 */
  approvalRequestedAt: timestamp('approval_requested_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const appMembers = pgTable(
  'app_member',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [uniqueIndex('app_member_idx').on(t.appId, t.userId)],
);

/**
 * 部署元数据（决策 30）。部署记录本身与其状态**一律以 Dokploy 的构建记录为准**，这张表只存
 * Dokploy 那边没有的业务信息：谁触发的、从哪触发的。
 * 刻意不存 status / error——那些实时读 Dokploy，在库里存一份必然过期（旧实现就卡在这上面）。
 *
 * 行只增不删：Dokploy 每个应用只保留最近 10 条构建记录（removeLastTenDeployments，硬编码不可配），
 * 超出的连构建日志一起删掉；而「谁在什么时候从哪部署了生产」是平台的合规记录，
 * 不能跟着一起消失，所以元数据留着，列表里显示为 archived。
 */
export const deployments = pgTable(
  'deployment',
  {
    /** 触发时由服务端显式生成，并以 `eat:<id>` 写进 Dokploy 构建记录的 description 供精确认领 */
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    triggeredBy: uuid('triggered_by')
      .notNull()
      .references(() => users.id),
    /** cli = eat deploy / 本地 stdio MCP；console = 控制台按钮；remote = 平台 HTTP MCP 端点（决策 55） */
    source: text('source', { enum: ['cli', 'console', 'remote'] })
      .notNull()
      .default('cli'),
    /**
     * 认领到的 Dokploy 构建记录 id。触发时 Dokploy 还没建出记录（部署是排队执行的），
     * 首次读到就回写；唯一索引保证一条构建记录不会被两行元数据同时认领。
     */
    dokployDeploymentId: text('dokploy_deployment_id'),
    /**
     * 当初是怎么认领上的：tagged = description 里的标记精确匹配；inferred = 按时间推断。
     * 必须记下来——Dokploy v0.30.5 起构建结束后会把 title/description 覆盖成提交信息，标记随之消失，
     * 之后再读只能靠回写的 id 认，没有这一列就分不清「当初精确认过」和「一直是猜的」。
     */
    claim: text('claim', { enum: ['tagged', 'inferred'] }),
    /**
     * 已停用：部署前的本地密钥扫描报告（决策 64 移除扫描后不再写入、也不再读出）。
     * 列刻意保留——存量行里是线上真实的历史记录，删列会连数据一起删掉；不要从这里删掉它，
     * 否则下次 db:generate 会生成一条 DROP COLUMN。
     */
    report: jsonb('report').$type<Record<string, unknown>>(),
    /**
     * 谁、何时在平台上停止了这次部署（决策 90）。Dokploy 把被中断的构建记成 error，
     * 排队中被撤掉的则压根没有构建记录——这两列是平台把它们显示成「已取消」的唯一依据。
     * 停止信号发出后就写（信号到达前构建已跑完的不写）；显示时只把 error 还原成已取消，
     * 所以信号最终没生效、构建照样成功的，仍显示为成功。
     */
    stoppedBy: uuid('stopped_by').references(() => users.id, { onDelete: 'set null' }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('deployment_app_idx').on(t.appId),
    uniqueIndex('deployment_dokploy_idx').on(t.dokployDeploymentId),
  ],
);

export const auditLogs = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id'),
    actorTokenId: uuid('actor_token_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    ip: text('ip'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_action_idx').on(t.action), index('audit_log_created_idx').on(t.createdAt)],
);

/** GitHub integration state. These are mutable work records, not an audit trail. */
export const githubSettings = pgTable('github_setting', {
  id: integer('id').primaryKey().default(1), enabled: boolean('enabled').notNull().default(false),
  organization: text('organization').notNull(), appId: text('app_id').notNull(), clientId: text('client_id').notNull(),
  installationId: text('installation_id').notNull(), clientSecretEncrypted: text('client_secret_encrypted').notNull(),
  privateKeyEncrypted: text('private_key_encrypted').notNull(), organizationId: text('organization_id'),
  revision: uuid('revision').notNull().defaultRandom(), appSlug: text('app_slug'),
  connectionState: text('connection_state').$type<import('@eat/shared').GithubConnectionState>().notNull().default('app_ready'),
  connectionError: text('connection_error').notNull().default(''),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
});
export const githubSetupStates = pgTable('github_setup_state', {
  stateHash: text('state_hash').primaryKey(), browserHash: text('browser_hash').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenId: uuid('token_id').notNull(), kind: text('kind').$type<'manifest' | 'installation'>().notNull(),
  configRevision: uuid('config_revision'), organization: text('organization').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});
export const githubAccounts = pgTable('github_account', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  githubId: text('github_id').notNull().unique(), login: text('login').notNull(),
  version: uuid('version').notNull().defaultRandom(), accessTokenEncrypted: text('access_token_encrypted').notNull(),
  refreshTokenEncrypted: text('refresh_token_encrypted'), expiresAt: timestamp('expires_at', { withTimezone: true }),
  needsAuthorization: boolean('needs_authorization').notNull().default(false),
  orgState: text('org_state').$type<import('@eat/shared').GithubOrgState>().notNull().default('unknown'),
  orgRole: text('org_role'), checkedAt: timestamp('checked_at', { withTimezone: true }),
  error: text('error').notNull().default(''),
});
export const githubOauthStates = pgTable('github_oauth_state', {
  stateHash: text('state_hash').primaryKey(), browserHash: text('browser_hash').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenId: uuid('token_id').notNull(), bindingVersion: text('binding_version'),
  configRevision: uuid('config_revision'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});
export const githubRepositories = pgTable('github_repository', {
  appId: uuid('app_id').primaryKey().references(() => apps.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(), repositoryId: text('repository_id'), fullName: text('full_name'),
  data: jsonb('data').$type<import('@eat/shared').GithubAppInfo>().notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
});
export const githubGrants = pgTable('github_grant', {
  key: text('key').primaryKey(), repositoryId: text('repository_id').notNull(), fullName: text('full_name').notNull(),
  githubId: text('github_id').notNull(), login: text('login').notNull(), userId: uuid('user_id').notNull(),
  previousRole: text('previous_role'), baselineSafe: boolean('baseline_safe').notNull().default(false),
  appliedRole: text('applied_role').notNull(), managed: boolean('managed').notNull().default(false),
  roleChangedAt: timestamp('role_changed_at', { withTimezone: true }),
  prepared: boolean('prepared').notNull().default(true), error: text('error').notNull().default(''),
});
export const githubTasks = pgTable('github_task', {
  key: text('key').primaryKey(), kind: text('kind').notNull(),
  payload: jsonb('payload').$type<{ userId?: string; appId?: string; actorId?: string; version?: number;
    bindingVersion?: string; actorBindingVersion?: string; intentAt?: string; repositoryId?: string; observedRole?: string; role?: import('@eat/shared').GithubRole; grantKey?: string; manual?: boolean }>().notNull(),
  generation: integer('generation').notNull().default(1), state: text('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0), error: text('error').notNull().default(''),
  notification: text('notification').notNull().default(''),
  retryAt: timestamp('retry_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('github_task_retry_idx').on(t.state, t.retryAt)]);

/** Unified approval rounds. Snapshots survive resource deletion; SQL triggers keep
 * source writes and request snapshots in one transaction (0031 migration). */
export const approvalRequests = pgTable('approval_request', {
  id: uuid('id').primaryKey().defaultRandom(),
  type:text('type').notNull(), sourceId:uuid('source_id').notNull(), resourceId:uuid('resource_id').notNull(),
  requesterId:uuid('requester_id').notNull(),ownerId:uuid('owner_id'),groupKey:text('group_key').notNull(),
  round:integer('round').notNull(),latest:boolean('latest').notNull().default(true),
  targetName:text('target_name').notNull(),resourceUrl:text('resource_url').notNull(),reason:text('reason').notNull().default(''),
  details:jsonb('details').$type<Record<string,unknown>>().notNull().default({}),status:text('status').notNull(),
  rejectionReason:text('rejection_reason'),closedReason:text('closed_reason'),execution:text('execution'),executionError:text('execution_error'),
  decidedBy:uuid('decided_by'),createdAt:timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),decidedAt:timestamp('decided_at',{withTimezone:true}),
  remindedAt:timestamp('reminded_at',{withTimezone:true}),notificationError:text('notification_error'),
  selfConfirm:boolean('self_confirm').notNull().default(false),
}, t=>[
  uniqueIndex('approval_request_latest_idx').on(t.groupKey).where(sql`${t.latest}`),
  uniqueIndex('approval_request_pending_idx').on(t.groupKey).where(sql`${t.status}='pending'`),
  index('approval_request_source_idx').on(t.type,t.sourceId),
  index('approval_request_requester_idx').on(t.requesterId,t.createdAt),
  index('approval_request_status_idx').on(t.status,t.createdAt),
]);
export const approvalNotifications=pgTable('approval_notification',{
  id:bigserial('id',{mode:'number'}).primaryKey(),
  requestId:uuid('request_id').notNull().references(()=>approvalRequests.id,{onDelete:'cascade'}),
  event:text('event').notNull(),state:text('state').notNull().default('pending'),attempts:integer('attempts').notNull().default(0),
  retryAt:timestamp('retry_at',{withTimezone:true}).notNull().defaultNow(),lastError:text('last_error'),
  sentTo:jsonb('sent_to').$type<string[]>().notNull().default([]),
},t=>[uniqueIndex('approval_notification_request_id_event_key').on(t.requestId,t.event)]);

/** EAT 建的库首次开放时创建；外部库由管理员登记，不持有库与 owner 账号。 */
export const dbCatalog = pgTable('db_catalog', {
  id: uuid('id').primaryKey().defaultRandom(),
  instanceId: uuid('instance_id').notNull().references(() => dbInstances.id, { onDelete: 'restrict' }),
  assignmentId: uuid('assignment_id').references(() => dbAssignments.id, { onDelete: 'restrict' }),
  source: text('source', { enum: ['eat', 'external'] }).notNull().default('eat'),
  dbName: text('db_name').notNull(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  openedBy: uuid('opened_by').notNull().references(() => users.id),
  open: boolean('open').notNull().default(false),
  schemas: jsonb('schemas').$type<string[]>().notNull().default(['public']),
  creatorRole: text('creator_role'),
  publicCheck: jsonb('public_check').$type<import('@eat/shared').DbPublicCheck>(),
  readRole: text('read_role').notNull(),
  writeRole: text('write_role').notNull(),
  state: text('state', { enum: ['pending', 'active', 'failed'] }).notNull().default('pending'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('db_catalog_instance_name_idx').on(t.instanceId, t.dbName), uniqueIndex('db_catalog_assignment_idx').on(t.assignmentId)]);

/** 每个用户在一个实例上只有一套个人登录凭证；没有授权后仍保留身份。 */
export const dbPersonalRoles = pgTable('db_personal_role', {
  id: uuid('id').primaryKey().defaultRandom(),
  instanceId: uuid('instance_id').notNull().references(() => dbInstances.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  roleName: text('role_name').notNull(),
  passwordEncrypted: text('password_encrypted').notNull(),
  // 当前密码保留到目标 ALTER 与平台写回完成；pending 在重启后幂等恢复。
  pendingPasswordEncrypted: text('pending_password_encrypted'),
  provisioned: boolean('provisioned').notNull().default(false),
  passwordError: text('password_error'),
  /** 已完成的个人登录状态；期望值始终取当前 EAT 用户状态。 */
  loginEnabled: boolean('login_enabled').notNull().default(true),
  syncPending: boolean('sync_pending').notNull().default(false),
  syncError: text('sync_error'),
  syncAttempts: integer('sync_attempts').notNull().default(0),
  syncRetryAt: timestamp('sync_retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('db_personal_role_instance_user_idx').on(t.instanceId, t.userId)]);

export const dbAccessGrants = pgTable('db_access_grant', {
  id: uuid('id').primaryKey().defaultRandom(),
  catalogId: uuid('catalog_id').notNull().references(() => dbCatalog.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  level: text('level', { enum: ['read', 'write'] }).notNull().default('read'),
  state: text('state', { enum: ['pending', 'active', 'failed', 'revoking', 'revoked'] }).notNull().default('pending'),
  error: text('error'),
  grantedBy: uuid('granted_by').notNull().references(() => users.id),
  revokedBy: uuid('revoked_by').references(() => users.id),
  revocationReason: text('revocation_reason'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('db_access_grant_catalog_user_idx').on(t.catalogId, t.userId)]);


/** One management connection per cloud account; both management credentials are envelope encrypted. */
export const aliyunConnections = pgTable('aliyun_connection', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  accountId: text('account_id').notNull().unique(),
  accessKeyIdEncrypted: text('access_key_id_encrypted').notNull(),
  accessKeySecretEncrypted: text('access_key_secret_encrypted').notNull(),
  defaultRegion: text('default_region').notNull().default(''),
  status: text('status', { enum: ['enabled', 'paused'] }).notNull().default('enabled'),
  cleanupState: text('cleanup_state', { enum: ['pending', 'running', 'failed'] }),
  cleanupStage: text('cleanup_stage', { enum: ['verify', 'keys', 'bindings', 'users', 'local'] }),
  cleanupError: text('cleanup_error'),
  cleanupAttempts: integer('cleanup_attempts').notNull().default(0),
  cleanupActorId: uuid('cleanup_actor_id').references(() => users.id),
  cleanupRetryAt: timestamp('cleanup_retry_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const aliyunPermissions = pgTable('aliyun_permission', {
  id: uuid('id').primaryKey().defaultRandom(),
  connectionId: uuid('connection_id').notNull().references(() => aliyunConnections.id, { onDelete: 'cascade' }),
  policyName: text('policy_name').notNull(),
  description: text('description').notNull().default(''),
  cloudExists: boolean('cloud_exists').notNull().default(true),
  open: boolean('open').notNull().default(false),
  purpose: text('purpose').notNull().default(''),
  dataScope: text('data_scope').notNull().default(''),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'restrict' }),
  discoveredAt: timestamp('discovered_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('aliyun_permission_connection_policy_unique').on(t.connectionId, t.policyName)]);

/** Shared by OSS and Aliyun permissions; independent of either capability's settings. */
export const cloudIdentities = pgTable('cloud_identity', {
  cleanupPending: boolean('cleanup_pending').notNull().default(false),
  drift: jsonb('drift').$type<import('@eat/shared').AliyunDriftSnapshot>(),
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: text('account_id').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  ramName: text('ram_name').notNull(),
  cloudUserId: text('cloud_user_id'),
  keyIdEncrypted: text('key_id_encrypted'),
  keySecretEncrypted: text('key_secret_encrypted'),
  keyBaseline: jsonb('key_baseline').$type<string[] | null>(),
  retiringKeyIds: jsonb('retiring_key_ids').$type<string[]>().notNull().default([]),
  keyGeneration: integer('key_generation').notNull().default(0),
  keyTargetGeneration: integer('key_target_generation'),
  keyReadyAt: timestamp('key_ready_at', { withTimezone: true }),
  userEnabled: boolean('user_enabled').notNull().default(true),
  syncPending: boolean('sync_pending').notNull().default(false),
  lastError: text('last_error'),
  syncAttempts: integer('sync_attempts').notNull().default(0),
  nextSyncAt: timestamp('next_sync_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('cloud_identity_account_user_unique').on(t.accountId, t.userId), uniqueIndex('cloud_identity_account_ram_unique').on(t.accountId, t.ramName)]);

export const aliyunGrants = pgTable('aliyun_grant', {
  id: uuid('id').primaryKey().defaultRandom(),
  permissionId: uuid('permission_id').notNull().references(() => aliyunPermissions.id, { onDelete: 'restrict' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  identityId: uuid('identity_id').references(() => cloudIdentities.id, { onDelete: 'restrict' }),
  state: text('state', { enum: ['pending', 'active', 'failed', 'revoking', 'revoked'] }).notNull().default('pending'),
  source: text('source', { enum: ['direct', 'approval', 'self'] }).notNull(),
  error: text('error'),
  grantedBy: uuid('granted_by').notNull().references(() => users.id),
  revokedBy: uuid('revoked_by').references(() => users.id),
  revocationReason: text('revocation_reason'),
  relinquished: boolean('relinquished').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('aliyun_grant_permission_user_unique').on(t.permissionId, t.userId)]);

export const aliyunOperations = pgTable('aliyun_operation', {
  id: uuid('id').primaryKey().defaultRandom(),
  grantId: uuid('grant_id').notNull().references(() => aliyunGrants.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['grant', 'revoke'] }).notNull(),
  state: text('state', { enum: ['pending', 'running', 'failed', 'complete'] }).notNull().default('pending'),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  retryAt: timestamp('retry_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('aliyun_operation_grant_unique').on(t.grantId), index('aliyun_operation_retry_idx').on(t.state, t.retryAt)]);

/** Recovery journal is intentionally independent of cloud_identity: reserve the identity ID before rename. */
export const ossMigrationResults = pgTable('oss_migration_result', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'restrict' }),
  accountId: text('account_id').notNull(),
  identityId: uuid('identity_id').notNull(),
  oldRamName: text('old_ram_name').notNull(),
  targetRamName: text('target_ram_name').notNull(),
  cloudUserId: text('cloud_user_id'),
  stage: text('stage').$type<'preflight' | 'verified' | 'secured' | 'renamed' | 'identity' | 'linked' | 'policy' | 'complete'>().notNull().default('preflight'),
  state: text('state').$type<'running' | 'failed' | 'complete'>().notNull().default('running'),
  error: text('error'),
  attempts: integer('attempts').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const portalApps = pgTable('portal_app', {
  id: uuid('id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  name: text('name').notNull(),
  description: text('description').notNull(),
  logo: text('logo').notNull(),
  loginUrl: text('login_url').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  clientType: text('client_type').notNull(),
  secret: text('secret').notNull(),
  requiresApproval: boolean('requires_approval').notNull(),
  synced: boolean('synced').notNull().default(false),
  retryAt: timestamp('retry_at', { withTimezone: true }).notNull().defaultNow(),
});

export const portalOidcState = pgTable('portal_oidc_state', {
  key: text('key').primaryKey(),
  model: text('model').notNull(),
  payload: jsonb('payload').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
}, t => [index('portal_oidc_expiry').on(t.expiresAt)]);

export const portalSettings = pgTable('portal_settings', {
  id: integer('id').primaryKey(),
  configuration: text('configuration').notNull(),
});
