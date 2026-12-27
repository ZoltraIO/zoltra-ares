// Hosted connector work payloads and due-recheck scheduling.
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { isUtc } from '../../packages/contracts/v1.js';
import type { ConnectorDelivery, ConnectorWorkInput } from '../../packages/p08/actions.js';

function connectorWorkRow(work: ConnectorWorkInput): Record<string, unknown> {
  switch (work.kind) {
    case 'invoice.hold':
      return {
        v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
        action_id: work.action_id, case_id: work.case_id, org_id: work.org_id,
        target_ref: work.target_ref, invoice_name: work.invoice_name,
        expected_revision: work.expected_revision, peer_ref: work.peer_ref, peer_name: work.peer_name,
        approval_ref: work.approval_ref, approval_revision: work.approval_revision,
        request_id: work.request_id,
      };
    case 'invoice.recheck':
      return {
        v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
        action_id: work.action_id, org_id: work.org_id, invoice_name: work.invoice_name,
        peer_ref: work.peer_ref, peer_name: work.peer_name, expected_state: 'held',
      };
    case 'invoice.edited_recheck':
      return {
        v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id,
        kind: 'invoice.edited_recheck', action_id: work.action_id, org_id: work.org_id,
        invoice_name: work.invoice_name,
      };
    case 'ticket.reply':
      return {
        v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
        action_id: work.action_id, case_id: work.case_id, org_id: work.org_id,
        ticket_id: work.ticket_id, body: work.body,
      };
  }
}

// Shared hosted connector queue delivery for the web and worker processes.
// BoundedActions queues typed work inside its own transaction; this inserts
// the payload row without making any native call from the hosted process.
export function hostedConnectorDelivery(labId: string): ConnectorDelivery {
  return {
    async enqueue(db: PoolClient, work: ConnectorWorkInput): Promise<void> {
      const payload = connectorWorkRow(work);
      await db.query(`
        INSERT INTO hosted_connector_work(
          work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload)
        VALUES ($1,$2,$3,$4,$5::uuid,$6,'queued',$7::jsonb)
        ON CONFLICT (work_id) DO NOTHING`, [
        work.work_id, labId, work.kind, work.action_id,
        work.kind === 'invoice.recheck' || work.kind === 'invoice.edited_recheck'
          ? null : work.case_id, work.attempt_id, JSON.stringify(payload),
      ]);
    },
  };
}

// Scheduled next-transition check for confirmed holds and targeted read-only
// rechecks for unresolved edited-hold conflicts: when the stored recheck
// deadline is due, queue one independent billing-reader recheck for the lab
// connector. For an unresolved edited conflict the payload names only the exact
// conflict invoice (which must be a requested target of that hold action), and
// cleared or peer-edited conflicts are never queued. The deterministic work id
// makes repeated claims safe; no new native write is ever queued here. Shared
// by the hosted connector claim route and the durable worker tick.
export async function enqueueHostedDueRechecks(
  pool: Pool, labId: string, nowMs: () => number = () => Date.now(),
): Promise<number> {
  const now = nowMs();
  const { rows } = await pool.query<{
    action_id: string; case_id: string; status: string; next_at: string | null;
    target_ref: string | null; peer_ref: string | null;
    target_name: string | null; capability: string | null;
    reason: string | null; conflict_kind: string | null; conflict_name: string | null;
    edited_outcome: string | null; target_names: unknown;
  }>(`
    SELECT a.action_id, a.case_id::text AS case_id, a.status,
           a.view->'recheck'->>'next_at' AS next_at,
           a.view->'request'->>'target_ref' AS target_ref,
           a.view->'request'->>'peer_ref' AS peer_ref,
           a.view->'request'->'target_names'->>0 AS target_name,
           a.view->'request'->>'capability' AS capability,
           a.view->>'reason' AS reason,
           a.view->'recheck'->'conflict'->>'kind' AS conflict_kind,
           a.view->'recheck'->'conflict'->'current_readback'->>'name' AS conflict_name,
           a.view->'recheck'->'edited_recheck'->>'outcome' AS edited_outcome,
           a.view->'request'->'target_names' AS target_names
    FROM p08_actions a
    WHERE a.lab_id=$1
      AND ((a.capability='bill.hold' AND a.status='executed')
        OR (a.capability IN ('bill.hold','bill.batch_hold') AND a.status='needs_investigation'
            AND a.view->>'reason'='edited'
            AND a.view->'recheck'->'conflict'->>'kind'='edited'))`, [labId]);
  let enqueued = 0;
  for (const row of rows) {
    if (!row.next_at || !isUtc(row.next_at) || Date.parse(row.next_at) > now) continue;
    if (!row.target_ref) continue;
    const target = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/.exec(row.target_ref);
    if (!target) continue;
    let kind: 'invoice.recheck' | 'invoice.edited_recheck';
    let invoiceName: string;
    let peerName: string | null = null;
    let peerRef: string | null = null;
    if (row.status === 'needs_investigation') {
      if (row.reason !== 'edited' || row.conflict_kind !== 'edited') continue;
      if (row.edited_outcome === 'not_held') continue;
      const names = Array.isArray(row.target_names) ? row.target_names : [];
      if (typeof row.conflict_name !== 'string' || row.conflict_name.length === 0) continue;
      if (!names.includes(row.conflict_name)) continue;
      kind = 'invoice.edited_recheck';
      invoiceName = row.conflict_name;
    } else if (row.status === 'executed') {
      if (row.capability !== 'bill.hold' || !row.target_name || target[2] !== row.target_name) continue;
      if (!row.peer_ref) continue;
      const peer = /^([a-z0-9][a-z0-9_-]{0,63}):ap:([A-Za-z0-9][A-Za-z0-9_.-]{0,139})$/.exec(row.peer_ref);
      if (!peer) continue;
      kind = 'invoice.recheck';
      invoiceName = row.target_name;
      peerRef = row.peer_ref;
      peerName = peer[2]!;
    } else {
      continue;
    }
    const { rows: [active] } = await pool.query(`
      SELECT 1 FROM hosted_connector_work
      WHERE lab_id=$1 AND action_id=$2
        AND kind IN ('invoice.recheck','invoice.edited_recheck')
        AND status IN ('queued','claimed','begun') LIMIT 1`, [labId, row.action_id]);
    if (active) continue;
    const workId = kind === 'invoice.edited_recheck'
      ? `work-edited-recheck-${createHash('sha256')
          .update(`${row.action_id}:${row.next_at}:invoice.edited_recheck`).digest('hex').slice(0, 24)}`
      : `work-recheck-${createHash('sha256')
          .update(`${row.action_id}:${row.next_at}`).digest('hex').slice(0, 24)}`;
    const attemptId = `att-${randomUUID()}`;
    const payload = kind === 'invoice.edited_recheck'
      ? connectorWorkRow({
          kind: 'invoice.edited_recheck', work_id: workId, attempt_id: attemptId, lab_id: labId,
          action_id: row.action_id, org_id: target[1]!, invoice_name: invoiceName,
        })
      : connectorWorkRow({
          kind: 'invoice.recheck', work_id: workId, attempt_id: attemptId, lab_id: labId,
          action_id: row.action_id, org_id: target[1]!, invoice_name: invoiceName,
          peer_ref: peerRef!, peer_name: peerName!, expected_state: 'held',
        });
    const inserted = await pool.query(`
      INSERT INTO hosted_connector_work(
        work_id, lab_id, kind, action_id, case_id, attempt_id, status, payload)
      VALUES ($1,$2,$3,$4,null,$5,'queued',$6::jsonb)
      ON CONFLICT (work_id) DO NOTHING`, [
      workId, labId, kind, row.action_id, attemptId, JSON.stringify(payload),
    ]);
    if (inserted.rowCount) enqueued += 1;
  }
  return enqueued;
}
