import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { RequestAction, RequestType } from '../requests/request-types';
import { portalConnection } from './connection';

export async function transaction<T>(c: PoolClient, work: () => Promise<T>) {
  await c.query('BEGIN');
  try {
    const result = await work();
    await c.query('COMMIT');
    return result;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

export async function requestAccess(c: PoolClient, appId: string, user: string, reason: string) {
  portalConnection();
  const {
    rows: [app],
  } = await c.query('SELECT * FROM portal_app WHERE id=$1 FOR UPDATE', [appId]);
  if (!app) throw new NotFoundException('应用不存在');
  if (!app.requires_approval || app.owner_id === user) throw new ConflictException('可以直接进入应用');
  const group = 'portal:' + appId + ':' + user;
  const {
    rows: [old],
  } = await c.query('SELECT status FROM approval_request WHERE group_key=$1 AND latest', [group]);
  if (old?.status === 'pending' || old?.status === 'approved') return;
  await c.query(
    `SELECT eat_request_record('portal',gen_random_uuid(),$1,$2,$3,$4,$5,'/portal',$6,'{}',
    'pending',NULL,NULL,NULL,NULL,now(),NULL,true)`,
    [appId, user, app.owner_id, group, app.name, reason],
  );
}

async function decision(action: RequestAction) {
  portalConnection();
  const { client: c, row, user, decision } = action;
  const {
    rows: [app],
  } = await c.query('SELECT owner_id,requires_approval FROM portal_app WHERE id=$1 FOR UPDATE', [
    row.resource_id,
  ]);
  if (app?.owner_id !== user.id) throw new ForbiddenException('只有当前 owner 能审批');
  if (!app.requires_approval) throw new ConflictException('应用已开放访问');
  const result = await c.query(
    `UPDATE approval_request SET status=$2,decided_by=$3,decided_at=now(),rejection_reason=$4
    WHERE id=$1 AND status='pending' AND EXISTS(SELECT 1 FROM "user" WHERE id=requester_id AND status='active')`,
    [row.id, decision.decision, user.id, decision.reason ?? null],
  );
  if (!result.rowCount) throw new ConflictException('申请状态已变化');
  if (decision.decision === 'approved')
    await c.query('UPDATE portal_app SET synced=false,retry_at=now() WHERE id=$1', [row.resource_id]);
  await c.query('INSERT INTO approval_notification(request_id,event) VALUES($1,$2)', [
    row.id,
    decision.decision,
  ]);
}

const owner = '(SELECT owner_id FROM portal_app WHERE id=r.resource_id)';
export const portalAccessType: RequestType = {
  type: 'portal',
  label: '门户应用访问',
  owner,
  approvable: owner + '=$1',
  resourceExists: 'EXISTS(SELECT 1 FROM portal_app WHERE id=r.resource_id AND requires_approval)',
  invalidReason:
    "CASE WHEN NOT EXISTS(SELECT 1 FROM portal_app WHERE id=r.resource_id AND requires_approval) THEN '应用已开放访问或已移除' END",
  approve: (action) => transaction(action.client, () => decision(action)),
  reject: decision,
  withdraw: async () => {}, // RequestsService writes the withdrawal to the shared request row.
  resubmit: (action) =>
    requestAccess(action.client, action.row.resource_id, action.user.id, action.reason ?? ''),
};
