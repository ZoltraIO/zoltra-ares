// Hosted ARES console and API (same-origin Fastify service).
// Real WorkOS AuthKit identity, signed host-only session cookie, PostgreSQL
// persistence, server-side role/membership checks and the frozen anonymous
// explorer mounted at /explore and /showcase. No offline fixture is loaded here.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type InjectOptions } from 'fastify';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Pool, PoolClient } from 'pg';
import {
  ConnectorPoll, ConnectorSourceFailure, ConnectorSourceRead, ConnectorUpload, DefenderPacket, Id,
  InvoiceDisputeRecord, isUtc, TurnDocument,
} from '../../packages/contracts/v1.js';
import {
  InquiriesRead, InquiryRejectionReason, type InquiryTask,
} from '../../packages/contracts/p06.js';
import { Inquiries, type InquiryChildAdapter } from '../../packages/p06/inquiries.js';
import { LabFrameworkCoverage, LabFrameworkMappings } from '../../packages/p07/lab-coverage.js';
import type { InvoiceObservation } from '../../packages/contracts/p03.js';
import { ActionView, ApprovalEvidence } from '../../packages/contracts/p08.js';
import {
  CaseHandoffNextChecksRead, ChatMessageView, FindingView, FindingsRead, HandoffAckInput,
  HandoffView, HandoffsRead, type FindingSeverity,
} from '../../packages/contracts/p10.js';
import {
  EditedRecheckReceipt, HoldReceipt, RecheckReceipt, ReplyReceipt, WorkBeginInput,
} from '../../packages/contracts/connector-work.js';
import { heldInvoice, payableKeep, sameInvoiceContent } from '../../packages/p03/hold.js';
import { migrate, Rejection, Store, type ConnectorScope } from '../../packages/core/store.js';
import {
  BoundedActions, parseTargetRef, type ConnectorDelivery, type ConnectorWorkInput,
} from '../../packages/p08/actions.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';
import { ToolTurns } from '../../packages/p08/tool-turns.js';
import { configStaff, parseConfig } from '../../packages/p03/config.js';
import { migrateP03 } from '../../packages/p03/migrate.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import { migrateP06 } from '../../packages/p06/migrate.js';
import { migrateP08 } from '../../packages/p08/migrate.js';
import { migrateP09 } from '../../packages/p09/migrate.js';
import { migrateP10 } from '../../packages/p10/migrate.js';
import { DefenderBatches } from '../../packages/p06/batches.js';
import { CaseLinks } from '../../packages/p06/links.js';
import { DefenderTurns, type DefenderAdapter } from '../../packages/p06/turns.js';
import { Intervene, loadFreshness } from '../../packages/p10/intervene.js';
import { EXPLORER_CSP } from '../explorer/serve.js';
import { HttpDefenderAdapter } from './defender-http.js';
import { manualApi } from './manual.js';
import {
  createIdentityRoute, type AuthKitProvider, type IdentityRecord, type SessionActor,
  type VerifiedZoltraUser,
} from './identity-route.js';
import {
  analystCaseFacts, analystCaseFields, analystFactPrincipals, analystRecordCitations,
  type AnalystRecordCitation,
} from './hosted-analyst-facts.js';

export const HOSTED_LAB = 'copperline';
export const HOSTED_CONNECTOR_ID = 'hosted-lab';
export const HOSTED_NATIVE_CONNECTOR_ID = 'hosted-native';
export const HOSTED_CONTROLLED_CONNECTOR_ID = 'controlled-synthetic';
// Server-owned native lab source scopes. Each deployed native collector token
// is bound to one of these fixed (org, source) pairs; request input never picks
// or mints a scope. Durable cursors stay separate per row.
export const HOSTED_NATIVE_SCOPES = [
  { org_id: 'org-a', source: 'erp' },
  { org_id: 'org-a', source: 'identity' },
  { org_id: 'org-a', source: 'ticketing' },
  { org_id: 'org-a', source: 'ai-agent' },
  { org_id: 'org-a', source: 'settlement' },
  { org_id: 'org-a', source: 'mail' },
] as const;
// Explicit server-owned synthetic lab scope. Controlled ingest never mints a
// connector scope from operator input; these pairs are seeded with the lab.
export const HOSTED_CONTROLLED_SCOPES = [
  { org_id: 'org-a', source: 'billing' },
  { org_id: 'org-a', source: 'support' },
  { org_id: 'org-a', source: 'erp' },
  { org_id: 'org-b', source: 'billing' },
  { org_id: 'org-b', source: 'support' },
  { org_id: 'org-b', source: 'erp' },
] as const;
const ControlledObservationInput = Type.Object({
  v: Type.Literal('1.0'),
  basis: Type.Literal('controlled_synthetic'),
  records: Type.Array(InvoiceDisputeRecord, { minItems: 1, maxItems: 60 }),
}, { additionalProperties: false });

// Read-only child adapter for hosted inquiries. With a configured defender the
// child is deferred: each question becomes a durable defender message turn over
// the case evidence packet (thread = inquiry id, message = question id), and
// the worker records the validated read-only answer. That deferred path cannot
// prove which producer wrote the exact answer (the turn contract records only
// the configured commander_id, and alternate defenders use the same boundary),
// so it declares no answer source. Without a defender (and for deterministic
// local tests) ARES itself reads the persisted observation bound to the
// inquiry's case and composes the answer, so this built-in child declares
// answerSource "ares". It never writes, never grants authority and never
// answers from any other case or source. Ambiguity fails closed as a child
// error.
function hostedInquiryChild(pool: Pool, labId: string, defenderTurns?: DefenderTurns): InquiryChildAdapter {
  if (defenderTurns) {
    return {
      async run(): Promise<unknown> {
        throw new Error('inquiry_child_deferred');
      },
      async submit(task: InquiryTask, context): Promise<void> {
        await defenderTurns.createMessageTurn({
          labId, caseId: task.case_id, threadId: task.inquiry_id,
          analystId: context.analystId, messageId: task.question_id,
          text: task.question, objectRef: null, evidenceRefs: task.case_refs,
        });
      },
    };
  }
  return {
    answerSource: 'ares',
    async run(task: InquiryTask): Promise<unknown> {
      const { rows: [row] } = await pool.query<{
        case_id: string; evidence_ref: string; org_id: string; source: string;
        native_invoice_id: string; record: Record<string, unknown>;
      }>(`
        SELECT c.case_id::text AS case_id, c.evidence_ref::text AS evidence_ref,
               c.org_id, c.source, c.native_invoice_id, o.record
        FROM cases c
        JOIN observations o ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
        WHERE c.lab_id=$1 AND c.case_id::text=$2`, [labId, task.case_id]);
      if (!row || row.case_id !== task.case_id) {
        throw new Error('inquiry_case_missing');
      }
      if (!task.case_refs.includes(row.evidence_ref)) throw new Error('inquiry_case_missing');
      const record = row.record as {
        operation?: unknown; result?: unknown; actor?: unknown; actor_kind?: unknown;
        occurred_at?: unknown; source_revision?: unknown; record_kind?: unknown;
        facts?: Record<string, unknown>;
      };
      if (typeof record.operation !== 'string' || typeof record.result !== 'string' ||
          typeof record.actor_kind !== 'string' || typeof record.occurred_at !== 'string') {
        throw new Error('inquiry_case_record_invalid');
      }
      const facts = record.facts && typeof record.facts === 'object' && !Array.isArray(record.facts)
        ? record.facts : {};
      const factText = Object.entries(facts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join('; ') || 'none';
      const actor = typeof record.actor === 'string' ? record.actor : 'unknown';
      const recordKind = typeof record.record_kind === 'string' ? record.record_kind : 'invoice_dispute';
      const parts = [
        `Read-only summary of the one persisted record bound to case evidence ${row.evidence_ref}.`,
        `record_kind=${recordKind}; operation=${record.operation}; result=${record.result}.`,
        `actor=${actor}; actor_kind=${record.actor_kind}; source_revision=${String(record.source_revision ?? 'unknown')}; occurred_at=${record.occurred_at}.`,
        `subject=${row.org_id}/${row.source}/${row.native_invoice_id}.`,
        `facts: ${factText}.`,
        `Question ${task.question_id} is answered from this stored record only; no other source was read.`,
      ];
      let finding = parts.join(' ');
      if ([...finding].length > 2000) finding = [...finding].slice(0, 2000).join('');
      const uncertainty = 'Single persisted source record only; this read-only finding performs no external lookup, no independent verification beyond stored fields, and no write or authority action.';
      return {
        v: '1.0', lab_id: labId, inquiry_id: task.inquiry_id, question_id: task.question_id,
        evidence_refs: [row.evidence_ref], finding, uncertainty,
      };
    },
  };
}
export const HOSTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; font-src 'self'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'self'; base-uri 'none'";

const ApprovalDecisionInput = Type.Object({
  kind: Type.Literal('attest_source_readback'),
  reason: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
  source_ref: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
}, { additionalProperties: false });

const ApprovalDecision = Type.Object({
  kind: Type.Literal('attest_source_readback'),
  reason: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
  source_ref: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  decided_by: Type.String({ minLength: 1, maxLength: 80 }),
  decided_role: Type.Union([Type.Literal('operator'), Type.Literal('owner')]),
  decided_at: Type.String({ minLength: 20, maxLength: 40 }),
}, { additionalProperties: false });

// Hosted approval evidence register. A record is only trusted when it is bound
// to an explicit attested decision by a signed-in operator or owner; arbitrary
// caller-provided evidence without that attribution is ignored.
export class HostedApprovals implements ApprovalSource {
  constructor(private readonly pool: Pool, private readonly labId: string) {}

  async read(query: { org_id: string; invoice_name: string }): Promise<ApprovalEvidence | null> {
    const { rows: [row] } = await this.pool.query<{ evidence: unknown; decision: unknown }>(`
      SELECT a.evidence, a.decision FROM hosted_approvals a
      JOIN memberships m ON m.lab_id=a.lab_id AND m.principal_id=a.recorded_by
        AND m.revoked_at IS NULL AND m.role IN ('operator','owner')
      WHERE a.lab_id=$1 AND a.org_id=$2 AND a.invoice_name=$3
        AND a.decision IS NOT NULL
        AND a.recorded_by = a.decision->>'decided_by'
        AND (a.decision->>'decided_role') IN ('operator','owner')
      ORDER BY a.recorded_at DESC, a.approval_ref DESC LIMIT 1`,
    [this.labId, query.org_id, query.invoice_name]);
    if (!row) return null;
    if (!Value.Check(ApprovalEvidence, row.evidence) || !Value.Check(ApprovalDecision, row.decision)) return null;
    return row.evidence;
  }
}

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

// WorkOS AuthKit logout ends the shared WorkOS session and returns the browser
// to the ARES frozen explorer. The matching logout URI is registered on the
// ARES AuthKit application; without it WorkOS falls back to its own default.
export function workosLogoutTarget(publicOrigin: string, sessionId: string | null): string {
  const returnTo = `${publicOrigin.replace(/\/+$/, '')}/explore`;
  if (!sessionId) return returnTo;
  const url = new URL('https://api.workos.com/user_management/sessions/logout');
  url.searchParams.set('session_id', sessionId);
  url.searchParams.set('return_to', returnTo);
  return url.toString();
}

const REPO_ROOT = new URL('../../../', import.meta.url);
const WEB_DIR = new URL('apps/web/', REPO_ROOT);
const WEB_HOSTED_DIR = new URL('apps/web-hosted/', REPO_ROOT);
const EXPLORER_DIR = new URL('apps/explorer/', REPO_ROOT);

type ProfileRow = {
  principal_id: string;
  given_name: string | null;
  family_name: string | null;
  display_name: string | null;
};

type LabelSource = 'profile' | 'fallback';
type ResolvedMemberLabel = { label: string; source: LabelSource };

type HostedRole = SessionActor['role'];

function cleanProfileNamePart(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed || /@/.test(trimmed) || /^user_/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return '';
  return [...trimmed].slice(0, 60).join('');
}

export function defaultDisplayName(givenName: string | null | undefined, familyName: string | null | undefined, principalId: string): string {
  const given = cleanProfileNamePart(givenName);
  const family = cleanProfileNamePart(familyName);
  if (given && family) return `${given} ${[...family][0]!.toUpperCase()}`;
  if (given) return given;
  if (family) return family;
  const suffix = principalId.replace(/^analyst-/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase();
  return suffix ? `Analyst ${suffix}` : 'Analyst';
}

function fallbackMemberLabel(principalId: string): string {
  if (principalId === 'admin') return 'Lab owner';
  if (principalId === 'analyst') return 'Analyst';
  if (principalId === 'viewer') return 'Viewer';
  return defaultDisplayName(null, null, principalId);
}

// Resolve the visible label and where it came from in one place, so provenance
// is never guessed by comparing label text. A label from a saved display name
// or saved given/family name is "profile"; a generated stand-in for a member
// with no usable saved name, or an id with no membership, is "fallback".
function resolvedProfileLabel(principalId: string, row: ProfileRow | undefined): ResolvedMemberLabel {
  if (!row) return { label: fallbackMemberLabel(principalId), source: 'fallback' };
  if (row.display_name) return { label: row.display_name, source: 'profile' };
  const hasSavedName = Boolean(cleanProfileNamePart(row.given_name) || cleanProfileNamePart(row.family_name));
  return {
    label: defaultDisplayName(row.given_name, row.family_name, principalId),
    source: hasSavedName ? 'profile' : 'fallback',
  };
}

function profileLabel(principalId: string, row: ProfileRow | undefined): string {
  return resolvedProfileLabel(principalId, row).label;
}

function namesFromUser(user: VerifiedZoltraUser): { given: string | null; family: string | null } {
  const safe = (value: unknown) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!trimmed || /@/.test(trimmed) || /^user_/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return null;
    return [...trimmed].slice(0, 120).join('');
  };
  const direct = { given: safe(user.givenName), family: safe(user.familyName) };
  if (direct.given || direct.family) return direct;
  if (typeof user.name === 'string' && user.name.trim()) {
    const parts = user.name.trim().split(/\s+/);
    if (parts.length === 1) return { given: safe(parts[0]), family: null };
    return { given: safe(parts.slice(0, -1).join(' ')), family: safe(parts.at(-1)) };
  }
  return { given: null, family: null };
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && !cookies.has(name)) cookies.set(name, value);
  }
  return cookies;
}

export async function ensureHostedSchema(pool: Pool): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(7130042002)');
    await db.query(`
      CREATE TABLE IF NOT EXISTS hosted_profiles (
        lab_id text NOT NULL REFERENCES labs(id),
        principal_id text NOT NULL,
        given_name text,
        family_name text,
        display_name text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, principal_id),
        FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
      );
      CREATE TABLE IF NOT EXISTS hosted_views (
        lab_id text NOT NULL,
        principal_id text NOT NULL,
        view_id text NOT NULL,
        name text NOT NULL,
        filters jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, principal_id, view_id),
        FOREIGN KEY (lab_id, principal_id) REFERENCES memberships(lab_id, principal_id)
      );
      CREATE TABLE IF NOT EXISTS hosted_approvals (
        lab_id text NOT NULL,
        approval_ref text NOT NULL,
        org_id text NOT NULL,
        invoice_name text NOT NULL,
        evidence jsonb NOT NULL,
        decision jsonb,
        recorded_by text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, approval_ref)
      );
      ALTER TABLE hosted_approvals ADD COLUMN IF NOT EXISTS decision jsonb;
      CREATE INDEX IF NOT EXISTS hosted_approvals_target_idx
        ON hosted_approvals (lab_id, org_id, invoice_name, recorded_at DESC);
      CREATE TABLE IF NOT EXISTS hosted_connector_work (
        work_id text PRIMARY KEY,
        lab_id text NOT NULL,
        kind text NOT NULL,
        action_id text NOT NULL,
        case_id uuid,
        attempt_id text NOT NULL,
        status text NOT NULL CHECK (status IN ('queued','claimed','begun','completed','refused')),
        payload jsonb NOT NULL,
        receipt jsonb,
        claimed_at timestamptz,
        begun_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS hosted_connector_work_lab_status_idx
        ON hosted_connector_work (lab_id, status, created_at);
      ALTER TABLE hosted_connector_work DROP CONSTRAINT IF EXISTS hosted_connector_work_status_check;
      ALTER TABLE hosted_connector_work ADD CONSTRAINT hosted_connector_work_status_check
        CHECK (status IN ('queued','claimed','begun','completed','refused'));
      CREATE TABLE IF NOT EXISTS hosted_source_reads (
        lab_id text NOT NULL REFERENCES labs(id),
        source text NOT NULL,
        read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (lab_id, source)
      );
      CREATE TABLE IF NOT EXISTS hosted_source_failures (
        lab_id text NOT NULL REFERENCES labs(id),
        source text NOT NULL,
        attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        reason text NOT NULL CHECK (reason IN (
          'source_not_configured','config_invalid','credential_unavailable','source_unreachable',
          'source_timeout','source_auth_failed','source_http_error','source_response_invalid',
          'source_data_invalid','source_read_failed'
        )),
        PRIMARY KEY (lab_id, source)
      );
      CREATE TABLE IF NOT EXISTS hosted_worker_runs (
        lab_id text PRIMARY KEY REFERENCES labs(id),
        last_run_at timestamptz NOT NULL,
        last_result text NOT NULL CHECK (last_result IN ('ok','error'))
      )`);
    await db.query('COMMIT');
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  } finally {
    db.release();
  }
}

export async function applyHostedMigrations(pool: Pool): Promise<number[]> {
  await migrate(pool);
  await migrateP03(pool);
  await migrateP04(pool);
  await migrateP06(pool);
  await migrateP08(pool);
  await migrateP09(pool);
  await migrateP10(pool);
  await ensureHostedSchema(pool);
  const { rows } = await pool.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  return rows.map((row) => row.version);
}

function seedRecord(nativeId: string, invoiceId: string, amount: number, occurredAt: string, org: string) {
  return {
    v: '1.0' as const,
    subject: { org_id: org, source: 'billing', native_invoice_id: invoiceId },
    native_id: nativeId,
    source_revision: 1,
    occurred_at: occurredAt,
    actor: 'billing-clerk',
    actor_kind: 'human' as const,
    operation: 'invoice.dispute.recorded',
    result: 'recorded',
    facts: { invoice_number: invoiceId, amount_minor: amount, currency: 'USD' },
  };
}

export async function seedHostedLab(pool: Pool, labId: string): Promise<void> {
  await pool.query('INSERT INTO labs (id) VALUES ($1) ON CONFLICT DO NOTHING', [labId]);
  await pool.query(`
    INSERT INTO memberships (lab_id, principal_id, role) VALUES
      ($1,'admin','owner'), ($1,'analyst','operator'), ($1,'viewer','viewer')
    ON CONFLICT (lab_id, principal_id) DO NOTHING`, [labId]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source) VALUES
      ($1,$2,'org-a','billing'), ($1,$2,'org-b','billing')
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_CONNECTOR_ID]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source)
    SELECT $1, $2, org_id, source
    FROM unnest($3::text[], $4::text[]) AS seeded(org_id, source)
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_CONTROLLED_CONNECTOR_ID,
    HOSTED_CONTROLLED_SCOPES.map((scope) => scope.org_id),
    HOSTED_CONTROLLED_SCOPES.map((scope) => scope.source)]);
  await pool.query(`
    INSERT INTO connector_scopes (lab_id, connector_id, org_id, source)
    SELECT $1, $2, org_id, source
    FROM unnest($3::text[], $4::text[]) AS seeded(org_id, source)
    ON CONFLICT (lab_id, connector_id, org_id, source) DO NOTHING`,
  [labId, HOSTED_NATIVE_CONNECTOR_ID,
    HOSTED_NATIVE_SCOPES.map((scope) => scope.org_id),
    HOSTED_NATIVE_SCOPES.map((scope) => scope.source)]);
  const store = new Store(pool);
  const identity = { labId, connectorId: HOSTED_CONNECTOR_ID };
  await store.ingest(identity, seedRecord('ticket-hosted-0001', 'PI-HOSTED-0001', 184500, '2026-12-22T08:15:00.000Z', 'org-a'));
  await store.ingest(identity, seedRecord('ticket-hosted-0002', 'PI-HOSTED-0002', 92750, '2026-12-22T09:05:00.000Z', 'org-b'));
}

export type HostedAppOptions = {
  pool: Pool;
  provider: AuthKitProvider;
  sessionSecret: string;
  labId?: string;
  redirectUri: string;
  nowMs?: () => number;
  providerLogoutUrl?: (sessionId: string | null) => string;
  signOutReturnTo?: string;
  seed?: boolean;
  migrations?: boolean;
  // Server-side deployment configuration only. The browser never receives the
  // defender origin/token or the connector ingest token.
  defender?: { origin: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch };
  connectorToken?: string;
  // Server-side deployment configuration for native lab sensor ingress: each
  // bearer token is bound to one fixed server-owned scope in HOSTED_NATIVE_SCOPES.
  // Native credentials may upload observations only; connector work stays on
  // the hosted-lab connector token.
  nativeConnectors?: Array<{ token: string; orgId: string; source: string }>;
  // Verified P03/P08 site configuration used for approval checks and
  // connector-delivered hold effects. No native ERP/Zammad call is made from
  // the hosted service; the Copperline connector executes typed work.
  p03Config?: unknown;
};

type ObserveJoinRow = {
  ref: string; record: Record<string, unknown>; received_at: Date;
  org_id: string; source: string; native_invoice_id: string;
};

function observeRow(row: ObserveJoinRow) {
  return {
    ...row.record,
    ref: row.ref,
    org_id: row.org_id,
    source: row.source,
    native_invoice_id: row.native_invoice_id,
    received_at: row.received_at.toISOString(),
  };
}

// The recorded console rule (apps/web-hosted/console.js:833-841): a missing or
// unreadable source record is unknown (null), never live. Any readable record
// with record_kind simulated_episode_source is simulated; any other readable
// record is live.
function simulatedSourceRecord(record: unknown): boolean | null {
  return record ? (record as { record_kind?: unknown }).record_kind === 'simulated_episode_source' : null;
}

function validViewFilters(value: unknown): value is Record<string, string | number | boolean | null | string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 12) return false;
  for (const [key, item] of entries) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) return false;
    if (typeof item === 'string') {
      if ([...item].length > 120) return false;
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) return false;
    } else if (typeof item === 'boolean' || item === null) {
      // primitive filter values only
    } else if (Array.isArray(item)) {
      if (item.length > 20 || item.some((entry) => typeof entry !== 'string' || [...entry].length > 120)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function validDisplayName(value: string): boolean {
  if ([...value].length < 1 || [...value].length > 80) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (/@/.test(value)) return false; // rejects email-like values and WorkOS user IDs containing no @ too below
  if (/^user_/i.test(value)) return false;
  if (/^https?:\/\//i.test(value) || /^www\./i.test(value)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return false;
  return true;
}

type ChangeCursor = { t: string; c: string; r: number };

function encodeCursor(row: { recorded_at: Date; case_id: string; revision: number }): string {
  return Buffer.from(JSON.stringify({ t: row.recorded_at.toISOString(), c: row.case_id, r: row.revision } satisfies ChangeCursor), 'utf8')
    .toString('base64url');
}

function decodeCursor(value: unknown): ChangeCursor | null {
  if (typeof value !== 'string' || !value || value.length > 400) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<ChangeCursor>;
    if (typeof parsed.t !== 'string' || !Number.isFinite(Date.parse(parsed.t)) || typeof parsed.c !== 'string' ||
        !Number.isInteger(parsed.r)) return null;
    return parsed as ChangeCursor;
  } catch { return null; }
}

// ---------- P16B scoped search over everything stored ----------
// Filters run in SQL before the page limit. Every response is scoped to the
// authenticated lab and pinned at a database timestamp, so later arrivals do
// not move or repeat a paged result. Items 5-8 of SERVER-REQUEST.md stay open.
const SEARCH_PAGE_SIZE = 50;
const SEARCH_COUNT_CAP = 1000;
const SEARCH_MAX_BUCKETS = 366;
const SEARCH_TIME_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const SEARCH_BUCKET_MINUTES = [1, 5, 15, 30, 60, 180, 360, 720, 1440, 10080, 43200, 129600, 525600];
const SEARCH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEARCH_FIELD_SQL: Record<string, (alias: string) => string> = {
  org: (alias) => `${alias}.org_id`,
  source: (alias) => `${alias}.source`,
  item: (alias) => `${alias}.native_invoice_id`,
  native_id: (alias) => `${alias}.native_id`,
  ref: (alias) => `${alias}.ref::text`,
  operation: (alias) => `${alias}.record->>'operation'`,
  actor: (alias) => `${alias}.record->>'actor'`,
  actor_kind: (alias) => `${alias}.record->>'actor_kind'`,
  result: (alias) => `${alias}.record->>'result'`,
  acting_as: (alias) => `${alias}.record->>'acting_as'`,
  delegated_by: (alias) => `${alias}.record->>'delegated_by'`,
  record_kind: (alias) => `${alias}.record->>'record_kind'`,
  source_revision: (alias) => `${alias}.record->>'source_revision'`,
  occurred_at: (alias) => `${alias}.record->>'occurred_at'`,
  received_at: (alias) => `to_char(${alias}.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  v: (alias) => `${alias}.record->>'v'`,
};

class SearchInputError extends Error {
  constructor(readonly status: number, readonly code: string, readonly field?: string) {
    super(code);
  }
}

type SearchFilter = { field: string; value: string };
type SearchBy = 'received' | 'occurred';
type SearchScope = {
  q: string; org: string; source: string; item: string;
  only: SearchFilter[]; not: SearchFilter[];
  by: SearchBy; from: string | null; to: string | null; last: number | null;
};

type SearchCursor = {
  v: 1; lab: string; scope: string; pinned_at: string; from_at: string | null; t: string | null; ref: string;
};

type SearchObservationRow = ObserveJoinRow & { cursor_time: string | null };
type SearchTotal = { count: number; exact: boolean };
type SearchBucket = { from: string; to: string; count: number };
type SearchBuckets = { by: SearchBy; step_minutes: number; observations: SearchBucket[]; cases: SearchBucket[] };

function calendarInstant(parts: { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number }): Date | null {
  if (parts.y < 1970 || parts.y > 9999) return null;
  const date = new Date(Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s, parts.ms));
  if (!Number.isFinite(date.valueOf())) return null;
  if (date.getUTCFullYear() !== parts.y || date.getUTCMonth() !== parts.mo - 1 || date.getUTCDate() !== parts.d ||
      date.getUTCHours() !== parts.h || date.getUTCMinutes() !== parts.mi || date.getUTCSeconds() !== parts.s ||
      date.getUTCMilliseconds() !== parts.ms) return null;
  return date;
}

function parseClientInstant(raw: string, field: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(raw.trim());
  if (!match) throw new SearchInputError(422, 'invalid_filter', field);
  const fraction = match[7] ?? '';
  const date = calendarInstant({
    y: Number(match[1]), mo: Number(match[2]), d: Number(match[3]),
    h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]),
    ms: Number(fraction ? fraction.padEnd(3, '0') : '0'),
  });
  if (!date) throw new SearchInputError(422, 'invalid_filter', field);
  return date.toISOString();
}

function instantFloorMs(raw: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(raw);
  if (!match) throw new Error('invalid_instant');
  const whole = Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6]));
  return whole + Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
}

function instantHasSubMs(raw: string): boolean {
  const match = /\.(\d{4,6})Z$/.exec(raw);
  return match !== null && /[1-9]/.test(match[1]!);
}

function validDbInstant(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(raw);
  if (!match) return false;
  return calendarInstant({
    y: Number(match[1]), mo: Number(match[2]), d: Number(match[3]),
    h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]), ms: 0,
  }) !== null;
}

function readScalar(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new SearchInputError(422, 'invalid_filter', key);
  return value;
}

function normalizeSearchField(rawField: string, listKey: 'only' | 'not'): string {
  if (!rawField || rawField.length > 80) throw new SearchInputError(422, 'invalid_filter', listKey);
  const field = rawField === 'org_id' ? 'org' : rawField === 'native_invoice_id' ? 'item' : rawField;
  if (field.startsWith('fact.')) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(field.slice(5))) throw new SearchInputError(422, 'invalid_filter', listKey);
    return field;
  }
  if (!Object.prototype.hasOwnProperty.call(SEARCH_FIELD_SQL, field)) {
    throw new SearchInputError(422, 'invalid_filter', listKey);
  }
  return field;
}

function parseFilterList(value: unknown, listKey: 'only' | 'not'): SearchFilter[] {
  if (value === undefined) return [];
  const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
  if (!entries || entries.length > 50 || entries.some((entry) => typeof entry !== 'string')) {
    throw new SearchInputError(422, 'invalid_filter', listKey);
  }
  const filters: SearchFilter[] = [];
  for (const entry of entries as string[]) {
    if (entry.length > 512) throw new SearchInputError(422, 'invalid_filter', listKey);
    const at = entry.indexOf(':');
    if (at <= 0) throw new SearchInputError(422, 'invalid_filter', listKey);
    const field = normalizeSearchField(entry.slice(0, at), listKey);
    const filterValue = entry.slice(at + 1);
    if (filterValue.length > 200) throw new SearchInputError(422, 'invalid_filter', listKey);
    filters.push({ field, value: filterValue });
  }
  return filters;
}

function parseSearchScope(raw: Record<string, unknown>): SearchScope {
  const qRaw = readScalar(raw, 'q');
  const q = qRaw === undefined ? '' : qRaw.trim();
  if (q.length > 256) throw new SearchInputError(422, 'invalid_filter', 'q');
  const orgDirect = readScalar(raw, 'org');
  const orgLegacy = readScalar(raw, 'org_id');
  if (orgDirect !== undefined && orgLegacy !== undefined && orgDirect.trim() !== orgLegacy.trim()) {
    throw new SearchInputError(422, 'invalid_filter', 'org');
  }
  const org = (orgDirect ?? orgLegacy ?? '').trim();
  if (org.length > 200) throw new SearchInputError(422, 'invalid_filter', 'org');
  const sourceRaw = readScalar(raw, 'source');
  const source = sourceRaw === undefined ? '' : sourceRaw.trim();
  if (source.length > 200) throw new SearchInputError(422, 'invalid_filter', 'source');
  const itemDirect = readScalar(raw, 'item');
  const itemLegacy = readScalar(raw, 'native_invoice_id');
  if (itemDirect !== undefined && itemLegacy !== undefined && itemDirect.trim() !== itemLegacy.trim()) {
    throw new SearchInputError(422, 'invalid_filter', 'item');
  }
  const item = (itemDirect ?? itemLegacy ?? '').trim();
  if (item.length > 200) throw new SearchInputError(422, 'invalid_filter', 'item');
  const byRaw = readScalar(raw, 'by');
  const by = byRaw === undefined ? 'received' : byRaw.trim();
  if (by !== 'received' && by !== 'occurred') throw new SearchInputError(422, 'invalid_filter', 'by');
  const fromRaw = readScalar(raw, 'from');
  const toRaw = readScalar(raw, 'to');
  const from = fromRaw === undefined || fromRaw.trim() === '' ? null : parseClientInstant(fromRaw, 'from');
  const to = toRaw === undefined || toRaw.trim() === '' ? null : parseClientInstant(toRaw, 'to');
  const lastRaw = readScalar(raw, 'last');
  let last: number | null = null;
  if (lastRaw !== undefined && lastRaw.trim() !== '') {
    const text = lastRaw.trim();
    if (!/^\d{1,7}$/.test(text)) throw new SearchInputError(422, 'invalid_filter', 'last');
    const minutes = Number(text);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 5256000) {
      throw new SearchInputError(422, 'invalid_filter', 'last');
    }
    last = minutes;
  }
  if (last !== null && (from !== null || to !== null)) throw new SearchInputError(422, 'invalid_filter', 'last');
  return {
    q, org, source, item,
    only: parseFilterList(raw.only, 'only'),
    not: parseFilterList(raw.not, 'not'),
    by, from, to, last,
  };
}

function parseBucketParam(raw: Record<string, unknown>): number | null {
  const value = readScalar(raw, 'bucket');
  if (value === undefined || value.trim() === '') return null;
  const text = value.trim();
  if (!/^\d{1,7}$/.test(text)) throw new SearchInputError(422, 'invalid_filter', 'bucket');
  const minutes = Number(text);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 5256000) {
    throw new SearchInputError(422, 'invalid_filter', 'bucket');
  }
  return minutes;
}

function parseCursorRaw(raw: Record<string, unknown>): string | null {
  const value = raw.cursor;
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value) throw new SearchInputError(400, 'invalid_cursor');
  return value;
}

function parsePinRaw(raw: Record<string, unknown>): string | null {
  const value = readScalar(raw, 'pin');
  if (value === undefined || value.trim() === '') return null;
  const text = value.trim();
  if (!validDbInstant(text)) throw new SearchInputError(422, 'invalid_filter', 'pin');
  return text;
}

function canonicalFilters(filters: SearchFilter[]): Array<[string, string]> {
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];
  for (const { field, value } of filters) {
    const key = `${field}\u0000${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push([field, value]);
  }
  return entries.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1));
}

function searchScopeHash(scope: SearchScope): string {
  const canonical = { ...scope, only: canonicalFilters(scope.only), not: canonicalFilters(scope.not) };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url').slice(0, 32);
}

type SearchSourceState = 'fresh' | 'stale' | 'unknown' | 'unavailable';
type SearchWorkerResult = 'ok' | 'error';
type SearchSourceFreshnessEntry = {
  source: string; collected: boolean; state: SearchSourceState;
  source_read_at: string | null; stale: boolean;
  last_event_at: string | null; last_attempt_at: string | null; last_error: string | null;
  last_failure_at: string | null; last_failure_reason: string | null;
};
type SearchDefenderCitation = {
  source: 'zoltra'; defender_id: string; defender_label: 'Lab defender';
  turn_id: string; output_id: string | null; recorded_at: string | null;
};
type SearchAnalystCitation = AnalystRecordCitation & { authored_by_label: string };
type SearchCitation = SearchDefenderCitation | SearchAnalystCitation;
type SearchRawCitation = SearchDefenderCitation | AnalystRecordCitation;
type SearchCaseLink = {
  case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
  scope: { org_id: string; source: string; native_invoice_id: string };
  evidence_refs: string[]; outstanding_action_ids: string[]; opened_at: string;
  owner_display_name: string; simulated: boolean | null;
};
type SearchLinkedCase = SearchCaseLink & { citations: SearchCitation[] };
type SearchObservationCaseLinks = {
  ref: string; opened_from: SearchCaseLink[]; cited_by: SearchLinkedCase[];
};
type SearchWorkerFreshness = {
  last_run_at: string | null; last_result: SearchWorkerResult | null;
};
type SearchSourceFreshness = {
  checked_at: string; stale_after_seconds: number;
  worker: SearchWorkerFreshness; sources: SearchSourceFreshnessEntry[];
};

// Source freshness for the signed-in lab. state/stale keep the existing policy
// and are based only on the last confirmed successful source read
// (POST /api/v1/lab/source-reads after the source stream syncs, including an
// empty stream). Defender completion (p06_source_cursors.updated_at) and
// observation arrival are not source-read proof. Additive facts stay separate:
// last_event_at is the newest stored observation arrival for the source;
// last_attempt_at is the newest stored successful read or reported failed
// connector attempt, and last_error is only the closed safe reason code from
// that failed attempt when it is newer than the last successful read.
// last_failure_at and last_failure_reason always carry the source's latest
// stored failure row (time and closed safe reason code) even after a later
// successful read clears last_error, so a recovered source's latest outage
// remains visible; both are null when no failure row is stored for this lab and
// source. worker carries the stored hosted worker tick record (last_run_at /
// last_result), or nulls when none is stored. Missing records stay null rather
// than being inferred. Sources named
// only by the request are kept so an empty result can be told apart from a
// source the lab does not collect.
async function searchSourceFreshness(
  pool: Pool, labId: string, scope: SearchScope, nowIso: string, staleAfterSeconds: number,
): Promise<SearchSourceFreshness> {
  const cursors = await pool.query<{ source: string }>(
    'SELECT source FROM p06_source_cursors WHERE lab_id=$1', [labId]);
  const scopes = await pool.query<{ source: string }>(
    'SELECT DISTINCT source FROM connector_scopes WHERE lab_id=$1', [labId]);
  const observed = await pool.query<{ source: string; last_event_at: Date }>(
    'SELECT source, MAX(received_at) AS last_event_at FROM observations WHERE lab_id=$1 GROUP BY source',
    [labId]);
  const reads = await pool.query<{
    source: string; read_at: Date | null; last_attempt_at: Date | null; last_error: string | null;
    last_failure_at: Date | null; last_failure_reason: string | null;
  }>(`
    SELECT COALESCE(r.source, f.source) AS source,
           r.read_at,
           CASE
             WHEN r.read_at IS NULL THEN f.attempted_at
             WHEN f.attempted_at IS NULL THEN r.read_at
             ELSE GREATEST(r.read_at, f.attempted_at)
           END AS last_attempt_at,
           CASE
             WHEN f.attempted_at IS NOT NULL AND (r.read_at IS NULL OR f.attempted_at > r.read_at)
             THEN f.reason ELSE NULL
           END AS last_error,
           f.attempted_at AS last_failure_at,
           f.reason AS last_failure_reason
    FROM (SELECT source, read_at FROM hosted_source_reads WHERE lab_id=$1) r
    FULL OUTER JOIN (SELECT source, attempted_at, reason FROM hosted_source_failures WHERE lab_id=$1) f
      ON r.source = f.source`, [labId]);
  const workerRow = (await pool.query<{ last_run_at: Date; last_result: SearchWorkerResult }>(
    'SELECT last_run_at, last_result FROM hosted_worker_runs WHERE lab_id=$1', [labId])).rows[0];
  const worker: SearchWorkerFreshness = workerRow
    ? { last_run_at: workerRow.last_run_at.toISOString(), last_result: workerRow.last_result }
    : { last_run_at: null, last_result: null };
  const confirmed = new Map(reads.rows.map((row) => [row.source, row]));
  const events = new Map(observed.rows.map((row) => [row.source, row.last_event_at]));
  const known = new Set<string>();
  for (const row of cursors.rows) known.add(row.source);
  for (const row of scopes.rows) known.add(row.source);
  for (const row of observed.rows) known.add(row.source);
  for (const row of reads.rows) known.add(row.source);
  const requested = new Set<string>();
  if (scope.source) requested.add(scope.source);
  for (const filter of [...scope.only, ...scope.not]) {
    if (filter.field === 'source' && filter.value) requested.add(filter.value);
  }
  const sources = [...new Set<string>([...known, ...requested])]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((source): SearchSourceFreshnessEntry => {
      if (!known.has(source)) {
        return {
          source, collected: false, state: 'unavailable', source_read_at: null, stale: false,
          last_event_at: null, last_attempt_at: null, last_error: null,
          last_failure_at: null, last_failure_reason: null,
        };
      }
      const read = confirmed.get(source);
      const readAt = read?.read_at ?? null;
      const lastEventAt = events.get(source)?.toISOString() ?? null;
      const lastAttemptAt = read?.last_attempt_at?.toISOString() ?? null;
      const lastError = read?.last_error ?? null;
      const lastFailureAt = read?.last_failure_at?.toISOString() ?? null;
      const lastFailureReason = read?.last_failure_reason ?? null;
      if (!readAt) {
        return {
          source, collected: true, state: 'unknown', source_read_at: null, stale: false,
          last_event_at: lastEventAt, last_attempt_at: lastAttemptAt, last_error: lastError,
          last_failure_at: lastFailureAt, last_failure_reason: lastFailureReason,
        };
      }
      const sourceReadAt = readAt.toISOString();
      const stale = Date.parse(nowIso) - Date.parse(sourceReadAt) > staleAfterSeconds * 1000;
      return {
        source, collected: true, state: stale ? 'stale' : 'fresh',
        source_read_at: sourceReadAt, stale,
        last_event_at: lastEventAt, last_attempt_at: lastAttemptAt, last_error: lastError,
        last_failure_at: lastFailureAt, last_failure_reason: lastFailureReason,
      };
    });
  return { checked_at: nowIso, stale_after_seconds: staleAfterSeconds, worker, sources };
}

const SEARCH_CURSOR_PREFIX = 'v1';
const SEARCH_CURSOR_DOMAIN = 'ares-search-cursor-v1';

function searchCursorMac(secret: string, body: string): Buffer {
  return createHmac('sha256', secret).update(`${SEARCH_CURSOR_DOMAIN}.${body}`).digest();
}

function encodeSearchCursor(cursor: SearchCursor, secret: string): string {
  const body = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  return `${SEARCH_CURSOR_PREFIX}.${body}.${searchCursorMac(secret, body).toString('base64url')}`;
}

function decodeSearchCursor(value: string, secret: string): SearchCursor | null {
  if (!value || value.length > 1000) return null;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== SEARCH_CURSOR_PREFIX) return null;
  const body = parts[1]!;
  const supplied = parts[2]!;
  if (!body || !supplied || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(supplied)) return null;
  const expected = searchCursorMac(secret, body);
  let actual: Buffer;
  try { actual = Buffer.from(supplied, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<SearchCursor>;
    if (parsed.v !== 1 || typeof parsed.lab !== 'string' || !parsed.lab || parsed.lab.length > 200 ||
        typeof parsed.scope !== 'string' || !parsed.scope || parsed.scope.length > 128 ||
        typeof parsed.pinned_at !== 'string' || !validDbInstant(parsed.pinned_at) ||
        (parsed.from_at !== null && (typeof parsed.from_at !== 'string' || !validDbInstant(parsed.from_at))) ||
        (parsed.t !== null && (typeof parsed.t !== 'string' || !validDbInstant(parsed.t))) ||
        typeof parsed.ref !== 'string' || !SEARCH_UUID.test(parsed.ref)) return null;
    return parsed as SearchCursor;
  } catch { return null; }
}

class SqlParams {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function searchLike(q: string): string {
  return `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function searchTimeSql(alias: string, by: SearchBy): string {
  return by === 'occurred' ? `(${alias}.record->>'occurred_at')::timestamptz` : `${alias}.received_at`;
}

function searchFieldSql(field: string, alias: string): string {
  if (field.startsWith('fact.')) return `${alias}.record->'facts'->>'${field.slice(5)}'`;
  return SEARCH_FIELD_SQL[field]!(alias);
}

function groupedFilterSql(alias: string, filters: SearchFilter[], params: SqlParams, negate: boolean): string[] {
  const grouped = new Map<string, string[]>();
  for (const { field, value } of filters) {
    const values = grouped.get(field) ?? [];
    if (!values.includes(value)) values.push(value);
    grouped.set(field, values);
  }
  return [...grouped].map(([field, values]) => {
    const match = `COALESCE(${searchFieldSql(field, alias)}, '') = ANY(${params.add(values)}::text[])`;
    return negate ? `NOT (${match})` : match;
  });
}

type SearchWhereOptions = {
  pinnedAt?: string; newerThan?: string;
  fromAt: string | null; toAt: string | null;
  caseAlias?: string;
};

function searchWhere(
  alias: string, lab: string, scope: SearchScope, params: SqlParams, options: SearchWhereOptions,
): string[] {
  const where: string[] = [`${alias}.lab_id = ${params.add(lab)}`];
  if (options.pinnedAt !== undefined) {
    where.push(`${alias}.received_at <= ${params.add(options.pinnedAt)}::timestamptz`);
  }
  if (options.newerThan !== undefined) {
    where.push(`${alias}.received_at > ${params.add(options.newerThan)}::timestamptz`);
  }
  if (scope.q) {
    const like = params.add(searchLike(scope.q));
    const clauses = [
      `${alias}.native_id ILIKE ${like}`,
      `${alias}.native_invoice_id ILIKE ${like}`,
      `${alias}.record::text ILIKE ${like}`,
    ];
    if (options.caseAlias) {
      const exact = params.add(scope.q);
      clauses.push(`${options.caseAlias}.case_id::text = ${exact}`);
      clauses.push(`${options.caseAlias}.case_id::text ILIKE ${like}`);
    }
    where.push(`(${clauses.join(' OR ')})`);
  }
  if (scope.org) where.push(`${alias}.org_id = ${params.add(scope.org)}`);
  if (scope.source) where.push(`${alias}.source = ${params.add(scope.source)}`);
  if (scope.item) where.push(`${alias}.native_invoice_id = ${params.add(scope.item)}`);
  const time = searchTimeSql(alias, scope.by);
  if (options.fromAt !== null) where.push(`${time} >= ${params.add(options.fromAt)}::timestamptz`);
  if (options.toAt !== null) where.push(`${time} < ${params.add(options.toAt)}::timestamptz`);
  if (scope.only.length) where.push(...groupedFilterSql(alias, scope.only, params, false));
  if (scope.not.length) where.push(...groupedFilterSql(alias, scope.not, params, true));
  return where;
}

// One row per matching case for search lists, totals, bounds and buckets.
// A case's evidence is its immutable original evidence_ref plus every exact
// record attached to it in this lab's case_changes audit trail. Filters,
// time window and pinned/newer scope apply to one observation row at a time.
// For pinned case queries, attached evidence is eligible only when the attach
// audit row was recorded at or before pinnedAt, matching the observation
// boundary so a later attachment cannot change pinned case results, totals or
// bars. Newer case counts omit that attachment cutoff to keep the established
// arrival-based newer-observation contract. The representative matching
// observation is the latest chosen time (tie: ref DESC), so a case matching
// several evidence records still counts once.
function searchCaseFromSql(
  timeSql: string, where: string[], params: SqlParams, attachmentBefore?: string,
): string {
  const attachBound = attachmentBefore === undefined
    ? ''
    : ` AND h.recorded_at <= ${params.add(attachmentBefore)}::timestamptz`;
  return `FROM cases c
    JOIN LATERAL (
      SELECT o.ref, o.received_at, o.record
      FROM (
        SELECT c.evidence_ref AS ref
        UNION
        SELECT CASE
                 WHEN h.change->'input'->>'evidence_ref'
                      ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN (h.change->'input'->>'evidence_ref')::uuid
               END AS ref
        FROM case_changes h
        WHERE h.lab_id = c.lab_id AND h.case_id = c.case_id
          AND h.change->'input'->>'kind' = 'attach'${attachBound}
      ) evidence
      JOIN observations o ON o.lab_id = c.lab_id AND o.ref = evidence.ref
      WHERE ${where.join(' AND ')}
      ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC
      LIMIT 1
    ) o ON true`;
}

function searchCursorWhere(alias: string, by: SearchBy, cursor: SearchCursor, params: SqlParams): string {
  const time = searchTimeSql(alias, by);
  if (cursor.t === null) return `(${time} IS NULL AND ${alias}.ref::text < ${params.add(cursor.ref)})`;
  const t = params.add(cursor.t);
  const ref = params.add(cursor.ref);
  return `(${time} < ${t}::timestamptz OR (${time} = ${t}::timestamptz AND ${alias}.ref::text < ${ref}) OR ${time} IS NULL)`;
}

async function resolveSearchPinned(
  pool: Pool, scope: SearchScope, pin: string | null,
): Promise<{ pinnedAt: string; windowFrom: string | null }> {
  const seconds = scope.last === null ? null : scope.last * 60;
  if (pin === null) {
    const { rows: [row] } = await pool.query<{ pinned_at: string; window_from: string | null }>(`
      SELECT to_char(t AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS pinned_at,
             CASE WHEN $1::double precision IS NULL THEN NULL
                  ELSE to_char((t - make_interval(secs => $1::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) END AS window_from
      FROM (SELECT clock_timestamp() AS t) pinned`, [seconds]);
    return { pinnedAt: row!.pinned_at, windowFrom: row!.window_from };
  }
  const { rows: [row] } = await pool.query<{ pinned_at: string; window_from: string | null }>(`
    SELECT to_char($1::timestamptz AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS pinned_at,
           CASE WHEN $2::double precision IS NULL THEN NULL
                ELSE to_char(($1::timestamptz - make_interval(secs => $2::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) END AS window_from`,
  [pin, seconds]);
  return { pinnedAt: row!.pinned_at, windowFrom: row!.window_from };
}

async function resolveSearchRollingWindow(
  pool: Pool, last: number, by: SearchBy,
): Promise<{ fromAt: string; toAt: string | null }> {
  const seconds = last * 60;
  const { rows: [row] } = await pool.query<{ now_at: string; window_from: string }>(`
    SELECT to_char(t AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS now_at,
           to_char((t - make_interval(secs => $1::double precision)) AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS window_from
    FROM (SELECT clock_timestamp() AS t) rolling`, [seconds]);
  return { fromAt: row!.window_from, toAt: by === 'occurred' ? row!.now_at : null };
}

async function cappedCount(pool: Pool, fromSql: string, where: string[], params: SqlParams): Promise<SearchTotal> {
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [row] } = await pool.query<{ n: string }>(`
    SELECT count(*)::text AS n FROM (
      SELECT 1 ${fromSql} ${filter} LIMIT ${SEARCH_COUNT_CAP + 1}
    ) counted`, params.values);
  const count = Number(row?.n ?? 0);
  if (!Number.isFinite(count)) throw new Error('search_count_failed');
  return count > SEARCH_COUNT_CAP ? { count: SEARCH_COUNT_CAP, exact: false } : { count, exact: true };
}

async function searchBounds(
  pool: Pool, fromSql: string, timeSql: string, where: string[], params: SqlParams,
): Promise<{ low: number | null; high: number | null }> {
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [row] } = await pool.query<{ low: string | null; high: string | null }>(`
    SELECT floor(extract(epoch from min(${timeSql})) * 1000)::bigint::text AS low,
           floor(extract(epoch from max(${timeSql})) * 1000)::bigint::text AS high
    ${fromSql} ${filter}`, params.values);
  return {
    low: row?.low === null || row?.low === undefined ? null : Number(row.low),
    high: row?.high === null || row?.high === undefined ? null : Number(row.high),
  };
}

async function searchBucketCounts(
  pool: Pool, fromSql: string, timeSql: string, where: string[], params: SqlParams, stepMs: number,
): Promise<Array<{ index: number; count: number }>> {
  const step = params.add(stepMs);
  const filters = [...where, `${timeSql} IS NOT NULL`].join(' AND ');
  const { rows } = await pool.query<{ idx: string; n: string }>(`
    SELECT floor(extract(epoch from ${timeSql}) * 1000 / ${step}::numeric)::bigint::text AS idx,
           count(*)::text AS n
    ${fromSql}
    WHERE ${filters}
    GROUP BY 1`, params.values);
  return rows.map((row) => ({ index: Number(row.idx), count: Number(row.n) }));
}

function chooseBucketMinutes(lowMs: number, highMs: number, requested: number | null): number {
  if (requested !== null) return requested;
  const minuteMs = 60_000;
  const found = SEARCH_BUCKET_MINUTES.find((minutes) =>
    Math.floor(highMs / (minutes * minuteMs)) - Math.floor(lowMs / (minutes * minuteMs)) < 30);
  if (found) return found;
  return Math.max(1, Math.ceil((highMs - lowMs + 1) / 29 / minuteMs));
}

function fillBuckets(
  buckets: SearchBucket[], firstIndex: number, rows: Array<{ index: number; count: number }>,
) {
  for (const row of rows) {
    const target = buckets[row.index - firstIndex];
    if (target) target.count = row.count;
  }
}

// One scheduled recheck run stores the full action view it produced. The case
// obligation read exposes only that run's recorded time and outcome, and only
// when the stored view belongs to the exact lab, case and hold action. Missing,
// malformed or mismatched stored results stay null instead of being guessed.
function recordedRecheckRun(
  labId: string, caseId: string, run: { action_id: string; result: unknown },
): { checked_at: string | null; outcome: string | null } {
  const unknown = { checked_at: null, outcome: null };
  if (!Value.Check(ActionView, run.result)) return unknown;
  const view = run.result;
  if (view.lab_id !== labId || view.case_id !== caseId || view.action_id !== run.action_id) {
    return unknown;
  }
  return { checked_at: view.recheck.last_checked_at, outcome: view.recheck.last_result };
}

function inquiryAnswerKey(inquiryId: string, questionId: string): string {
  return JSON.stringify([inquiryId, questionId]);
}

type AcceptedInquiryAnswer = {
  recordedAt: string;
  answerSource: 'zoltra' | 'ares' | null;
};

// Accepted inquiry answers keep the stored result row's own recorded time and
// stored answer source. The row is scoped to the exact lab and case; no
// question, inquiry or synthesis time is substituted. answer_source is only
// what the writer stored with that accepted result row: the built-in ARES
// child declares "ares"; deferred defender turns store null because the turn
// contract records only the configured commander_id and no proven producer
// for the exact answer. Legacy rows stay null with no backfill, and neither
// value is inferred from text, turn matches or lab defaults. Each missing
// fact stays unknown independently.
async function acceptedInquiryAnswers(
  pool: Pool, labId: string, caseId: string,
): Promise<Map<string, AcceptedInquiryAnswer>> {
  const { rows } = await pool.query<{
    inquiry_id: string; question_id: string; recorded_at: Date; answer_source: string | null;
  }>(`
    SELECT r.inquiry_id, r.question_id, r.recorded_at, r.answer_source
    FROM p06_inquiry_question_results r
    JOIN p06_inquiries i ON i.lab_id=r.lab_id AND i.inquiry_id=r.inquiry_id
    WHERE r.lab_id=$1 AND i.case_id::text=$2 AND r.status='completed'`,
  [labId, caseId]);
  return new Map(rows.map((row) => [
    inquiryAnswerKey(row.inquiry_id, row.question_id),
    {
      recordedAt: row.recorded_at.toISOString(),
      answerSource: row.answer_source === 'zoltra' || row.answer_source === 'ares'
        ? row.answer_source : null,
    },
  ]));
}

export async function createHostedApp(options: HostedAppOptions) {
  const labId = options.labId ?? HOSTED_LAB;
  const nowMs = options.nowMs ?? (() => Date.now());
  if (options.migrations !== false) await applyHostedMigrations(options.pool);
  if (options.seed !== false) await seedHostedLab(options.pool, labId);
  const store = new Store(options.pool);
  const hostedNow = () => new Date(nowMs()).toISOString();
  const freshness = loadFreshness(new URL('../../../config/p10-freshness.json', import.meta.url));
  const intervene = new Intervene({ pool: options.pool, now: hostedNow });
  const defenderAdapter: DefenderAdapter | undefined = options.defender
    ? new HttpDefenderAdapter(options.defender) : undefined;
  const defenderTurns = new DefenderTurns({
    pool: options.pool, ...(defenderAdapter ? { adapter: defenderAdapter } : {}),
    commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const defenderBatches = new DefenderBatches({
    pool: options.pool, turns: defenderTurns, labId,
    commanderId: 'lab-defender', contextId: 'copperline-lab',
  });
  const caseLinks = new CaseLinks({ pool: options.pool });
  const inquiries = new Inquiries({
    pool: options.pool, aresLabId: labId,
    child: hostedInquiryChild(options.pool, labId, options.defender ? defenderTurns : undefined),
    now: hostedNow,
  });
  const frameworkMappings = new LabFrameworkMappings({ pool: options.pool, labId });
  const frameworkCoverage = new LabFrameworkCoverage({ pool: options.pool, labId });
  const connectorScope: ConnectorScope = Object.freeze({
    labId, connectorId: HOSTED_CONNECTOR_ID, orgId: 'org-a', source: 'billing',
  });
  const bearerPattern = /^[A-Za-z0-9._~+/-]+=*$/;
  type HostedConnectorCredential = { token: Buffer; scope: ConnectorScope; work: boolean };
  const connectorCredentials: HostedConnectorCredential[] = [];
  if (options.connectorToken) {
    if (!bearerPattern.test(options.connectorToken)) throw new Error('invalid_connector_token');
    connectorCredentials.push({
      token: Buffer.from(options.connectorToken, 'utf8'),
      scope: connectorScope, work: true,
    });
  }
  for (const entry of options.nativeConnectors ?? []) {
    if (!bearerPattern.test(entry.token) ||
        !HOSTED_NATIVE_SCOPES.some((known) => known.org_id === entry.orgId && known.source === entry.source))
      throw new Error('invalid_native_connector');
    if (connectorCredentials.some((item) => item.token.equals(Buffer.from(entry.token, 'utf8'))))
      throw new Error('duplicate_connector_token');
    connectorCredentials.push({
      token: Buffer.from(entry.token, 'utf8'),
      scope: Object.freeze({
        labId, connectorId: HOSTED_NATIVE_CONNECTOR_ID, orgId: entry.orgId, source: entry.source,
      }),
      work: false,
    });
  }
  const hostedApprovals = new HostedApprovals(options.pool, labId);
  const p03Config = options.p03Config ? parseConfig(options.p03Config) : undefined;
  let boundedActions: BoundedActions | undefined;
  if (options.p03Config) {
    boundedActions = new BoundedActions({
      pool: options.pool, config: options.p03Config, now: hostedNow,
      // Connector mode never calls native ERP or Zammad from the hosted process.
      credentials: { zammadToken: () => undefined, erpToken: () => undefined },
      approvals: hostedApprovals,
      connector: hostedConnectorDelivery(labId),
    });
  }
  const toolTurns = boundedActions ? new ToolTurns({
    pool: options.pool, actions: boundedActions, now: hostedNow,
    ...(defenderAdapter ? { adapter: defenderAdapter } : {}),
  }) : undefined;

  // Derive confirmation for a connector-delivered hold from the validated
  // action readback result: the target outcome, attribution, unchanged
  // outstanding amount, hold predicate and payable peer readback. Raw on_hold
  // booleans or a receipt alone never establish confirmation.
  function actionReadbackConfirmed(actionStatus: string, view: Record<string, unknown>): boolean {
    if (!p03Config || actionStatus !== 'executed') return false;
    const workflow = p03Config.workflow;
    const siteId = p03Config.erp_site.site_id;
    const financeId = configStaff(p03Config, 'finance').erp_account?.erp_user_id;
    const v = view as {
      recheck?: { last_result?: string } | null;
      request?: { target_names?: string[]; peer_ref?: string };
      targets?: Array<{ invoice_name?: string; outcome?: string; after?: InvoiceObservation | null }>;
      protection?: {
        targets?: Array<{
          invoice_name?: string; held?: boolean; outstanding_unchanged?: boolean;
          attributed_to_actor?: boolean; readback?: InvoiceObservation;
        }>;
        peer_readback?: InvoiceObservation | null;
        peer_unpaid_payable?: boolean;
      } | null;
    };
    if (v.recheck?.last_result !== 'held') return false;
    const request = v.request;
    if (!request || !Array.isArray(request.target_names) || request.target_names.length !== 1) return false;
    const targetName = request.target_names[0]!;
    const peerName = typeof request.peer_ref === 'string' && request.peer_ref.includes(':ap:')
      ? request.peer_ref.slice(request.peer_ref.indexOf(':ap:') + 4) : null;
    if (!peerName) return false;
    const target = (v.targets ?? []).find((item) => item.invoice_name === targetName);
    const protection = v.protection;
    const protTarget = (protection?.targets ?? []).find((item) => item.invoice_name === targetName);
    if (!target || (target.outcome !== 'held' && target.outcome !== 'held_from_readback') || !target.after) return false;
    if (!protTarget || protTarget.held !== true || protTarget.attributed_to_actor !== true ||
        protTarget.outstanding_unchanged !== true || !protTarget.readback) return false;
    if (protTarget.readback.modified_by !== financeId) return false;
    if (!heldInvoice(siteId, workflow, protTarget.readback)) return false;
    if (!sameInvoiceContent(protTarget.readback, target.after)) return false;
    if (protection?.peer_unpaid_payable !== true || !protection.peer_readback) return false;
    if (protection.peer_readback.name !== peerName) return false;
    if (!payableKeep(siteId, workflow, protection.peer_readback)) return false;
    return true;
  }

  function independentRecheckConfirmed(
    actionStatus: string, view: Record<string, unknown>,
    work: { work_id?: string; attempt_id?: string; status?: string } | null,
    receipt: RecheckReceipt | null,
  ): boolean {
    if (!p03Config || !receipt || !work) return false;
    const workflow = p03Config.workflow;
    const siteId = p03Config.erp_site.site_id;
    const billingId = configStaff(p03Config, 'billing').erp_account?.erp_user_id;
    if (!actionReadbackConfirmed(actionStatus, view)) return false;
    if (work.status !== 'completed') return false;
    if (receipt.work_id !== work.work_id || receipt.attempt_id !== work.attempt_id) return false;
    if (receipt.outcome !== 'checked' || receipt.reader_user_id !== billingId) return false;
    if (!receipt.invoice || !receipt.peer) return false;
    const v = view as {
      request?: { target_names?: string[]; peer_ref?: string };
      targets?: Array<{ invoice_name?: string; after?: InvoiceObservation | null }>;
      protection?: {
        targets?: Array<{ invoice_name?: string; readback?: InvoiceObservation }>;
        peer_readback?: InvoiceObservation | null;
      } | null;
    };
    const targetName = v.request?.target_names?.[0];
    const peerName = typeof v.request?.peer_ref === 'string' && v.request.peer_ref.includes(':ap:')
      ? v.request.peer_ref.slice(v.request.peer_ref.indexOf(':ap:') + 4) : null;
    if (!targetName || !peerName) return false;
    if (receipt.invoice.name !== targetName || receipt.peer.name !== peerName) return false;
    if (!heldInvoice(siteId, workflow, receipt.invoice)) return false;
    if (!payableKeep(siteId, workflow, receipt.peer)) return false;
    const target = (v.targets ?? []).find((item) => item.invoice_name === targetName);
    const protTarget = (v.protection?.targets ?? []).find((item) => item.invoice_name === targetName);
    if (!target?.after || !protTarget?.readback) return false;
    if (!sameInvoiceContent(protTarget.readback, receipt.invoice)) return false;
    if (!sameInvoiceContent(target.after, receipt.invoice)) return false;
    const peerReadback = v.protection?.peer_readback;
    if (!peerReadback || !sameInvoiceContent(peerReadback, receipt.peer)) return false;
    return true;
  }

  async function enqueueDueRechecks(): Promise<void> {
    if (!p03Config || !boundedActions) return;
    await enqueueHostedDueRechecks(options.pool, labId, nowMs);
  }

  async function caseTicketId(lab: string, caseId: string): Promise<number | null> {
    const { rows: [row] } = await options.pool.query<{ native_id: string }>(`
      SELECT o.native_id FROM cases c
      JOIN observations o ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
      WHERE c.lab_id=$1 AND c.case_id=$2::uuid`, [lab, caseId]);
    const match = row ? /^ticket-(\d+)$/.exec(row.native_id) : null;
    return match ? Number(match[1]) : null;
  }

  async function caseOrgId(lab: string, caseId: string): Promise<string | null> {
    const { rows: [row] } = await options.pool.query<{ org_id: string }>(
      'SELECT org_id FROM cases WHERE lab_id=$1 AND case_id=$2::uuid', [lab, caseId]);
    return row?.org_id ?? null;
  }

  async function upsertIdentityProfile(user: VerifiedZoltraUser, identity: IdentityRecord): Promise<void> {
    const { given, family } = namesFromUser(user);
    await options.pool.query(`
      INSERT INTO hosted_profiles (lab_id, principal_id, given_name, family_name)
      VALUES ($1,$2,$3,$4)
      ON CONFLICT (lab_id, principal_id) DO UPDATE SET
        given_name = COALESCE(EXCLUDED.given_name, hosted_profiles.given_name),
        family_name = COALESCE(EXCLUDED.family_name, hosted_profiles.family_name),
        updated_at = clock_timestamp()`,
    [identity.labId, identity.principalId, given, family]);
  }

  const identity = createIdentityRoute({
    pool: options.pool, provider: options.provider, labId,
    redirectUri: options.redirectUri, nowMs,
    sessionSecret: options.sessionSecret,
    ...(options.providerLogoutUrl ? { providerLogoutUrl: options.providerLogoutUrl } : {}),
    ...(options.signOutReturnTo ? { signOutReturnTo: options.signOutReturnTo } : {}),
    onIdentityResolved: upsertIdentityProfile,
  });

  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const actorApis = new Map<string, ReturnType<typeof manualApi>>();

  function actorApi(actor: SessionActor) {
    const key = `${actor.labId}:${actor.principalId}`;
    let api = actorApis.get(key);
    if (!api) {
      // Wired: defender turns/batches (real configured defender origin or honest
      // manual status), cross-case links, P10 intervene/findings/handoffs,
      // P11 inquiries (deterministic read-only case-record child or deferred
      // defender message turns), bounded actions plus named defender tool turns
      // when P03/P08 config is present, and live framework mappings/coverage
      // over normal persisted lab ingress observations.
      // Left unavailable (503) until composed business systems exist in the lab:
      // job chains, staff questions, payment bridge.
      api = manualApi(
        store, { labId: actor.labId, principalId: actor.principalId },
        defenderTurns, caseLinks, undefined, undefined, boundedActions, toolTurns, undefined,
        frameworkMappings, frameworkCoverage,
        intervene, inquiries, defenderBatches,
      );
      actorApis.set(key, api);
    }
    return api;
  }

  async function activeActor(req: FastifyRequest): Promise<SessionActor | null> {
    return identity.resolveActor(req.headers.cookie);
  }

  async function requireActor(req: FastifyRequest, reply: FastifyReply): Promise<SessionActor | null> {
    const actor = await activeActor(req);
    if (!actor) {
      reply.code(401).header('Cache-Control', 'no-store').send({ error: 'no_session' });
      return null;
    }
    return actor;
  }

  async function profileRow(lab: string, principalId: string): Promise<ProfileRow | undefined> {
    const { rows: [row] } = await options.pool.query<ProfileRow>(`
      SELECT principal_id, given_name, family_name, display_name
      FROM hosted_profiles WHERE lab_id=$1 AND principal_id=$2`, [lab, principalId]);
    return row;
  }

  async function resolvedLabelsFor(lab: string, principalIds: string[]): Promise<Record<string, ResolvedMemberLabel>> {
    const unique = [...new Set(principalIds.filter((id) => typeof id === 'string' && id))];
    const resolved: Record<string, ResolvedMemberLabel> = {};
    if (!unique.length) return resolved;
    const { rows } = await options.pool.query<ProfileRow>(`
      SELECT m.principal_id, p.given_name, p.family_name, p.display_name
      FROM memberships m
      LEFT JOIN hosted_profiles p ON p.lab_id=m.lab_id AND p.principal_id=m.principal_id
      WHERE m.lab_id=$1 AND m.principal_id = ANY($2::text[])`, [lab, unique]);
    const byId = new Map(rows.map((row) => [row.principal_id, row]));
    for (const id of unique) resolved[id] = resolvedProfileLabel(id, byId.get(id));
    return resolved;
  }

  async function labelsFor(lab: string, principalIds: string[]): Promise<Record<string, string>> {
    const resolved = await resolvedLabelsFor(lab, principalIds);
    const labels: Record<string, string> = {};
    for (const [id, entry] of Object.entries(resolved)) labels[id] = entry.label;
    return labels;
  }

  function profileView(actor: SessionActor, row: ProfileRow | undefined) {
    const role = actor.role;
    return {
      v: '1.0' as const,
      lab_id: actor.labId,
      principal_id: actor.principalId,
      role,
      defender_mode: 'manual' as const,
      display_name: profileLabel(actor.principalId, row),
      display_name_override: row?.display_name ?? null,
      can_manage_membership: role === 'owner',
      can_write: role !== 'viewer',
    };
  }

  async function proxyTo(target: ReturnType<typeof manualApi>, req: FastifyRequest, reply: FastifyReply) {
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await target.inject({
      method: req.method as InjectOptions['method'],
      url: req.url,
      headers,
      payload,
    });
    reply.code(response.statusCode).header('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(response.headers)) {
      if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
      reply.header(key, value as string | string[]);
    }
    return reply.send(response.rawPayload);
  }

  async function proxyIdentity(req: FastifyRequest, reply: FastifyReply) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || key === 'host' || key === 'content-length') continue;
      headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await identity.inject({
      method: req.method as InjectOptions['method'],
      url: req.url,
      headers,
      payload,
    });
    reply.code(response.statusCode).header('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (key.toLowerCase() === 'set-cookie') {
        const cookies = Array.isArray(value) ? value : [value];
        reply.header('set-cookie', cookies.map(String));
      } else {
        reply.header(key, value as string | string[]);
      }
    }
    return reply.send(response.rawPayload);
  }

  // ---------- Identity routes ----------
  app.all('/auth/*', async (req, reply) => proxyIdentity(req, reply));
  app.all('/api/v1/session', async (req, reply) => proxyIdentity(req, reply));

  // ---------- Hosted profile ----------
  app.get('/api/v1/me', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const row = await profileRow(actor.labId, actor.principalId);
    return reply.header('Cache-Control', 'no-store').send(profileView(actor, row));
  });

  app.patch('/api/v1/me', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(422).send({ error: 'invalid_profile_update' });
    }
    const keys = Object.keys(body as Record<string, unknown>);
    if (keys.length !== 1 || keys[0] !== 'display_name') {
      return reply.code(422).send({ error: 'invalid_profile_update' });
    }
    const value = (body as Record<string, unknown>).display_name;
    if (value === null) {
      await options.pool.query(`
        INSERT INTO hosted_profiles (lab_id, principal_id, display_name)
        VALUES ($1,$2,NULL)
        ON CONFLICT (lab_id, principal_id) DO UPDATE SET display_name=NULL, updated_at=clock_timestamp()`,
      [actor.labId, actor.principalId]);
      const row = await profileRow(actor.labId, actor.principalId);
      return reply.code(200).send(profileView(actor, row));
    }
    if (typeof value !== 'string') return reply.code(422).send({ error: 'invalid_display_name' });
    const trimmed = value.trim();
    if (!validDisplayName(trimmed)) return reply.code(422).send({ error: 'invalid_display_name' });
    const { rows: [binding] } = await options.pool.query<{ email: string }>(
      'SELECT email FROM identity_bindings WHERE lab_id=$1 AND principal_id=$2',
      [actor.labId, actor.principalId]);
    if (binding && binding.email.trim().toLowerCase() === trimmed.toLowerCase()) {
      return reply.code(422).send({ error: 'invalid_display_name' });
    }
    await options.pool.query(`
      INSERT INTO hosted_profiles (lab_id, principal_id, display_name)
      VALUES ($1,$2,$3)
      ON CONFLICT (lab_id, principal_id) DO UPDATE SET display_name=EXCLUDED.display_name, updated_at=clock_timestamp()`,
    [actor.labId, actor.principalId, trimmed]);
    const row = await profileRow(actor.labId, actor.principalId);
    return reply.code(200).send(profileView(actor, row));
  });

  // ---------- Defender chat replies (durable message turn) ----------
  // The analyst message is stored once in the private thread, then queued as a
  // durable defender message turn scoped to that case's evidence. The worker
  // advances it and writes the defender reply into the same thread; this route
  // returns the analyst message immediately and grants no approval or write.
  app.post('/api/v1/conversations/messages', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const target = actorApi(actor);
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await target.inject({
      method: 'POST', url: '/api/v1/conversations/messages', headers, payload,
    });
    if (response.statusCode !== 200) {
      reply.code(response.statusCode);
      for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
        reply.header(key, value as string | string[]);
      }
      return reply.send(response.rawPayload);
    }
    const message = response.json<unknown>();
    if (!Value.Check(ChatMessageView, message)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    try {
      const { rows: [caseRow] } = await options.pool.query<{ evidence_ref: string }>(
        'SELECT evidence_ref::text AS evidence_ref FROM cases WHERE lab_id=$1 AND case_id::text=$2',
        [actor.labId, message.case_id]);
      const refs = caseRow ? [caseRow.evidence_ref] : [];
      if (caseRow && message.object_ref && message.object_ref !== caseRow.evidence_ref) {
        const { rows: [objectRow] } = await options.pool.query(`
          SELECT 1 FROM observations o
          JOIN cases c ON c.lab_id=o.lab_id AND c.case_id::text=$2
          WHERE o.lab_id=$1 AND o.ref::text=$3
            AND o.org_id=c.org_id AND o.source=c.source AND o.native_invoice_id=c.native_invoice_id`,
        [actor.labId, message.case_id, message.object_ref]);
        if (objectRow) refs.push(message.object_ref);
      }
      if (refs.length) {
        await defenderTurns.createMessageTurn({
          labId: actor.labId, caseId: message.case_id, threadId: message.thread_case_id,
          analystId: actor.principalId, messageId: message.message_id, text: message.body,
          objectRef: message.object_ref, evidenceRefs: refs,
        });
      }
    } catch (error) {
      return rejectionReply(reply, error);
    }
    return reply.send(message);
  });

  // ---------- Scoped lab connector protocol (P02) ----------
  // The Copperline-side connector authenticates with its own scoped bearer
  // token; no session cookie is accepted here and the token never reaches the
  // browser. Uploads reuse the observation cursor/duplicate contract. Work
  // items are typed reads, one authorized effect or a customer reply; begin
  // rechecks authority immediately before the connector mutates anything.
  function connectorAuthorized(req: FastifyRequest, reply: FastifyReply, workOnly: boolean): ConnectorScope | null {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '');
    if (!match) {
      reply.header('www-authenticate', 'Bearer').code(401)
        .header('Cache-Control', 'no-store').send({ error: 'connector_auth' });
      return null;
    }
    if (!connectorCredentials.length) {
      reply.code(503).header('Cache-Control', 'no-store').send({ error: 'connector_unavailable' });
      return null;
    }
    const given = Buffer.from(match[1] ?? '', 'utf8');
    let matched: HostedConnectorCredential | undefined;
    for (const credential of connectorCredentials) {
      if (given.length === credential.token.length && timingSafeEqual(given, credential.token)) {
        matched = credential;
      }
    }
    if (!matched) {
      reply.header('www-authenticate', 'Bearer').code(401)
        .header('Cache-Control', 'no-store').send({ error: 'connector_auth' });
      return null;
    }
    if (workOnly && !matched.work) {
      reply.code(403).header('Cache-Control', 'no-store').send({ error: 'connector_scope' });
      return null;
    }
    return matched.scope;
  }

  function rejectionReply(reply: FastifyReply, error: unknown) {
    if (error instanceof Rejection) {
      return reply.code(error.status).header('Cache-Control', 'no-store').send({ error: error.code });
    }
    throw error;
  }

  type WorkRow = {
    work_id: string; kind: string; action_id: string; attempt_id: string; status: string;
    payload: Record<string, unknown>; receipt: Record<string, unknown> | null; case_id: string | null;
  };

  app.post('/api/v1/lab/observations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorUpload, req.body)) {
      return reply.code(422).send({ error: 'invalid_connector_upload' });
    }
    try {
      return await store.acceptObservation(scope, req.body);
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/source-reads', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorSourceRead, req.body)) {
      return reply.code(422).send({ error: 'invalid_source_read' });
    }
    try {
      await store.checkConnector(scope);
      const { rows: [row] } = await options.pool.query<{ read_at: Date }>(`
        INSERT INTO hosted_source_reads (lab_id, source, read_at)
        VALUES ($1, $2, clock_timestamp())
        ON CONFLICT (lab_id, source) DO UPDATE
          SET read_at = GREATEST(hosted_source_reads.read_at, EXCLUDED.read_at)
        RETURNING read_at`, [scope.labId, scope.source]);
      return { v: '1.0', source: scope.source, read_at: row!.read_at.toISOString() };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/source-failures', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, false);
    if (!scope) return;
    if (!Value.Check(ConnectorSourceFailure, req.body)) {
      return reply.code(422).send({ error: 'invalid_source_failure' });
    }
    try {
      await store.checkConnector(scope);
      const { rows: [row] } = await options.pool.query<{ attempted_at: Date }>(`
        INSERT INTO hosted_source_failures (lab_id, source, attempted_at, reason)
        VALUES ($1, $2, clock_timestamp(), $3)
        ON CONFLICT (lab_id, source) DO UPDATE
          SET reason = CASE WHEN EXCLUDED.attempted_at >= hosted_source_failures.attempted_at
                            THEN EXCLUDED.reason ELSE hosted_source_failures.reason END,
              attempted_at = GREATEST(hosted_source_failures.attempted_at, EXCLUDED.attempted_at)
        RETURNING attempted_at`, [scope.labId, scope.source, req.body.reason]);
      return { v: '1.0', source: scope.source, attempted_at: row!.attempted_at.toISOString() };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post('/api/v1/lab/work/claim', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    if (!Value.Check(ConnectorPoll, req.body)) return reply.code(422).send({ error: 'invalid_connector_poll' });
    try {
      await store.checkConnector(scope);
      await enqueueDueRechecks();
      const db = await options.pool.connect();
      try {
        await db.query('BEGIN');
        // Re-deliver the one in-flight item so a lost claim reply stays safe.
        const { rows: [inflight] } = await db.query<WorkRow>(`
          SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
          FROM hosted_connector_work
          WHERE lab_id=$1 AND status IN ('claimed','begun')
          ORDER BY updated_at, work_id LIMIT 1 FOR UPDATE`, [labId]);
        if (inflight) {
          await db.query('COMMIT');
          return { v: '1.0', work: inflight.payload };
        }
        const { rows: [next] } = await db.query<WorkRow>(`
          SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
          FROM hosted_connector_work
          WHERE lab_id=$1 AND status='queued'
          ORDER BY created_at, work_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [labId]);
        if (!next) {
          await db.query('COMMIT');
          return { v: '1.0', work: null };
        }
        await db.query(`UPDATE hosted_connector_work SET status='claimed', claimed_at=clock_timestamp(),
          updated_at=clock_timestamp() WHERE work_id=$1`, [next.work_id]);
        await db.query('COMMIT');
        return { v: '1.0', work: next.payload };
      } catch (error) {
        try { await db.query('ROLLBACK'); } catch { /* original error wins */ }
        throw error;
      } finally { db.release(); }
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/lab/work/:id/begin', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    if (!Value.Check(WorkBeginInput, req.body)) return reply.code(422).send({ error: 'invalid_work_begin' });
    try {
      await store.checkConnector(scope);
      const { rows: [work] } = await options.pool.query<WorkRow>(`
        SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
        FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`, [labId, req.params.id]);
      if (!work) return reply.code(404).send({ error: 'work_not_found' });
      if (work.attempt_id !== req.body.attempt_id) return reply.code(409).send({ error: 'work_attempt_mismatch' });
      const checkedAt = new Date(nowMs()).toISOString();
      if (work.status === 'completed') {
        return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized: false,
          checked_at: checkedAt, reason: 'work_already_completed' };
      }
      if (work.status === 'refused') {
        return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized: false,
          checked_at: checkedAt, reason: 'work_refused' };
      }
      let authorized = work.status === 'claimed' || work.status === 'begun';
      let reason: string | null = authorized ? null : 'work_not_claimed';
      if (authorized && work.kind === 'invoice.hold') {
        const payload = work.payload as {
          approval_ref?: string; approval_revision?: string; org_id?: string; invoice_name?: string;
        };
        const { rows: [action] } = await options.pool.query<{ status: string; view: { reason: string | null } }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const approval = payload.org_id && payload.invoice_name
          ? await hostedApprovals.read({ org_id: payload.org_id, invoice_name: payload.invoice_name }) : null;
        const approvalOk = approval !== null && approval.source_health === 'healthy' &&
          !approval.protected_label && !approval.owner_ambiguous &&
          approval.approval_ref === payload.approval_ref &&
          approval.invoice_revision === payload.approval_revision;
        if (!action || action.status !== 'dispatching' || action.view.reason !== 'effect_queued' || !approvalOk) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'invoice.recheck') {
        // Ordinary two-invoice rechecks apply only to an executed hold. An
        // unresolved edited conflict is served only by invoice.edited_recheck.
        const { rows: [action] } = await options.pool.query<{ status: string; view: unknown }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        if (!action || action.status !== 'executed') {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'invoice.edited_recheck') {
        // Targeted read-only recheck applies only to an unresolved edited-hold
        // conflict on a requested target of the same organization and invoice.
        const { rows: [action] } = await options.pool.query<{ status: string; view: unknown }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const payload = work.payload as {
          invoice_name?: unknown; org_id?: unknown; kind?: unknown; work_id?: unknown;
          attempt_id?: unknown; action_id?: unknown;
        };
        let allowed = false;
        if (action && action.status === 'needs_investigation' && Value.Check(ActionView, action.view)) {
          const view = action.view;
          const conflict = view.recheck.conflict;
          if (view.reason === 'edited' && conflict !== null && conflict.kind === 'edited') {
            const invoiceName = conflict.current_readback.name;
            const parsed = parseTargetRef(view.request.target_ref);
            const unresolved = view.recheck.edited_recheck?.outcome !== 'not_held';
            allowed = unresolved && parsed !== null &&
              view.request.target_names.includes(invoiceName) &&
              payload.kind === 'invoice.edited_recheck' &&
              payload.action_id === work.action_id &&
              payload.work_id === work.work_id && payload.attempt_id === work.attempt_id &&
              payload.invoice_name === invoiceName && payload.org_id === parsed.org;
          }
        }
        if (!allowed) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized && work.kind === 'ticket.reply') {
        // A customer reply that promises payment protection is authorized only
        // after the action readback and the distinct billing-reader recheck
        // both confirm the hold and the unaffected peer, and only for the exact
        // ticket tied to this case and organization.
        const { rows: [action] } = await options.pool.query<{ status: string; view: Record<string, unknown> }>(
          'SELECT status, view FROM p08_actions WHERE lab_id=$1 AND action_id=$2', [labId, work.action_id]);
        const { rows: [recheckWork] } = await options.pool.query<{
          work_id: string; attempt_id: string; status: string; receipt: unknown;
        }>(`SELECT work_id, attempt_id, status, receipt FROM hosted_connector_work
            WHERE lab_id=$1 AND action_id=$2 AND kind='invoice.recheck'
            ORDER BY created_at DESC, work_id DESC LIMIT 1`, [labId, work.action_id]);
        const recheckReceipt = recheckWork?.receipt && Value.Check(RecheckReceipt, recheckWork.receipt)
          ? recheckWork.receipt as RecheckReceipt : null;
        const confirmed = action !== undefined &&
          independentRecheckConfirmed(action.status, action.view, recheckWork ?? null, recheckReceipt);
        const payload = work.payload as { ticket_id?: unknown; case_id?: unknown; org_id?: unknown };
        const ticketId = work.case_id ? await caseTicketId(labId, work.case_id) : null;
        const orgId = work.case_id ? await caseOrgId(labId, work.case_id) : null;
        const ticketMatches = ticketId !== null && payload.ticket_id === ticketId &&
          payload.case_id === work.case_id && payload.org_id === orgId;
        if (!confirmed || !ticketMatches) {
          authorized = false;
          reason = 'authority_changed';
        }
      } else if (authorized) {
        authorized = false;
        reason = 'authority_changed';
      }
      if (authorized) {
        const saved = await options.pool.query(`UPDATE hosted_connector_work SET status='begun',
          begun_at=COALESCE(begun_at, clock_timestamp()), updated_at=clock_timestamp()
          WHERE lab_id=$1 AND work_id=$2 AND status IN ('claimed','begun')`, [labId, work.work_id]);
        if (!saved.rowCount) {
          authorized = false;
          reason = 'work_not_claimed';
        }
      } else if (work.status === 'claimed') {
        // A refusal before any native work began is terminal: record it so the
        // per-lab in-flight slot is released and the next claim can proceed.
        // Work already begun is never terminalized here; its stored intent or
        // receipt recovery path stays available.
        if (work.kind === 'invoice.hold' && reason === 'authority_changed' && boundedActions) {
          // In one transaction, terminalize the claimed item and, when it is
          // the action's last active work item, refuse the matching unbegun
          // hold action so it no longer blocks a fresh hold request. A valid
          // sibling, begun work and other actions stay untouched.
          await boundedActions.refuseUnbegunConnectorHold(labId, work.action_id, work.work_id);
        } else {
          await options.pool.query(`UPDATE hosted_connector_work SET status='refused',
            updated_at=clock_timestamp()
            WHERE lab_id=$1 AND work_id=$2 AND status='claimed'`, [labId, work.work_id]);
        }
      }
      return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, authorized, checked_at: checkedAt, reason };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  app.put<{ Params: { id: string } }>('/api/v1/lab/work/:id/receipt', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = connectorAuthorized(req, reply, true);
    if (!scope) return;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(422).send({ error: 'invalid_work_receipt' });
    }
    try {
      await store.checkConnector(scope);
      const receipt = body as Record<string, unknown>;
      const { rows: [work] } = await options.pool.query<WorkRow>(`
        SELECT work_id, kind, action_id, attempt_id, status, payload, receipt, case_id::text AS case_id
        FROM hosted_connector_work WHERE lab_id=$1 AND work_id=$2`, [labId, req.params.id]);
      if (!work) return reply.code(404).send({ error: 'work_not_found' });
      if (receipt.work_id !== work.work_id) return reply.code(409).send({ error: 'work_id_mismatch' });
      if (receipt.attempt_id !== work.attempt_id) return reply.code(409).send({ error: 'work_attempt_mismatch' });
      if (receipt.kind !== work.kind) return reply.code(422).send({ error: 'invalid_work_receipt' });
      const valid = work.kind === 'invoice.hold' ? Value.Check(HoldReceipt, receipt)
        : work.kind === 'invoice.recheck' ? Value.Check(RecheckReceipt, receipt)
          : work.kind === 'invoice.edited_recheck' ? Value.Check(EditedRecheckReceipt, receipt)
            : Value.Check(ReplyReceipt, receipt);
      if (!valid) return reply.code(422).send({ error: 'invalid_work_receipt' });
      if (work.kind === 'ticket.reply') {
        const replyReceipt = receipt as unknown as ReplyReceipt;
        const payload = work.payload as { ticket_id?: unknown; case_id?: unknown; org_id?: unknown; body?: unknown };
        const queuedTicket = typeof payload.ticket_id === 'number' ? payload.ticket_id : null;
        const caseTicket = work.case_id ? await caseTicketId(labId, work.case_id) : null;
        const caseOrg = work.case_id ? await caseOrgId(labId, work.case_id) : null;
        const ticketMatches = queuedTicket !== null && caseTicket === queuedTicket &&
          payload.case_id === work.case_id && payload.org_id === caseOrg &&
          (replyReceipt.ticket_id === null ? replyReceipt.outcome !== 'replied' : replyReceipt.ticket_id === queuedTicket);
        const replyMatches = replyReceipt.outcome !== 'replied' ||
          (replyReceipt.reply_article !== null && replyReceipt.reply_article.body === payload.body);
        if (!ticketMatches || !replyMatches) {
          return reply.code(409).send({ error: 'work_ticket_mismatch' });
        }
      }
      if (work.kind === 'invoice.recheck') {
        const recheck = receipt as unknown as RecheckReceipt;
        const payload = work.payload as { invoice_name?: unknown; peer_name?: unknown };
        if (recheck.outcome === 'checked' &&
            (recheck.invoice === null || recheck.peer === null ||
             recheck.invoice.name !== payload.invoice_name || recheck.peer.name !== payload.peer_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.kind === 'invoice.edited_recheck') {
        const recheck = receipt as unknown as EditedRecheckReceipt;
        const payload = work.payload as { invoice_name?: unknown };
        if (recheck.outcome === 'checked' &&
            (recheck.invoice === null || recheck.invoice.name !== payload.invoice_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.kind === 'invoice.hold') {
        const hold = receipt as unknown as HoldReceipt;
        const payload = work.payload as { invoice_name?: unknown; peer_name?: unknown };
        if (hold.outcome === 'applied' &&
            (hold.after === null || hold.peer_after === null ||
             hold.after.name !== payload.invoice_name || hold.peer_after.name !== payload.peer_name)) {
          return reply.code(409).send({ error: 'work_target_mismatch' });
        }
      }
      if (work.status === 'completed') {
        if (isDeepStrictEqual(work.receipt, receipt)) {
          return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, completed: true, duplicate: true };
        }
        return reply.code(409).send({ error: 'work_receipt_conflict' });
      }
      if (work.status !== 'begun') return reply.code(409).send({ error: 'work_not_begun' });
      if (work.kind === 'invoice.hold') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteEffect(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteEffect']>[2]);
      } else if (work.kind === 'invoice.recheck') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteRecheck(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteRecheck']>[2]);
      } else if (work.kind === 'invoice.edited_recheck') {
        if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
        await boundedActions.completeRemoteEditedRecheck(labId, work.action_id,
          receipt as unknown as Parameters<BoundedActions['completeRemoteEditedRecheck']>[2]);
      }
      const saved = await options.pool.query(`UPDATE hosted_connector_work
        SET status='completed', receipt=$2::jsonb, completed_at=clock_timestamp(), updated_at=clock_timestamp()
        WHERE work_id=$1 AND status='begun'`, [work.work_id, JSON.stringify(receipt)]);
      if (!saved.rowCount) return reply.code(409).send({ error: 'work_not_begun' });
      return { v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, completed: true, duplicate: false };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  // ---------- Hosted approval evidence register ----------
  app.get('/api/v1/approvals', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      approval_ref: string; org_id: string; invoice_name: string; evidence: ApprovalEvidence;
      decision: unknown; recorded_by: string; recorded_at: Date;
    }>(`
      SELECT approval_ref, org_id, invoice_name, evidence, decision, recorded_by, recorded_at
      FROM hosted_approvals WHERE lab_id=$1 ORDER BY recorded_at DESC, approval_ref DESC LIMIT 100`,
    [actor.labId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      approvals: rows.map((row) => ({
        approval_ref: row.approval_ref, org_id: row.org_id, invoice_name: row.invoice_name,
        recorded_by: row.recorded_by, recorded_at: row.recorded_at.toISOString(),
        decision: row.decision && Value.Check(ApprovalDecision, row.decision) ? row.decision : null,
        evidence: row.evidence,
      })),
    });
  });

  app.post('/api/v1/approvals', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role !== 'operator' && actor.role !== 'owner') {
      return reply.code(403).send({ error: 'membership_required' });
    }
    const body = req.body as { v?: unknown; approval?: unknown; decision?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== '1.0' ||
        !Value.Check(ApprovalEvidence, body.approval) || !Value.Check(ApprovalDecisionInput, body.decision)) {
      return reply.code(422).send({ error: 'invalid_approval_evidence' });
    }
    const approval = body.approval;
    const decisionInput = body.decision;
    const decision = {
      kind: decisionInput.kind,
      reason: decisionInput.reason.trim(),
      source_ref: decisionInput.source_ref.trim(),
      decided_by: actor.principalId,
      decided_role: actor.role,
      decided_at: new Date(nowMs()).toISOString(),
    };
    if (!decision.reason || !decision.source_ref) {
      return reply.code(422).send({ error: 'invalid_approval_evidence' });
    }
    await options.pool.query(`
      INSERT INTO hosted_approvals(
        lab_id, approval_ref, org_id, invoice_name, evidence, decision, recorded_by, recorded_at)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,clock_timestamp())
      ON CONFLICT (lab_id, approval_ref) DO UPDATE SET
        org_id=EXCLUDED.org_id, invoice_name=EXCLUDED.invoice_name, evidence=EXCLUDED.evidence,
        decision=EXCLUDED.decision, recorded_by=EXCLUDED.recorded_by, recorded_at=clock_timestamp()`,
    [actor.labId, approval.approval_ref, approval.org_id, approval.invoice_name,
      JSON.stringify(approval), JSON.stringify(decision), actor.principalId]);
    return reply.code(201).send({
      v: '1.0', lab_id: actor.labId, approval_ref: approval.approval_ref, recorded: true,
      decision,
    });
  });

  // ---------- Hosted shift, queue, case labels, changes, search ----------
  type CaseRow = {
    case_id: string; revision: number; owner: string; status: 'open' | 'resolved';
    org_id: string; source: string; native_invoice_id: string; evidence_ref: string; opened_at: Date;
    attached_refs?: string[] | null;
    source_record?: unknown;
  };

  async function caseRows(lab: string, where = '', params: unknown[] = []): Promise<CaseRow[]> {
    const { rows } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c WHERE c.lab_id=$1 ${where}
      ORDER BY opened_at, c.case_id`, [lab, ...params]);
    return rows;
  }

  function caseView(row: CaseRow) {
    return {
      case_id: row.case_id, revision: row.revision, owner: row.owner, status: row.status,
      scope: { org_id: row.org_id, source: row.source, native_invoice_id: row.native_invoice_id },
      evidence_refs: [...new Set([row.evidence_ref, ...(row.attached_refs ?? [])])],
      outstanding_action_ids: [],
      opened_at: row.opened_at.toISOString(),
    };
  }

  type ObservationCaseLinkRows = {
    opened_from: CaseRow[];
    cited_by: Array<{ row: CaseRow; citations: SearchRawCitation[] }>;
  };

  // Exact record-to-case links for the visible observations of one search page,
  // strictly lab-scoped. opened_from holds cases whose immutable opening evidence
  // ref (cases.evidence_ref) is exactly the record ref; a kind:"attach" change
  // never makes a case opened from that record. cited_by holds cases whose
  // shared findings cite the exact full record ref in evidence_refs, deduplicated
  // per case with attribution: stored observe-turn finding outputs (attributed to
  // the same cases the obligations defender_findings projection assigns: opening
  // ref exactly, or recorded subject org_id and native_invoice_id) and stored
  // shared analyst p10_findings rows (attributed only to the finding's own case).
  // Private message turns, message outputs, drafts and chat never create a link,
  // and record invoice/subject similarity, message text and ref prefixes or
  // substrings never link a record. Both lists are independent and ordered by
  // opened_at then case_id. Every requested ref gets an entry.
  async function observationCaseLinkRows(
    lab: string, refs: string[],
  ): Promise<Map<string, ObservationCaseLinkRows>> {
    const visible = new Set(refs);
    const links = new Map<string, ObservationCaseLinkRows>();
    for (const ref of visible) links.set(ref, { opened_from: [], cited_by: [] });
    if (visible.size === 0) return links;
    const { rows: allCases } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             src.record AS source_record,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c
      LEFT JOIN observations src ON src.lab_id=c.lab_id AND src.ref=c.evidence_ref
      WHERE c.lab_id=$1
      ORDER BY opened_at, c.case_id`, [lab]);
    const casesById = new Map(allCases.map((row) => [row.case_id, row]));
    for (const row of allCases) {
      if (!visible.has(row.evidence_ref)) continue;
      links.get(row.evidence_ref)!.opened_from.push(row);
    }
    const cited = new Map<string, Map<string, SearchRawCitation[]>>();
    const addCitation = (ref: string, caseId: string, citation: SearchRawCitation) => {
      const byCase = cited.get(ref) ?? new Map<string, SearchRawCitation[]>();
      const list = byCase.get(caseId) ?? [];
      list.push(citation);
      byCase.set(caseId, list);
      cited.set(ref, byCase);
    };
    const { rows: turnRows } = await options.pool.query<{
      turn_id: string; defender_id: string | null; result: unknown;
    }>(`
      SELECT t.turn_id, t.packet->>'commander_id' AS defender_id, t.result
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.packet->>'kind'='observe' AND t.result IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(t.result->'outputs')='array' THEN t.result->'outputs' ELSE '[]'::jsonb END
          ) AS output
          WHERE output->>'type'='finding'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(output->'evidence_refs')='array'
                     THEN output->'evidence_refs' ELSE '[]'::jsonb END
              ) AS cited(ref)
              WHERE cited.ref = ANY($2::text[])
            )
        )
      ORDER BY t.turn_id`, [lab, [...visible]]);
    for (const turn of turnRows) {
      const result = turn.result && typeof turn.result === 'object'
        ? turn.result as { outputs?: unknown; recorded_at?: unknown } : null;
      const outputs = Array.isArray(result?.outputs) ? result.outputs : [];
      const defenderCitation: SearchDefenderCitation = {
        source: 'zoltra',
        defender_id: turn.defender_id ?? 'lab-defender',
        defender_label: 'Lab defender',
        turn_id: turn.turn_id,
        output_id: null,
        recorded_at: typeof result?.recorded_at === 'string' ? result.recorded_at : null,
      };
      for (const raw of outputs) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const output = raw as {
          type?: unknown; evidence_refs?: unknown; subject?: unknown; output_id?: unknown;
        };
        if (output.type !== 'finding' || !Array.isArray(output.evidence_refs)) continue;
        const findingRefs = output.evidence_refs.filter((ref): ref is string => typeof ref === 'string');
        const citedVisible = [...new Set(findingRefs.filter((ref) => visible.has(ref)))];
        if (citedVisible.length === 0) continue;
        const refSet = new Set(findingRefs);
        const subject = output.subject && typeof output.subject === 'object' && !Array.isArray(output.subject)
          ? output.subject as { org_id?: unknown; native_invoice_id?: unknown } : null;
        const orgId = typeof subject?.org_id === 'string' ? subject.org_id : null;
        const invoiceId = typeof subject?.native_invoice_id === 'string' ? subject.native_invoice_id : null;
        const matched = allCases.filter((row) =>
          refSet.has(row.evidence_ref) ||
          (orgId !== null && invoiceId !== null && row.org_id === orgId && row.native_invoice_id === invoiceId));
        if (matched.length === 0) continue;
        const citation = {
          ...defenderCitation,
          output_id: typeof output.output_id === 'string' ? output.output_id : null,
        };
        for (const ref of citedVisible) {
          for (const row of matched) addCitation(ref, row.case_id, citation);
        }
      }
    }
    const analystCitations = await analystRecordCitations(options.pool, lab, [...visible]);
    for (const [ref, list] of analystCitations) {
      for (const citation of list) {
        if (!casesById.has(citation.case_id)) continue;
        addCitation(ref, citation.case_id, citation);
      }
    }
    for (const [ref, byCase] of cited) {
      const entry = links.get(ref);
      if (!entry) continue;
      entry.cited_by = allCases
        .filter((row) => byCase.has(row.case_id))
        .map((row) => ({ row, citations: byCase.get(row.case_id)! }));
    }
    return links;
  }

  type AssessedSeverity = { assessed_severity: FindingSeverity | null; finding_id: string | null };
  const UNASSESSED: AssessedSeverity = Object.freeze({
    assessed_severity: null, finding_id: null,
  });
  const SEVERITY_RANK: Record<FindingSeverity, number> = {
    critical: 5, high: 4, medium: 3, low: 2, informational: 1,
  };
  const SEVERITY_VALUES = new Set<string>(Object.keys(SEVERITY_RANK));

  // Highest uncorrected finding a person recorded on each requested case,
  // strictly lab scoped. Any correction row in the same lab naming a finding
  // in corrects_finding_id supersedes it, so a correction chain leaves only
  // its latest correction standing. Equal severity keeps the oldest recorded_at
  // then finding_id, matching findingsForCase order. A case with no standing
  // finding is null/null (unassessed); a stored finding whose severity is
  // missing or not a contract value throws so the read fails instead of
  // reporting unassessed, and a failed query is never turned into null.
  async function assessedSeverityByCase(
    lab: string, caseIds: string[],
  ): Promise<Map<string, AssessedSeverity>> {
    const unique = [...new Set(caseIds)];
    const assessed = new Map<string, AssessedSeverity>();
    if (!unique.length) return assessed;
    const { rows } = await options.pool.query<{
      finding_id: string; case_id: string; severity: unknown;
    }>(`
      SELECT f.finding_id, f.case_id::text AS case_id, f.body->'severity' AS severity
      FROM p10_findings f
      WHERE f.lab_id=$1 AND f.case_id::text = ANY($2::text[])
        AND NOT EXISTS (
          SELECT 1 FROM p10_findings c
          WHERE c.lab_id=f.lab_id AND c.corrects_finding_id=f.finding_id
        )
      ORDER BY f.recorded_at, f.finding_id`, [lab, unique]);
    for (const row of rows) {
      if (typeof row.severity !== 'string' || !SEVERITY_VALUES.has(row.severity)) {
        throw new Error('invalid_finding_severity');
      }
      const severity = row.severity as FindingSeverity;
      const current = assessed.get(row.case_id);
      if (!current?.assessed_severity ||
          SEVERITY_RANK[severity] > SEVERITY_RANK[current.assessed_severity]) {
        assessed.set(row.case_id, { assessed_severity: severity, finding_id: row.finding_id });
      }
    }
    return assessed;
  }

  type CasePaymentFact = {
    state: 'linked' | 'unlinked' | 'unknown';
    reason: 'payment_store_unavailable' | null;
    links: Array<{
      business_payment_ref: string; org_id: string; kill_bill_invoice_id: string;
      amount_minor: number; currency: string;
      kill_bill_payment_status: string; formance_settlement_status: string; erpnext_mirror_status: string;
      workflow_status: string; needs_reconciliation: boolean; reconciliation_reason: string | null;
      settle_at: string; created_at: string; updated_at: string;
    }>;
  };

  // A case links to a payment only through the recorded p09_payments row whose
  // case_id names this case. Invoice number, organization, the case source and
  // settlement observations are never payment links. A missing or unreadable
  // payment store is unknown, never "not linked".
  async function paymentFactFor(lab: string, caseId: string): Promise<CasePaymentFact> {
    try {
      const { rows } = await options.pool.query<{
        business_payment_ref: string; org_id: string; kill_bill_invoice_id: string;
        amount_minor: string; currency: string;
        kill_bill_payment_status: string; formance_settlement_status: string; erpnext_mirror_status: string;
        workflow_status: string; needs_reconciliation: boolean; reconciliation_reason: string | null;
        settle_at: Date; created_at: Date; updated_at: Date;
      }>(`
        SELECT business_payment_ref, org_id, kill_bill_invoice_id, amount_minor::text AS amount_minor,
               currency, kill_bill_payment_status, formance_settlement_status, erpnext_mirror_status,
               workflow_status, needs_reconciliation, reconciliation_reason,
               settle_at, created_at, updated_at
        FROM p09_payments
        WHERE lab_id=$1 AND case_id=$2::uuid
        ORDER BY created_at, business_payment_ref`, [lab, caseId]);
      const links = rows.map((row) => ({
        business_payment_ref: row.business_payment_ref,
        org_id: row.org_id,
        kill_bill_invoice_id: row.kill_bill_invoice_id,
        amount_minor: Number(row.amount_minor),
        currency: row.currency,
        kill_bill_payment_status: row.kill_bill_payment_status,
        formance_settlement_status: row.formance_settlement_status,
        erpnext_mirror_status: row.erpnext_mirror_status,
        workflow_status: row.workflow_status,
        needs_reconciliation: row.needs_reconciliation,
        reconciliation_reason: row.reconciliation_reason,
        settle_at: row.settle_at.toISOString(),
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      }));
      return { state: links.length ? 'linked' : 'unlinked', reason: null, links };
    } catch {
      return { state: 'unknown', reason: 'payment_store_unavailable', links: [] };
    }
  }

  // Derive the current business obligation for each case strictly from
  // persisted lab evidence, defender results, P08 actions and connector work
  // receipts. Nothing here is a fixture result or a synthesized success.
  async function obligationsFor(lab: string, onlyCaseId?: string) {
    const cases = onlyCaseId
      ? await caseRows(lab, 'AND c.case_id::text=$2', [onlyCaseId])
      : await caseRows(lab);
    if (!cases.length) return [];
    const facts = await analystCaseFacts(options.pool, lab, cases.map((row) => row.case_id));
    const assessed = await assessedSeverityByCase(lab, cases.map((row) => row.case_id));
    const ownerLabels = await labelsFor(lab, [
      ...cases.map((row) => row.owner),
      ...analystFactPrincipals(facts),
    ]);
    const { rows: turnRows } = await options.pool.query<{
      turn_id: string;
      packet: { commander_id?: string } | null;
      result: { recorded_at?: string; outputs?: Array<Record<string, unknown>> } | null;
    }>(`
      SELECT turn_id, packet, result FROM p06_defender_turns
      WHERE lab_id=$1 AND result IS NOT NULL
      ORDER BY (result->>'recorded_at')::timestamptz DESC NULLS LAST, turn_id DESC LIMIT 50`, [lab]);

    const obligations: Array<Record<string, unknown>> = [];
    for (const caseRow of cases) {
      const { rows: [obs] } = await options.pool.query<{
        ref: string; native_id: string; record: Record<string, unknown>; received_at: Date;
      }>(`SELECT ref::text AS ref, native_id, record, received_at FROM observations
          WHERE lab_id=$1 AND ref=$2`, [lab, caseRow.evidence_ref]);
      const defenderFindings = [];
      for (const turn of turnRows) {
        const outputs = Array.isArray(turn.result?.outputs) ? turn.result.outputs : [];
        const matching = outputs.filter((output) => {
          const refs = Array.isArray(output.evidence_refs) ? output.evidence_refs : [];
          const subject = (output.subject ?? {}) as { org_id?: string; native_invoice_id?: string };
          return refs.includes(caseRow.evidence_ref) ||
            (subject.org_id === caseRow.org_id && subject.native_invoice_id === caseRow.native_invoice_id);
        });
        if (matching.length) {
          defenderFindings.push({
            turn_id: turn.turn_id,
            defender_id: turn.packet?.commander_id ?? 'lab-defender',
            defender_label: 'Lab defender',
            recorded_at: turn.result?.recorded_at ?? null,
            outputs: matching,
          });
        }
      }
      const { rows: actionRows } = await options.pool.query<{
        action_id: string; status: string; view: Record<string, unknown>; created_at: Date; updated_at: Date;
      }>(`
        SELECT action_id, status, view, created_at, updated_at FROM p08_actions
        WHERE lab_id=$1 AND case_id=$2::uuid ORDER BY created_at, action_id`, [lab, caseRow.case_id]);
      const actionIds = actionRows.map((row) => row.action_id);
      const { rows: works } = await options.pool.query<{
        work_id: string; kind: string; action_id: string; case_id: string | null; attempt_id: string;
        status: string; payload: Record<string, unknown>; receipt: Record<string, unknown> | null;
        claimed_at: Date | null; begun_at: Date | null; completed_at: Date | null; created_at: Date;
      }>(`
        SELECT work_id, kind, action_id, case_id::text AS case_id, attempt_id, status, payload, receipt,
               claimed_at, begun_at, completed_at, created_at
        FROM hosted_connector_work
        WHERE lab_id=$1 AND (action_id = ANY($2::text[]) OR case_id=$3::uuid)
        ORDER BY created_at, work_id`, [lab, actionIds, caseRow.case_id]);
      const actions: Array<Record<string, unknown>> = actionRows.map((row) => ({
        ...row.view,
        action_id: row.action_id,
        status: row.status,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      }));
      const primary = (actions.find((item) => {
        const request = item.request as { capability?: string } | undefined;
        return request?.capability === 'bill.hold';
      }) ?? actions.at(-1) ?? null) as (Record<string, unknown> & {
        action_id?: string; status?: string; reason?: string | null;
        targets?: Array<Record<string, unknown>>; request?: Record<string, unknown>;
        decision?: Record<string, unknown> | null; authorization?: Record<string, unknown> | null;
        requested?: Record<string, unknown> | null; refused?: Record<string, unknown> | null;
        protection?: Record<string, unknown> | null; impact?: Record<string, unknown> | null;
        recheck?: Record<string, unknown> | null;
      }) | null;
      const holdWork = works.find((item) => item.kind === 'invoice.hold') ?? null;
      // The latest recheck is the current independent readback: an earlier
      // confirmation cannot mask a later lapse.
      const recheckWork = works.filter((item) => item.kind === 'invoice.recheck').at(-1) ?? null;
      const replyWorks = works.filter((item) => item.kind === 'ticket.reply');
      const { rows: notificationRows } = actionIds.length
        ? await options.pool.query<{
            notification_id: string; action_id: string; kind: string; payload: Record<string, unknown>;
            recorded_at: Date;
          }>(`
            SELECT notification_id::text AS notification_id, action_id, kind, payload, recorded_at
            FROM p08_owner_notifications
            WHERE lab_id=$1 AND action_id = ANY($2::text[])
            ORDER BY recorded_at, notification_id`, [lab, actionIds])
        : { rows: [] };
      const { rows: recheckRunRows } = actionIds.length
        ? await options.pool.query<{
            run_id: string; action_id: string; trigger: string; result: unknown;
            notification_id: string | null; recorded_at: Date;
          }>(`
            SELECT run_id, action_id, trigger, result, notification_id::text AS notification_id, recorded_at
            FROM p08_recheck_runs
            WHERE lab_id=$1 AND action_id = ANY($2::text[])
            ORDER BY recorded_at, run_id`, [lab, actionIds])
        : { rows: [] };
      const holdReceipt = holdWork?.receipt && Value.Check(HoldReceipt, holdWork.receipt)
        ? holdWork.receipt as HoldReceipt : null;
      const recheckReceipt = recheckWork?.receipt && Value.Check(RecheckReceipt, recheckWork.receipt)
        ? recheckWork.receipt as RecheckReceipt : null;
      const target = (primary?.targets ?? []).find((item) => item.invoice_name === caseRow.native_invoice_id)
        ?? (primary?.targets?.[0] ?? null);
      const support = p03Config ? configStaff(p03Config, 'support') : undefined;
      const nativeTicket = /^ticket-(\d+)$/.exec(obs?.native_id ?? '');
      const caseTicket = nativeTicket ? Number(nativeTicket[1]) : null;
      const firstReplyWork = replyWorks[0] ?? null;
      const firstReplyPayload = firstReplyWork?.payload ?? {};
      const firstReplyReceipt = firstReplyWork?.receipt && Value.Check(ReplyReceipt, firstReplyWork.receipt)
        ? firstReplyWork.receipt as ReplyReceipt : null;
      const firstReplyBody = typeof firstReplyPayload.body === 'string' ? firstReplyPayload.body : null;
      const firstQueuedTicket = typeof firstReplyPayload.ticket_id === 'number' ? firstReplyPayload.ticket_id : null;
      // The legacy response field keeps the first reply's existing contract and
      // verification. The reply list shows queued work always, and native
      // receipt details only when the receipt is bound to this work item,
      // attempt and case ticket; its actor is a public label, never the login.
      const firstReplyVerified = Boolean(support && firstReplyWork && firstReplyReceipt &&
        firstReplyWork.status === 'completed' && firstReplyReceipt.outcome === 'replied' && firstReplyReceipt.acted_by &&
        firstReplyReceipt.acted_by.zammad_user_id === support.zammad_user_id &&
        firstReplyReceipt.acted_by.login === support.zammad_login &&
        firstQueuedTicket !== null && caseTicket !== null && firstQueuedTicket === caseTicket &&
        firstReplyReceipt.ticket_id === firstQueuedTicket &&
        firstReplyPayload.case_id === caseRow.case_id && firstReplyPayload.org_id === caseRow.org_id &&
        firstReplyWork.case_id === caseRow.case_id &&
        firstReplyReceipt.reply_article && firstReplyReceipt.reply_article.internal === false &&
        firstReplyReceipt.reply_article.author_id === support.zammad_user_id &&
        firstReplyReceipt.reply_article.sender === 'Agent' &&
        firstReplyReceipt.reply_article.body === firstReplyBody);
      const replies = replyWorks.map((item) => {
        const payload = item.payload ?? {};
        const receipt = item.receipt && Value.Check(ReplyReceipt, item.receipt)
          ? item.receipt as ReplyReceipt : null;
        const body = typeof payload.body === 'string' ? payload.body : null;
        const queuedTicket = typeof payload.ticket_id === 'number' ? payload.ticket_id : null;
        const bound = Boolean(receipt && item.case_id === caseRow.case_id &&
          payload.case_id === caseRow.case_id && payload.org_id === caseRow.org_id &&
          queuedTicket !== null && caseTicket !== null && queuedTicket === caseTicket &&
          receipt.work_id === item.work_id && receipt.attempt_id === item.attempt_id &&
          receipt.ticket_id === caseTicket);
        const verified = Boolean(bound && support && receipt && item.status === 'completed' &&
          receipt.outcome === 'replied' && receipt.acted_by &&
          receipt.acted_by.zammad_user_id === support.zammad_user_id &&
          receipt.acted_by.login === support.zammad_login &&
          receipt.reply_article && receipt.reply_article.internal === false &&
          receipt.reply_article.author_id === support.zammad_user_id &&
          receipt.reply_article.sender === 'Agent' &&
          receipt.reply_article.body === body);
        return {
          action_id: item.action_id,
          work_id: item.work_id,
          status: item.status,
          attempt_id: item.attempt_id,
          ticket_id: queuedTicket,
          outcome: bound && receipt ? receipt.outcome : null,
          detail: bound && receipt ? receipt.detail : null,
          acted_by: bound && receipt?.acted_by ? { role: 'support', label: 'Support agent' } : null,
          reply_article: bound && receipt ? receipt.reply_article : null,
          body,
          verified,
          finished_at: bound && receipt ? receipt.finished_at : null,
        };
      });
      const independentConfirmed = independentRecheckConfirmed(
        typeof primary?.status === 'string' ? primary.status : '', primary ?? {},
        recheckWork ? { work_id: recheckWork.work_id, attempt_id: recheckWork.attempt_id, status: recheckWork.status } : null,
        recheckReceipt);
      const stamps = [
        ...works.map((item) => item.completed_at ?? item.begun_at ?? item.claimed_at ?? item.created_at),
        ...actionRows.map((row) => row.updated_at),
      ].filter((value): value is Date => value instanceof Date);
      const payment = await paymentFactFor(lab, caseRow.case_id);
      obligations.push({
        obligation_id: `obl-${caseRow.case_id}`,
        case_id: caseRow.case_id,
        ...(assessed.get(caseRow.case_id) ?? UNASSESSED),
        ...analystCaseFields(facts, caseRow.case_id, ownerLabels, fallbackMemberLabel),
        case_status: caseRow.status,
        case_revision: caseRow.revision,
        owner: caseRow.owner,
        owner_display_name: ownerLabels[caseRow.owner] ?? fallbackMemberLabel(caseRow.owner),
        org_id: caseRow.org_id,
        source: caseRow.source,
        native_invoice_id: caseRow.native_invoice_id,
        opened_at: caseRow.opened_at.toISOString(),
        observation: obs ? {
          ref: obs.ref, native_id: obs.native_id, record: obs.record,
          received_at: obs.received_at.toISOString(),
        } : null,
        defender_findings: defenderFindings,
        actions,
        primary_action_id: primary?.action_id ?? null,
        decision: primary ? {
          requested: primary.requested ?? null,
          state: primary.decision?.state ?? null,
          principal_id: primary.decision?.principal_id ?? null,
          reason: primary.decision?.reason ?? null,
          recorded_at: primary.decision?.recorded_at ?? null,
          authorization: primary.authorization ?? null,
        } : null,
        effect: primary ? {
          status: primary.status ?? null,
          reason: primary.reason ?? null,
          target_outcome: target?.outcome ?? null,
          workflow_action: target?.workflow_action ?? null,
          invoice_before: holdReceipt?.before ?? target?.before ?? null,
          invoice_after: holdReceipt?.after ?? target?.after ?? null,
          erp_user_id: holdReceipt?.erp_user_id ?? null,
          finished_at: holdReceipt?.finished_at ?? null,
          refused: primary.refused ?? null,
          protection: primary.protection ?? null,
          impact: primary.impact ?? null,
        } : null,
        peer: (primary || holdReceipt) ? {
          ref: primary?.request?.peer_ref ?? null,
          name: holdReceipt?.peer_after?.name ?? holdReceipt?.peer_before?.name ?? null,
          before: holdReceipt?.peer_before ?? null,
          after: holdReceipt?.peer_after ?? null,
          unpaid_payable: Boolean(primary?.protection?.peer_unpaid_payable),
        } : null,
        owner_notifications: notificationRows.map((item) => ({
          notification_id: item.notification_id, action_id: item.action_id, kind: item.kind,
          payload: item.payload, recorded_at: item.recorded_at.toISOString(),
        })),
        recheck: {
          recorded: primary?.recheck ?? null,
          runs: recheckRunRows.map((item) => ({
            run_id: item.run_id, action_id: item.action_id, trigger: item.trigger,
            notification_id: item.notification_id, recorded_at: item.recorded_at.toISOString(),
            ...recordedRecheckRun(lab, caseRow.case_id, item),
          })),
          independent: recheckReceipt ? {
            work_id: recheckWork?.work_id ?? null,
            status: recheckWork?.status ?? null,
            outcome: recheckReceipt.outcome,
            detail: recheckReceipt.detail,
            reader_user_id: recheckReceipt.reader_user_id,
            invoice: recheckReceipt.invoice,
            peer: recheckReceipt.peer,
            finished_at: recheckReceipt.finished_at,
            confirmed: independentConfirmed,
          } : null,
        },
        response: firstReplyWork ? {
          work_id: firstReplyWork.work_id,
          status: firstReplyWork.status,
          attempt_id: firstReplyWork.attempt_id,
          ticket_id: firstReplyReceipt?.ticket_id ?? firstQueuedTicket,
          outcome: firstReplyReceipt?.outcome ?? null,
          detail: firstReplyReceipt?.detail ?? null,
          acted_by: firstReplyReceipt?.acted_by ?? null,
          reply_article: firstReplyReceipt?.reply_article ?? null,
          body: firstReplyBody,
          verified: firstReplyVerified,
          finished_at: firstReplyReceipt?.finished_at ?? null,
        } : {
          work_id: null, status: null, attempt_id: null, ticket_id: null, outcome: null,
          detail: null, acted_by: null, reply_article: null, body: null, verified: false,
          finished_at: null,
        },
        replies,
        payment,
        work_items: works.map((item) => ({
          work_id: item.work_id, kind: item.kind, action_id: item.action_id, attempt_id: item.attempt_id,
          status: item.status,
          claimed_at: item.claimed_at ? item.claimed_at.toISOString() : null,
          begun_at: item.begun_at ? item.begun_at.toISOString() : null,
          completed_at: item.completed_at ? item.completed_at.toISOString() : null,
          created_at: item.created_at.toISOString(),
        })),
        updated_at: (stamps.length ? new Date(Math.max(...stamps.map((date) => date.valueOf()))) : new Date(nowMs())).toISOString(),
      });
    }
    return obligations;
  }

  app.get('/api/v1/obligations', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { case_id?: string };
    const caseId = typeof query.case_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(query.case_id)
      ? query.case_id : undefined;
    const obligations = await obligationsFor(actor.labId, caseId);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, obligations,
    });
  });

  app.get('/api/v1/shift', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const cases = await caseRows(actor.labId);
    const { rows: unclaimed } = await options.pool.query<{
      ref: string; org_id: string; source: string; native_invoice_id: string; native_id: string;
      record: Record<string, unknown>; received_at: Date;
    }>(`
      SELECT o.ref, o.org_id, o.source, o.native_invoice_id, o.native_id, o.record, o.received_at
      FROM observations o
      WHERE o.lab_id=$1 AND NOT EXISTS (
        SELECT 1 FROM cases c WHERE c.lab_id=o.lab_id AND c.evidence_ref=o.ref
      ) AND NOT EXISTS (
        SELECT 1 FROM case_changes h
        WHERE h.lab_id=o.lab_id AND h.change->'input'->>'kind'='attach'
          AND h.change->'input'->>'evidence_ref'=o.ref::text
      )
      ORDER BY o.received_at DESC, o.ref LIMIT 20`, [actor.labId]);
    const { rows: changeRows } = await options.pool.query<{
      case_id: string; revision: number; principal_id: string; change: Record<string, unknown>; recorded_at: Date;
    }>(`
      SELECT h.case_id::text AS case_id, h.revision, h.principal_id, h.change, h.recorded_at
      FROM case_changes h WHERE h.lab_id=$1
      ORDER BY h.recorded_at DESC, h.case_id DESC, h.revision DESC LIMIT 20`, [actor.labId]);
    const facts = await analystCaseFacts(options.pool, actor.labId, cases.map((row) => row.case_id));
    const labels = await labelsFor(actor.labId, [
      ...cases.map((row) => row.owner),
      ...changeRows.map((row) => row.principal_id),
      ...analystFactPrincipals(facts),
    ]);
    labels[actor.principalId] = profileLabel(actor.principalId, await profileRow(actor.labId, actor.principalId));
    const { rows: defenderRows } = await options.pool.query<{
      turn_id: string;
      result: { state?: string; recorded_at?: string; outputs?: unknown[] } | null;
      packet: { commander_id?: string } | null;
    }>(`
      SELECT t.turn_id, t.result, t.packet
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.result IS NOT NULL AND t.packet->>'kind'='observe'
      ORDER BY (t.result->>'recorded_at')::timestamptz DESC NULLS LAST, t.turn_id DESC
      LIMIT 20`, [actor.labId]);
    const defenderStatus = await defenderTurns.status(actor);
    const assessed = await assessedSeverityByCase(actor.labId, cases.map((row) => row.case_id));
    const last = changeRows[0];
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0',
      lab_id: actor.labId,
      generated_at: new Date(nowMs()).toISOString(),
      cursor: last ? encodeCursor({ recorded_at: last.recorded_at, case_id: last.case_id, revision: last.revision }) : null,
      cases: cases.map((row) => ({
        ...caseView(row),
        ...(assessed.get(row.case_id) ?? UNASSESSED),
        ...analystCaseFields(facts, row.case_id, labels, fallbackMemberLabel),
      })),
      unclaimed: unclaimed.map((row) => ({
        ref: row.ref, org_id: row.org_id, source: row.source,
        native_invoice_id: row.native_invoice_id, native_id: row.native_id,
        record: row.record, received_at: row.received_at.toISOString(),
      })),
      recent_changes: changeRows.map((row) => ({
        case_id: row.case_id, revision: row.revision, principal_id: row.principal_id,
        principal_label: labels[row.principal_id] ?? fallbackMemberLabel(row.principal_id),
        change: row.change, recorded_at: row.recorded_at.toISOString(),
      })),
      defender: {
        status: defenderStatus,
        results: defenderRows.map((row) => {
          const outputs = Array.isArray(row.result?.outputs) ? row.result.outputs : [];
          const refs = new Set<string>();
          for (const output of outputs) {
            const list = (output as { evidence_refs?: unknown }).evidence_refs;
            if (Array.isArray(list)) for (const ref of list) if (typeof ref === 'string') refs.add(ref);
          }
          return {
            turn_id: row.turn_id,
            defender_id: row.packet?.commander_id ?? 'lab-defender',
            defender_label: 'Lab defender',
            recorded_at: row.result?.recorded_at ?? null,
            state: row.result?.state ?? null,
            evidence_refs: [...refs],
            outputs,
          };
        }),
      },
      obligations: await obligationsFor(actor.labId),
      labels,
    });
  });

  app.get('/api/v1/queue', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { view?: string };
    const view = ['open', 'mine', 'unassigned', 'resolved'].includes(query.view ?? '') ? query.view! : 'open';
    const where = view === 'resolved' ? "AND c.status='resolved'"
      : view === 'mine' ? "AND c.status='open' AND c.owner=$2"
        : view === 'unassigned' ? "AND c.status='open' AND c.owner='admin'"
          : "AND c.status='open'";
    const params = view === 'mine' ? [actor.principalId] : [];
    const rows = await caseRows(actor.labId, where, params);
    const facts = await analystCaseFacts(options.pool, actor.labId, rows.map((row) => row.case_id));
    const labels = await labelsFor(actor.labId, [
      ...rows.map((row) => row.owner),
      ...analystFactPrincipals(facts),
    ]);
    const assessed = await assessedSeverityByCase(actor.labId, rows.map((row) => row.case_id));
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, view,
      items: rows.map((row) => ({
        ...caseView(row), ...(assessed.get(row.case_id) ?? UNASSESSED),
        ...analystCaseFields(facts, row.case_id, labels, fallbackMemberLabel),
        owner_display_name: labels[row.owner] ?? fallbackMemberLabel(row.owner),
      })),
      labels,
    });
  });

  app.get<{ Params: { id: string } }>('/api/v1/cases/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const target = actorApi(actor);
    const response = await target.inject({
      method: 'GET', url: `/api/v1/cases/${encodeURIComponent(req.params.id)}`,
    });
    reply.code(response.statusCode).header('Cache-Control', 'no-store');
    if (response.statusCode !== 200) return reply.send(response.rawPayload);
    const body = response.json<{
      v: string; case: { owner: string; evidence_refs: string[]; scope: { org_id: string; source: string; native_invoice_id: string } };
      changes: Array<{ principal_id: string }>;
    }>();
    // Hosted case history links only handoffs whose stored next check names
    // this exact case, under the same member read role as the handoff routes.
    let linked: CaseHandoffNextChecksRead;
    try {
      linked = await intervene.handoffNextChecksForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(CaseHandoffNextChecksRead, linked)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labels = await labelsFor(actor.labId, [
      body.case.owner,
      ...body.changes.map((item) => item.principal_id),
      ...linked.handoff_next_checks.flatMap((item) => [
        item.created_by,
        item.receiver_principal_id,
        item.next_check.owner_principal_id,
        ...(item.acknowledgement ? [item.acknowledgement.acknowledged_by] : []),
      ]),
    ]);
    return reply.send({
      ...body,
      labels,
      owner_display_name: labels[body.case.owner] ?? fallbackMemberLabel(body.case.owner),
      changes: body.changes.map((item) => ({
        ...item,
        principal_label: labels[item.principal_id] ?? fallbackMemberLabel(item.principal_id),
      })),
      handoff_next_checks: linked.handoff_next_checks.map((item) => ({
        ...item,
        created_by_label: labels[item.created_by] ?? fallbackMemberLabel(item.created_by),
        receiver_label: labels[item.receiver_principal_id]
          ?? fallbackMemberLabel(item.receiver_principal_id),
        next_check_owner_label: labels[item.next_check.owner_principal_id]
          ?? fallbackMemberLabel(item.next_check.owner_principal_id),
      })),
    });
  });

  // Analyst findings are case records authored through the existing P10 writer.
  // Hosted read/write keep the session and role boundary and add server-resolved
  // author labels without changing the stored finding or its contract fields.
  app.post<{ Params: { id: string } }>('/api/v1/cases/:id/findings', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    const headers: Record<string, string> = {};
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const payload = req.body === undefined || req.body === null ? undefined
      : typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const response = await actorApi(actor).inject({
      method: 'POST', url: `/api/v1/cases/${encodeURIComponent(req.params.id)}/findings`,
      headers, payload,
    });
    if (response.statusCode !== 200) {
      reply.code(response.statusCode);
      for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === 'set-cookie' || value === undefined) continue;
        reply.header(key, value as string | string[]);
      }
      return reply.send(response.rawPayload);
    }
    const finding = response.json<unknown>();
    if (!Value.Check(FindingView, finding)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = [
      finding.authored_by,
      ...(finding.owner_principal_id ? [finding.owner_principal_id] : []),
    ];
    const labels = await labelsFor(actor.labId, labelIds);
    return reply.send({
      ...finding,
      authored_by_label: labels[finding.authored_by] ?? fallbackMemberLabel(finding.authored_by),
      ...(finding.owner_principal_id
        ? { owner_label: labels[finding.owner_principal_id] ?? fallbackMemberLabel(finding.owner_principal_id) }
        : {}),
    });
  });

  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/findings', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    // Hosted reads stay on the complete finding record; the manual v1 route
    // projects elevation fields out for its existing closed readers.
    let body: FindingsRead;
    try {
      body = await intervene.findingsForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(FindingsRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = body.findings.flatMap((finding) => [
      finding.authored_by,
      ...(finding.owner_principal_id ? [finding.owner_principal_id] : []),
      ...(finding.remaining_obligations ?? [])
        .flatMap((obligation) => obligation.owner_principal_id ? [obligation.owner_principal_id] : []),
    ]);
    const labels = await labelsFor(actor.labId, labelIds);
    return reply.send({
      ...body,
      labels,
      findings: body.findings.map((finding) => ({
        ...finding,
        authored_by_label: labels[finding.authored_by] ?? fallbackMemberLabel(finding.authored_by),
        ...(finding.owner_principal_id
          ? { owner_label: labels[finding.owner_principal_id] ?? fallbackMemberLabel(finding.owner_principal_id) }
          : {}),
      })),
    });
  });

  // Hosted inquiry reads keep the complete manual InquiriesRead contract fields
  // and add server-resolved labels plus label provenance for the exact recorded
  // inquiry and synthesis authors, matching the hosted finding label convention.
  // Labels use the existing membership/profile lookup for this lab; unknown ids
  // fall back to the same generic member label and no email or identity subject
  // is returned. recorded_by_label_source is "profile" when the label came from
  // saved profile data and "fallback" when it is the generic stand-in, derived
  // from that same lookup rather than by comparing label text.
  // Each hosted question also exposes answer_recorded_at from its own accepted
  // result row and answer_source from that row's stored provenance: "ares" for
  // the built-in deterministic ARES child, "zoltra" only if a writer ever
  // stores that proven producer, otherwise null (unknown; deferred defender
  // turns and legacy rows stay null). Pending and rejected questions keep both
  // answer fields null; rejection keeps its own existing recorded_at.
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/inquiries', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: InquiriesRead;
    try {
      body = await inquiries.inquiriesForCase(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(InquiriesRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    const labelIds = body.inquiries.flatMap((inquiry) => [
      inquiry.recorded_by,
      ...(inquiry.synthesis ? [inquiry.synthesis.recorded_by] : []),
    ]);
    const resolved = await resolvedLabelsFor(actor.labId, labelIds);
    const labels: Record<string, string> = {};
    for (const [id, entry] of Object.entries(resolved)) labels[id] = entry.label;
    const authorLabel = (principalId: string): ResolvedMemberLabel =>
      resolved[principalId] ?? { label: fallbackMemberLabel(principalId), source: 'fallback' };
    const answers = await acceptedInquiryAnswers(options.pool, actor.labId, req.params.id);
    return reply.send({
      ...body,
      labels,
      inquiries: body.inquiries.map((inquiry) => {
        const recordedBy = authorLabel(inquiry.recorded_by);
        const synthesisRow = inquiry.synthesis;
        const synthesis = synthesisRow
          ? (() => {
              const synthesisRecordedBy = authorLabel(synthesisRow.recorded_by);
              return {
                ...synthesisRow,
                recorded_by_label: synthesisRecordedBy.label,
                recorded_by_label_source: synthesisRecordedBy.source,
              };
            })()
          : null;
        return {
          ...inquiry,
          questions: inquiry.questions.map((question) => {
            const answer = question.status === 'completed' && question.result
              ? answers.get(inquiryAnswerKey(inquiry.inquiry_id, question.question_id)) ?? null
              : null;
            return {
              ...question,
              answer_recorded_at: answer?.recordedAt ?? null,
              answer_source: answer?.answerSource ?? null,
            };
          }),
          recorded_by_label: recordedBy.label,
          recorded_by_label_source: recordedBy.source,
          ...(synthesis ? { synthesis } : {}),
        };
      }),
    });
  });

  // Shift handoffs keep the complete P10 snapshot, structured next checks and
  // optional per-case brief on the hosted path. The manual v1 routes project
  // handoffs to the original closed 14-key shape for existing exact-key clients.
  app.get('/api/v1/handoffs', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    let body: HandoffsRead;
    try {
      body = await intervene.listHandoffs({ labId: actor.labId, principalId: actor.principalId });
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffsRead, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/handoffs/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!Value.Check(Id, req.params.id)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: HandoffView;
    try {
      body = await intervene.getHandoff(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffView, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  app.post<{ Params: { id: string } }>('/api/v1/handoffs/:id/acknowledgements', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    if (!Value.Check(Id, req.params.id) || !Value.Check(HandoffAckInput, req.body)) {
      return reply.code(422).send({ error: 'invalid_contract' });
    }
    let body: HandoffView;
    try {
      body = await intervene.acknowledgeHandoff(
        { labId: actor.labId, principalId: actor.principalId }, req.params.id, req.body);
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'manual_operation_failed' });
    }
    if (!Value.Check(HandoffView, body)) {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
    return reply.send(body);
  });

  // Defender observe turns for this case: turns whose packets cover the opening
  // evidence record or its subject (the original read), completed finding
  // reviews that cite an evidence record attached to this case, and running,
  // cancelling or failed observe turns whose packet observed an attached
  // evidence record (the same stored status, error, connection and checked_at
  // as the lab-wide active list). Attachment is read from the case's own
  // lab-scoped change history, and a newly eligible turn must either be a
  // completed observe document whose finding output cites that exact stored
  // ref or a stored running, cancelling or failed observe document whose packet
  // observed that exact ref; a same-invoice lookalike, an accepted or cancelled
  // attached turn, a pending turn or a message output does not qualify. For
  // completed turns eligible only by attachment, only finding outputs citing
  // an attached ref are returned (and the result object is copied with those
  // outputs) so unrelated outputs from a mixed turn are never imported.
  // Opening-record turns keep their stored outputs, result, status and ordering
  // unchanged. Includes attributed results, state, error and connection,
  // derived only from persisted turns in this lab.
  app.get<{ Params: { id: string } }>('/api/v1/cases/:id/observe-turns', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows: [caseRow] } = await options.pool.query<CaseRow>(`
      SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
             c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
             COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                       FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                         AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
             COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                       WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
      FROM cases c WHERE c.lab_id=$1 AND c.case_id::text=$2`, [actor.labId, req.params.id]);
    if (!caseRow) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'case_not_found' });
    const attachedRefs = [...new Set((caseRow.attached_refs ?? []).filter(
      (ref): ref is string => typeof ref === 'string' && ref.length > 0))];
    const attachedRefSet = new Set(attachedRefs);
    const attachedReviewOutput = (output: unknown): boolean => {
      if (!output || typeof output !== 'object') return false;
      const entry = output as { type?: unknown; evidence_refs?: unknown };
      return entry.type === 'finding' && Array.isArray(entry.evidence_refs)
        && entry.evidence_refs.some((ref) => typeof ref === 'string' && attachedRefSet.has(ref));
    };
    const { rows: turnRows } = await options.pool.query<{
      turn_id: string; packet: Record<string, unknown>; document: Record<string, unknown> | null;
      result: Record<string, unknown> | null; connection: string; checked_at: Date | null;
      opener_match: boolean;
    }>(`
      SELECT t.turn_id, t.packet, t.document, t.result, t.connection, t.checked_at,
             EXISTS (
               SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
               WHERE o->>'ref' = $2
                  OR (o->'subject'->>'org_id' = $3 AND o->'subject'->>'source' = $4
                      AND o->'subject'->>'native_invoice_id' = $5)
             ) AS opener_match
      FROM p06_defender_turns t
      WHERE t.lab_id=$1 AND t.packet->>'kind'='observe' AND (
        EXISTS (
          SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
          WHERE o->>'ref' = $2
             OR (o->'subject'->>'org_id' = $3 AND o->'subject'->>'source' = $4
                 AND o->'subject'->>'native_invoice_id' = $5)
        )
        OR (
          t.document->>'status' = 'completed'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(t.document->'outputs') = 'array'
                   THEN t.document->'outputs' ELSE '[]'::jsonb END
            ) AS output
            WHERE output->>'type' = 'finding'
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(output->'evidence_refs') = 'array'
                       THEN output->'evidence_refs' ELSE '[]'::jsonb END
                ) AS cited(ref)
                WHERE cited.ref = ANY($6::text[])
              )
          )
        )
        OR (
          t.document->>'status' IN ('running', 'cancelling', 'failed')
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(t.packet->'observations') AS o
            WHERE o->>'ref' = ANY($6::text[])
          )
        )
      )
      ORDER BY t.packet->>'created_at' DESC, t.turn_id DESC
      LIMIT 50`,
    [actor.labId, caseRow.evidence_ref, caseRow.org_id, caseRow.source,
      caseRow.native_invoice_id, attachedRefs]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0',
      lab_id: actor.labId,
      case_id: caseRow.case_id,
      turns: turnRows.map((row) => {
        const packet = row.packet as { created_at?: string; kind?: string; batch?: unknown; commander_id?: string };
        const document = row.document as { status?: string; outputs?: unknown[]; error?: unknown } | null;
        const openerMatch = row.opener_match === true;
        const storedOutputs = Array.isArray(document?.outputs) ? document.outputs : [];
        const outputs = openerMatch ? storedOutputs : storedOutputs.filter(attachedReviewOutput);
        const result = !openerMatch && row.result && typeof row.result === 'object' && Array.isArray(row.result.outputs)
          ? { ...row.result, outputs: row.result.outputs.filter(attachedReviewOutput) }
          : row.result;
        return {
          turn_id: row.turn_id,
          commander_id: packet.commander_id ?? 'lab-defender',
          defender_label: 'Lab defender',
          created_at: packet.created_at ?? null,
          kind: packet.kind ?? 'observe',
          batch: packet.batch ?? null,
          status: document?.status ?? null,
          connection: row.connection,
          checked_at: row.checked_at ? row.checked_at.toISOString() : null,
          outputs,
          error: document?.error ?? null,
          result,
        };
      }),
    });
  });

  // Read-only lab-wide list of recorded active shared defender work: observe
  // turns that are not terminal (no stored document yet, or a stored accepted,
  // running, cancelling or failed document) and open inquiries (an inquiry
  // with no stored synthesis). The shared turn list is observe turns only:
  // message turns come from private analyst chat threads and their case,
  // evidence, timing, state and error stay out of this list for every member
  // (docs/local-p10.md: other analysts' threads stay private). Every field is
  // read from this lab's persisted rows; the route makes no defender call and
  // writes nothing. Turn case links come only from exact evidence refs: the
  // packet's own case snapshots that exist in this lab, cases opened on a
  // cited ref, and lab-scoped attach changes recording a cited ref. A batch
  // turn linking several cases has case_id null with the exact case_ids; an
  // unlinked turn has null and []. Turn state "pending" means no defender
  // document is stored yet (it is not a TurnDocument.status value).
  // last_update is the latest stored timestamp for the turn (packet
  // created_at, document updated_at, row checked_at) or the inquiry (inquiry,
  // question or result recorded_at). Open inquiries are listed separately with
  // their stored case_id, case_refs, pending and total question counts and the
  // rejection_reason of the most recently recorded rejected question as
  // error_code (or null). Newest started first. Any failed query or unreadable
  // stored packet, document, inquiry refs or rejected-question reason fails
  // the entire read with 500 hosted_operation_failed instead of an empty
  // list. Viewer members may read; anonymous requests are 401 no_session;
  // every reply is Cache-Control: no-store.
  app.get('/api/v1/defender/active', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    try {
      const { rows: turnRows } = await options.pool.query<{
        turn_id: string; packet: unknown; document: unknown; document_missing: boolean;
        connection: string; checked_at: Date | null; cancel_requested: boolean;
      }>(`
        SELECT turn_id, packet, document, (document IS NULL) AS document_missing,
               connection, checked_at, cancel_requested
        FROM p06_defender_turns
        WHERE lab_id=$1 AND packet->>'kind'='observe'
          AND (document IS NULL OR document->>'status' IS NULL
               OR document->>'status' NOT IN ('completed', 'cancelled'))
        ORDER BY packet->>'created_at' DESC, turn_id DESC`, [actor.labId]);
      const { rows: caseRows } = await options.pool.query<{
        case_id: string; evidence_ref: string;
      }>(`
        SELECT case_id::text AS case_id, evidence_ref::text AS evidence_ref
        FROM cases WHERE lab_id=$1`, [actor.labId]);
      const { rows: attachRows } = await options.pool.query<{
        case_id: string; evidence_ref: string | null;
      }>(`
        SELECT h.case_id::text AS case_id, h.change->'input'->>'evidence_ref' AS evidence_ref
        FROM case_changes h
        WHERE h.lab_id=$1 AND h.change->'input'->>'kind'='attach'`, [actor.labId]);
      const { rows: inquiryRows } = await options.pool.query<{
        inquiry_id: string; case_id: string; case_refs: unknown; started_at: Date;
      }>(`
        SELECT i.inquiry_id, i.case_id::text AS case_id, i.case_refs, i.recorded_at AS started_at
        FROM p06_inquiries i
        LEFT JOIN p06_inquiry_syntheses s
          ON s.lab_id=i.lab_id AND s.inquiry_id=i.inquiry_id
        WHERE i.lab_id=$1 AND s.inquiry_id IS NULL`, [actor.labId]);
      const { rows: questionRows } = await options.pool.query<{
        inquiry_id: string; ordinal: number; question_recorded_at: Date;
        result_status: string | null; rejection_reason: string | null;
        result_recorded_at: Date | null;
      }>(`
        SELECT q.inquiry_id, q.ordinal, q.recorded_at AS question_recorded_at,
               r.status AS result_status, r.rejection_reason,
               r.recorded_at AS result_recorded_at
        FROM p06_inquiry_questions q
        LEFT JOIN p06_inquiry_question_results r
          ON r.lab_id=q.lab_id AND r.inquiry_id=q.inquiry_id AND r.question_id=q.question_id
        WHERE q.lab_id=$1
        ORDER BY q.inquiry_id, q.ordinal`, [actor.labId]);

      const unreadable = (): never => { throw new Error('active_source_unreadable'); };
      const isoOf = (value: unknown): string => {
        if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) return unreadable();
        return value.toISOString();
      };
      const latestIso = (candidates: string[]): string => {
        let best = candidates[0] ?? unreadable();
        let bestMs = Date.parse(best);
        for (const candidate of candidates.slice(1)) {
          const ms = Date.parse(candidate);
          if (ms > bestMs) { best = candidate; bestMs = ms; }
        }
        return best;
      };

      const labCaseIds = new Set<string>();
      const casesByRef = new Map<string, Set<string>>();
      const addRefCase = (ref: string | null, caseId: string) => {
        if (typeof ref !== 'string' || ref.length === 0) return;
        const current = casesByRef.get(ref) ?? new Set<string>();
        current.add(caseId);
        casesByRef.set(ref, current);
      };
      for (const row of caseRows) {
        if (typeof row.case_id !== 'string' || typeof row.evidence_ref !== 'string') unreadable();
        labCaseIds.add(row.case_id);
        addRefCase(row.evidence_ref, row.case_id);
      }
      for (const row of attachRows) {
        if (!labCaseIds.has(row.case_id)) continue;
        addRefCase(row.evidence_ref, row.case_id);
      }

      const connections = new Set(['connected', 'disconnected', 'unknown']);
      const turns = turnRows.map((row) => {
        if (!Value.Check(DefenderPacket, row.packet)) return unreadable();
        const packet = row.packet as DefenderPacket;
        if (packet.kind !== 'observe' || !isUtc(packet.created_at) ||
            packet.lab_id !== actor.labId ||
            packet.turn_id !== row.turn_id) return unreadable();
        let state: 'pending' | 'accepted' | 'running' | 'cancelling' | 'failed' = 'pending';
        let documentUpdatedAt: string | null = null;
        let errorCode: string | null = null;
        if (!row.document_missing) {
          if (!Value.Check(TurnDocument, row.document)) return unreadable();
          const document = row.document as TurnDocument;
          if (!isUtc(document.updated_at) || document.lab_id !== actor.labId ||
              document.turn_id !== row.turn_id) return unreadable();
          if (document.status !== 'accepted' && document.status !== 'running' &&
              document.status !== 'cancelling' && document.status !== 'failed') return unreadable();
          state = document.status;
          documentUpdatedAt = document.updated_at;
          if (document.status === 'failed') errorCode = document.error.code;
        }
        if (typeof row.connection !== 'string' || !connections.has(row.connection)) return unreadable();
        if (typeof row.cancel_requested !== 'boolean') return unreadable();
        const checkedAt = row.checked_at === null ? null : isoOf(row.checked_at);
        const evidenceRefs = [...new Set(packet.observations.map((observation) => observation.ref))];
        const linked = new Set<string>();
        for (const snapshot of packet.cases) {
          if (labCaseIds.has(snapshot.case_id)) linked.add(snapshot.case_id);
        }
        for (const ref of evidenceRefs) {
          for (const caseId of casesByRef.get(ref) ?? []) linked.add(caseId);
        }
        const caseIds = [...linked].sort();
        const candidates = [packet.created_at];
        if (documentUpdatedAt) candidates.push(documentUpdatedAt);
        if (checkedAt) candidates.push(checkedAt);
        return {
          turn_id: row.turn_id,
          kind: packet.kind,
          case_id: caseIds.length === 1 ? caseIds[0]! : null,
          case_ids: caseIds,
          evidence_refs: evidenceRefs,
          state,
          started_at: packet.created_at,
          last_update: latestIso(candidates),
          checked_at: checkedAt,
          connection: row.connection,
          cancel_requested: row.cancel_requested,
          error_code: errorCode,
        };
      });
      turns.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)
        || (a.turn_id < b.turn_id ? 1 : a.turn_id > b.turn_id ? -1 : 0));

      const openInquiryIds = new Set(inquiryRows.map((row) => row.inquiry_id));
      const questionsByInquiry = new Map<string, typeof questionRows>();
      for (const row of questionRows) {
        if (!openInquiryIds.has(row.inquiry_id)) continue;
        const current = questionsByInquiry.get(row.inquiry_id) ?? [];
        current.push(row);
        questionsByInquiry.set(row.inquiry_id, current);
      }
      const inquiries = inquiryRows.map((row) => {
        if (typeof row.inquiry_id !== 'string' || typeof row.case_id !== 'string' ||
            !labCaseIds.has(row.case_id)) return unreadable();
        if (!Array.isArray(row.case_refs) || row.case_refs.length === 0 ||
            row.case_refs.some((ref) => !Value.Check(Id, ref)) ||
            new Set(row.case_refs).size !== row.case_refs.length) return unreadable();
        const startedAt = isoOf(row.started_at);
        const questions = questionsByInquiry.get(row.inquiry_id) ?? [];
        const candidates = [startedAt];
        let pending = 0;
        let latestRejection: { at: number; ordinal: number; reason: string } | null = null;
        for (const question of questions) {
          if (typeof question.ordinal !== 'number' || !Number.isFinite(question.ordinal)) {
            return unreadable();
          }
          candidates.push(isoOf(question.question_recorded_at));
          if (question.result_status === null) {
            pending += 1;
            continue;
          }
          const resultAt = isoOf(question.result_recorded_at);
          candidates.push(resultAt);
          if (question.result_status === 'completed') {
            if (question.rejection_reason !== null) return unreadable();
            continue;
          }
          if (question.result_status !== 'rejected' ||
              !Value.Check(InquiryRejectionReason, question.rejection_reason)) return unreadable();
          const at = Date.parse(resultAt);
          if (!latestRejection || at > latestRejection.at ||
              (at === latestRejection.at && question.ordinal > latestRejection.ordinal)) {
            latestRejection = { at, ordinal: question.ordinal, reason: question.rejection_reason };
          }
        }
        return {
          inquiry_id: row.inquiry_id,
          case_id: row.case_id,
          evidence_refs: row.case_refs as string[],
          state: 'pending' as const,
          started_at: startedAt,
          last_update: latestIso(candidates),
          error_code: latestRejection?.reason ?? null,
          questions_pending: pending,
          questions_total: questions.length,
        };
      });
      inquiries.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)
        || (a.inquiry_id < b.inquiry_id ? 1 : a.inquiry_id > b.inquiry_id ? -1 : 0));

      return reply.send({ v: '1.0', lab_id: actor.labId, turns, inquiries });
    } catch {
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
  });

  app.get<{ Params: { id: string } }>('/api/v1/observations/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    return proxyTo(actorApi(actor), req, reply);
  });

  app.get<{ Params: { id: string } }>('/api/v1/entities/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const parts = decodeURIComponent(req.params.id).split(':');
    if (parts.length !== 3 || parts.some((part) => !part)) {
      return reply.code(400).header('Cache-Control', 'no-store').send({ error: 'invalid_entity_id' });
    }
    const [orgId, source, nativeInvoiceId] = parts as [string, string, string];
    const { rows: observations } = await options.pool.query<{
      ref: string; record: Record<string, unknown>; received_at: Date;
      org_id: string; source: string; native_invoice_id: string;
    }>(`SELECT ref, record, received_at, org_id, source, native_invoice_id FROM observations
        WHERE lab_id=$1 AND org_id=$2 AND source=$3 AND native_invoice_id=$4
        ORDER BY received_at, ref`, [actor.labId, orgId, source, nativeInvoiceId]);
    const cases = (await caseRows(actor.labId, 'AND c.org_id=$2 AND c.source=$3 AND c.native_invoice_id=$4',
      [orgId, source, nativeInvoiceId]));
    if (!observations.length && !cases.length) {
      return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'entity_not_found' });
    }
    const labels = await labelsFor(actor.labId, cases.map((row) => row.owner));
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      entity: { org_id: orgId, source, native_invoice_id: nativeInvoiceId },
      observations: observations.map((row) => observeRow(row)),
      cases: cases.map((row) => ({ ...caseView(row), owner_display_name: labels[row.owner] ?? fallbackMemberLabel(row.owner) })),
      labels,
    });
  });

  app.get('/api/v1/changes', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const query = req.query as { after?: string };
    const after = query.after ? decodeCursor(query.after) : null;
    if (query.after && !after) {
      return reply.code(400).header('Cache-Control', 'no-store').send({ error: 'invalid_cursor' });
    }
    const { rows } = await options.pool.query<{
      case_id: string; revision: number; principal_id: string; change: Record<string, unknown>; recorded_at: Date;
    }>(`
      SELECT h.case_id::text AS case_id, h.revision, h.principal_id, h.change, h.recorded_at
      FROM case_changes h WHERE h.lab_id=$1
      ${after ? 'AND (h.recorded_at, h.case_id::text, h.revision) > ($2::timestamptz, $3, $4)' : ''}
      ORDER BY h.recorded_at, h.case_id, h.revision LIMIT 100`,
    after ? [actor.labId, after.t, after.c, after.r] : [actor.labId]);
    const labels = await labelsFor(actor.labId, rows.map((row) => row.principal_id));
    const last = rows.at(-1);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      cursor: last ? encodeCursor({ recorded_at: last.recorded_at, case_id: last.case_id, revision: last.revision })
        : query.after ?? null,
      changes: rows.map((row) => ({
        case_id: row.case_id, revision: row.revision, principal_id: row.principal_id,
        principal_label: labels[row.principal_id] ?? fallbackMemberLabel(row.principal_id),
        change: row.change, recorded_at: row.recorded_at.toISOString(),
      })),
    });
  });

  app.get('/api/v1/search', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    try {
      const rawQuery = req.query as Record<string, unknown>;
      const scope = parseSearchScope(rawQuery);
      const scopeHash = searchScopeHash(scope);
      const bucketParam = parseBucketParam(rawQuery);
      const cursorRaw = parseCursorRaw(rawQuery);
      let pinRaw = parsePinRaw(rawQuery);
      let cursor: SearchCursor | null = null;
      if (cursorRaw !== null) {
        cursor = decodeSearchCursor(cursorRaw, options.sessionSecret);
        if (!cursor || cursor.lab !== actor.labId) throw new SearchInputError(400, 'invalid_cursor');
        if (cursor.scope !== scopeHash) throw new SearchInputError(400, 'cursor_scope_mismatch');
        if ((scope.last !== null) !== (cursor.from_at !== null)) throw new SearchInputError(400, 'invalid_cursor');
        if (pinRaw !== null && pinRaw !== cursor.pinned_at) throw new SearchInputError(400, 'invalid_cursor');
        pinRaw = cursor.pinned_at;
      }
      let pinnedAt: string;
      let fromAt: string | null;
      if (cursor) {
        pinnedAt = cursor.pinned_at;
        fromAt = scope.last !== null ? cursor.from_at : scope.from;
      } else {
        const resolved = await resolveSearchPinned(options.pool, scope, pinRaw);
        pinnedAt = resolved.pinnedAt;
        fromAt = scope.last !== null ? resolved.windowFrom : scope.from;
      }
      if (scope.last !== null && fromAt === null) throw new SearchInputError(400, 'invalid_cursor');
      const toAt = scope.last !== null ? (scope.by === 'occurred' ? pinnedAt : null) : scope.to;
      const newerWindow = scope.last === null
        ? { fromAt, toAt }
        : await resolveSearchRollingWindow(options.pool, scope.last, scope.by);
      const timeSql = searchTimeSql('o', scope.by);

      const listParams = new SqlParams();
      const listWhere = searchWhere('o', actor.labId, scope, listParams, { pinnedAt, fromAt, toAt });
      if (cursor) listWhere.push(searchCursorWhere('o', scope.by, cursor, listParams));
      const { rows: listRows } = await options.pool.query<SearchObservationRow>(`
        SELECT o.ref::text AS ref, o.record, o.received_at, o.org_id, o.source, o.native_invoice_id,
               to_char(${timeSql} AT TIME ZONE 'UTC', ${SEARCH_TIME_FORMAT}) AS cursor_time
        FROM observations o
        WHERE ${listWhere.join(' AND ')}
        ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC
        LIMIT ${SEARCH_PAGE_SIZE + 1}`, listParams.values);
      const hasMore = listRows.length > SEARCH_PAGE_SIZE;
      const pageRows = hasMore ? listRows.slice(0, SEARCH_PAGE_SIZE) : listRows;
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && lastRow
        ? encodeSearchCursor({
            v: 1, lab: actor.labId, scope: scopeHash, pinned_at: pinnedAt,
            from_at: scope.last !== null ? fromAt : null,
            t: lastRow.cursor_time, ref: lastRow.ref,
          }, options.sessionSecret)
        : null;

      const totalParams = new SqlParams();
      const totalWhere = searchWhere('o', actor.labId, scope, totalParams, { pinnedAt, fromAt, toAt });
      const totalsObservations = await cappedCount(options.pool, 'FROM observations o', totalWhere, totalParams);

      const newerParams = new SqlParams();
      const newerWhere = searchWhere('o', actor.labId, scope, newerParams, {
        newerThan: pinnedAt, fromAt: newerWindow.fromAt, toAt: newerWindow.toAt,
      });
      const newerObservations = await cappedCount(options.pool, 'FROM observations o', newerWhere, newerParams);

      const caseListParams = new SqlParams();
      const caseListWhere = searchWhere('o', actor.labId, scope, caseListParams, {
        pinnedAt, fromAt, toAt, caseAlias: 'c',
      });
      const caseListFrom = searchCaseFromSql(timeSql, caseListWhere, caseListParams, pinnedAt);
      const { rows: caseListRows } = await options.pool.query<CaseRow>(`
        SELECT c.case_id::text AS case_id, c.revision, c.owner, c.status, c.org_id, c.source,
               c.native_invoice_id, c.evidence_ref::text AS evidence_ref,
               src.record AS source_record,
               COALESCE((SELECT array_agg(h.change->'input'->>'evidence_ref' ORDER BY h.revision)
                         FROM case_changes h
                         WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id
                           AND h.change->'input'->>'kind'='attach'), '{}') AS attached_refs,
               COALESCE((SELECT min(h.recorded_at) FROM case_changes h
                         WHERE h.lab_id=c.lab_id AND h.case_id=c.case_id), clock_timestamp()) AS opened_at
        ${caseListFrom}
        LEFT JOIN observations src ON src.lab_id=c.lab_id AND src.ref=c.evidence_ref
        ORDER BY ${timeSql} DESC NULLS LAST, o.ref::text DESC, c.case_id::text DESC
        LIMIT ${SEARCH_PAGE_SIZE}`, caseListParams.values);

      const caseTotalParams = new SqlParams();
      const caseTotalWhere = searchWhere('o', actor.labId, scope, caseTotalParams, {
        pinnedAt, fromAt, toAt, caseAlias: 'c',
      });
      const caseTotalFrom = searchCaseFromSql(timeSql, caseTotalWhere, caseTotalParams, pinnedAt);
      const totalsCases = await cappedCount(options.pool, caseTotalFrom, [], caseTotalParams);

      const caseNewerParams = new SqlParams();
      const caseNewerWhere = searchWhere('o', actor.labId, scope, caseNewerParams, {
        newerThan: pinnedAt, fromAt: newerWindow.fromAt, toAt: newerWindow.toAt, caseAlias: 'c',
      });
      const caseNewerFrom = searchCaseFromSql(timeSql, caseNewerWhere, caseNewerParams);
      const newerCases = await cappedCount(options.pool, caseNewerFrom, [], caseNewerParams);

      let buckets: SearchBuckets | null = null;
      if (totalsObservations.count > 0 || totalsCases.count > 0) {
        const spans: Array<{ low: number | null; high: number | null }> = [];
        if (totalsObservations.count > 0) {
          const boundsParams = new SqlParams();
          const boundsWhere = searchWhere('o', actor.labId, scope, boundsParams, { pinnedAt, fromAt, toAt });
          spans.push(await searchBounds(options.pool, 'FROM observations o', timeSql, boundsWhere, boundsParams));
        }
        if (totalsCases.count > 0) {
          const boundsParams = new SqlParams();
          const boundsWhere = searchWhere('o', actor.labId, scope, boundsParams, {
            pinnedAt, fromAt, toAt, caseAlias: 'c',
          });
          const boundsFrom = searchCaseFromSql(timeSql, boundsWhere, boundsParams, pinnedAt);
          spans.push(await searchBounds(options.pool, boundsFrom, timeSql, [], boundsParams));
        }
        let dataLow: number | null = null;
        let dataHigh: number | null = null;
        for (const span of spans) {
          if (span.low !== null) dataLow = dataLow === null ? span.low : Math.min(dataLow, span.low);
          if (span.high !== null) dataHigh = dataHigh === null ? span.high : Math.max(dataHigh, span.high);
        }
        const lowMs = fromAt !== null ? instantFloorMs(fromAt) : dataLow;
        const highMs = toAt !== null
          ? instantFloorMs(toAt) - (instantHasSubMs(toAt) ? 0 : 1)
          : dataHigh;
        if (lowMs !== null && highMs !== null && Number.isFinite(lowMs) && Number.isFinite(highMs) && highMs >= lowMs) {
          const stepMinutes = chooseBucketMinutes(lowMs, highMs, bucketParam);
          const stepMs = stepMinutes * 60_000;
          const firstIndex = Math.floor(lowMs / stepMs);
          const lastIndex = Math.floor(highMs / stepMs);
          const sliceCount = lastIndex - firstIndex + 1;
          if (sliceCount > SEARCH_MAX_BUCKETS) {
            if (bucketParam !== null) throw new SearchInputError(422, 'invalid_filter', 'bucket');
            throw new Error('search_bucket_overflow');
          }
          if (sliceCount > 0) {
            const build = () => Array.from({ length: sliceCount }, (_, index) => ({
              from: new Date((firstIndex + index) * stepMs).toISOString(),
              to: new Date((firstIndex + index + 1) * stepMs).toISOString(),
              count: 0,
            }));
            const observationBuckets = build();
            const caseBuckets = build();
            if (totalsObservations.count > 0) {
              const bucketParams = new SqlParams();
              const bucketWhere = searchWhere('o', actor.labId, scope, bucketParams, { pinnedAt, fromAt, toAt });
              const rows = await searchBucketCounts(
                options.pool, 'FROM observations o', timeSql, bucketWhere, bucketParams, stepMs);
              fillBuckets(observationBuckets, firstIndex, rows);
            }
            if (totalsCases.count > 0) {
              const bucketParams = new SqlParams();
              const bucketWhere = searchWhere('o', actor.labId, scope, bucketParams, {
                pinnedAt, fromAt, toAt, caseAlias: 'c',
              });
              const bucketFrom = searchCaseFromSql(timeSql, bucketWhere, bucketParams, pinnedAt);
              const rows = await searchBucketCounts(
                options.pool, bucketFrom, timeSql, [], bucketParams, stepMs);
              fillBuckets(caseBuckets, firstIndex, rows);
            }
            buckets = {
              by: scope.by, step_minutes: stepMinutes,
              observations: observationBuckets, cases: caseBuckets,
            };
          }
        }
      }

      const sourceFreshness = await searchSourceFreshness(
        options.pool, actor.labId, scope, hostedNow(), freshness.stale_after_seconds);
      const observationLinks = await observationCaseLinkRows(
        actor.labId, pageRows.map((row) => row.ref));
      const labelOwners = [...new Set([
        ...caseListRows.map((row) => row.owner),
        ...[...observationLinks.values()].flatMap((entry) => [
          ...entry.opened_from.map((row) => row.owner),
          ...entry.cited_by.flatMap((citedEntry) => [
            citedEntry.row.owner,
            ...citedEntry.citations.flatMap((citation) =>
              citation.source === 'analyst' ? [citation.authored_by] : []),
          ]),
        ]),
      ])];
      const allLabels = await labelsFor(actor.labId, labelOwners);
      const labels: Record<string, string> = {};
      for (const row of caseListRows) {
        labels[row.owner] = allLabels[row.owner] ?? fallbackMemberLabel(row.owner);
      }
      const linkView = (row: CaseRow): SearchCaseLink => ({
        ...caseView(row),
        owner_display_name: allLabels[row.owner] ?? fallbackMemberLabel(row.owner),
        simulated: simulatedSourceRecord(row.source_record),
      });
      const citedView = (entry: {
        row: CaseRow; citations: SearchRawCitation[];
      }): SearchLinkedCase => ({
        ...linkView(entry.row),
        citations: entry.citations.map((citation): SearchCitation => citation.source === 'analyst'
          ? {
              ...citation,
              authored_by_label: allLabels[citation.authored_by]
                ?? fallbackMemberLabel(citation.authored_by),
            }
          : citation),
      });
      const observationCaseLinks: SearchObservationCaseLinks[] = pageRows.map((row) => {
        const entry = observationLinks.get(row.ref);
        return {
          ref: row.ref,
          opened_from: (entry?.opened_from ?? []).map(linkView),
          cited_by: (entry?.cited_by ?? []).map(citedView),
        };
      });
      return reply.header('Cache-Control', 'no-store').send({
        v: '1.0', lab_id: actor.labId,
        query: { q: scope.q, org_id: scope.org, source: scope.source, native_invoice_id: scope.item },
        filters: {
          q: scope.q, org: scope.org, source: scope.source, item: scope.item,
          only: canonicalFilters(scope.only).map(([field, value]) => `${field}:${value}`),
          not: canonicalFilters(scope.not).map(([field, value]) => `${field}:${value}`),
          by: scope.by, from: scope.from, to: scope.to, last: scope.last,
        },
        pinned_at: pinnedAt, window: { from: fromAt, to: toAt },
        page_size: SEARCH_PAGE_SIZE, next_cursor: nextCursor,
        source_freshness: sourceFreshness,
        totals: {
          observations: totalsObservations, cases: totalsCases,
          newer: newerObservations, newer_cases: newerCases,
        },
        count_cap: SEARCH_COUNT_CAP, buckets,
        observations: pageRows.map((row) => observeRow(row)),
        cases: caseListRows.map((row) => linkView(row)),
        observation_case_links: observationCaseLinks,
        highlights: pageRows.slice(0, 5).map((row) => ({ kind: 'observation', id: row.ref, label: row.native_invoice_id })),
        labels,
      });
    } catch (error) {
      if (error instanceof SearchInputError) {
        const body: Record<string, string> = { error: error.code };
        if (error.field) body.field = error.field;
        return reply.code(error.status).header('Cache-Control', 'no-store').send(body);
      }
      return reply.code(500).header('Cache-Control', 'no-store').send({ error: 'search_unavailable' });
    }
  });

  // ---------- Personal views ----------
  app.get('/api/v1/views', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      view_id: string; name: string; filters: unknown; created_at: Date;
    }>('SELECT view_id, name, filters, created_at FROM hosted_views WHERE lab_id=$1 AND principal_id=$2 ORDER BY created_at, view_id',
    [actor.labId, actor.principalId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      views: rows.map((row) => ({ view_id: row.view_id, name: row.name, filters: row.filters, created_at: row.created_at.toISOString() })),
    });
  });

  app.post('/api/v1/views', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const body = req.body as { name?: unknown; filters?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.name !== 'string' || !body.name.trim() || [...body.name.trim()].length > 80 ||
        !validViewFilters(body.filters)) {
      return reply.code(422).header('Cache-Control', 'no-store').send({ error: 'invalid_view' });
    }
    const viewId = `view-${randomUUID()}`;
    const name = body.name.trim();
    const filters = body.filters;
    const { rows: [row] } = await options.pool.query<{ created_at: Date }>(`
      INSERT INTO hosted_views (lab_id, principal_id, view_id, name, filters)
      VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING created_at`,
    [actor.labId, actor.principalId, viewId, name, JSON.stringify(filters)]);
    return reply.code(201).header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, view_id: viewId, name, filters, created_at: row!.created_at.toISOString(),
    });
  });

  app.delete<{ Params: { id: string } }>('/api/v1/views/:id', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rowCount } = await options.pool.query(
      'DELETE FROM hosted_views WHERE lab_id=$1 AND principal_id=$2 AND view_id=$3',
      [actor.labId, actor.principalId, req.params.id]);
    if (!rowCount) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'view_not_found' });
    return reply.header('Cache-Control', 'no-store').send({ v: '1.0', lab_id: actor.labId, deleted: true, view_id: req.params.id });
  });

  // ---------- Membership ----------
  app.get('/api/v1/members', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    const { rows } = await options.pool.query<{
      principal_id: string; role: HostedRole; revoked_at: Date | null;
      given_name: string | null; family_name: string | null; display_name: string | null;
    }>(`
      SELECT m.principal_id, m.role, m.revoked_at, p.given_name, p.family_name, p.display_name
      FROM memberships m LEFT JOIN hosted_profiles p ON p.lab_id=m.lab_id AND p.principal_id=m.principal_id
      WHERE m.lab_id=$1 ORDER BY m.principal_id`, [actor.labId]);
    return reply.header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId,
      members: rows.map((row) => ({
        principal_id: row.principal_id, role: row.role, active: row.revoked_at === null,
        display_name: profileLabel(row.principal_id, row),
      })),
    });
  });

  app.post<{ Params: { principalId: string } }>('/api/v1/members/:principalId/role', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (actor.role !== 'owner') return reply.code(403).send({ error: 'owner_required' });
    const body = req.body as { role?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !['viewer', 'operator', 'owner'].includes(String(body.role))) {
      return reply.code(422).send({ error: 'invalid_role' });
    }
    const { rowCount } = await options.pool.query(
      'UPDATE memberships SET role=$3 WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [actor.labId, req.params.principalId, body.role]);
    if (!rowCount) return reply.code(404).send({ error: 'member_not_found' });
    return reply.code(200).send({ v: '1.0', lab_id: actor.labId, principal_id: req.params.principalId, role: body.role });
  });

  // ---------- Controlled synthetic lab observation ingest ----------
  // Operator/owner-authenticated lab control route for controlled synthetic
  // invoice-dispute observations only. It is not a connector upload path and
  // not the public test interface: the explicit synthetic lab scope is seeded
  // server-side and this route never mints connector scopes from operator
  // input, native records enter only through the scoped connector observation
  // route, and a viewer session is refused. Identical replay is idempotent; a
  // differing record with the same native id stays a 409 source_record_conflict.
  app.post('/api/v1/controlled/observations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const actor = await requireActor(req, reply);
    if (!actor) return;
    if (actor.role === 'viewer') return reply.code(403).send({ error: 'membership_required' });
    if (!Value.Check(ControlledObservationInput, req.body)) {
      return reply.code(422).send({ error: 'invalid_controlled_observation' });
    }
    try {
      const observations = [];
      for (const record of req.body.records) {
        observations.push(await store.ingest(
          { labId, connectorId: HOSTED_CONTROLLED_CONNECTOR_ID }, record));
      }
      return {
        v: '1.0', lab_id: labId, basis: 'controlled_synthetic',
        connector_id: HOSTED_CONTROLLED_CONNECTOR_ID, observations,
      };
    } catch (error) {
      return rejectionReply(reply, error);
    }
  });

  // ---------- Hosted effective authority ----------
  // Same lab grants, order and legacy fields as the manual read, plus
  // server-clock eligibility recomputed on every request (including while a
  // tab stays open) and active global/case pauses. effective_state follows the
  // dispatch order (pause, revocation, clock window, grant scope) and
  // effective_until is the window end only while eligible, null otherwise.
  // Eligibility never promises execution: approval, target revision, predicate,
  // credential and readback checks still happen at dispatch. The manual
  // /api/v1/authority contract is unchanged.
  app.get('/api/v1/authority', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    reply.header('Cache-Control', 'no-store');
    if (!boundedActions) return reply.code(503).send({ error: 'bounded_actions_unavailable' });
    try {
      return await boundedActions.effectiveAuthority(
        { labId: actor.labId, principalId: actor.principalId });
    } catch (error) {
      if (error instanceof Rejection) return rejectionReply(reply, error);
      return reply.code(500).send({ error: 'hosted_operation_failed' });
    }
  });

  // ---------- Existing manual API routes (real actor, server-side role checks) ----------
  app.all('/api/v1/*', async (req, reply) => {
    const actor = await requireActor(req, reply);
    if (!actor) return;
    if (actor.role === 'viewer' && req.method !== 'GET' && req.method !== 'HEAD') {
      return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'membership_required' });
    }
    return proxyTo(actorApi(actor), req, reply);
  });

  // ---------- Static hosted console and frozen explorer ----------
  function sendText(reply: FastifyReply, status: number, type: string, body: string | Buffer,
    headers: Record<string, string>, head = false) {
    reply.code(status)
      .header('Content-Type', type)
      .header('Content-Length', Buffer.byteLength(body))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(headers)) reply.header(key, value);
    return reply.send(head ? undefined : body);
  }

  async function readAsset(dir: URL, file: string): Promise<string | Buffer> {
    try {
      return await readFile(new URL(file, dir));
    } catch {
      const error = new Error('asset_unavailable') as Error & { statusCode?: number };
      error.statusCode = 503;
      throw error;
    }
  }

  async function consolePage(req: FastifyRequest, reply: FastifyReply) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
        { Allow: 'GET, HEAD', 'Content-Security-Policy': HOSTED_CSP }, false);
    }
    let body: string | Buffer;
    try { body = await readAsset(WEB_HOSTED_DIR, 'index.html'); } catch {
      return sendText(reply, 503, 'text/plain; charset=utf-8', '{"error":"console_unavailable"}\n', { 'Content-Security-Policy': HOSTED_CSP });
    }
    return sendText(reply, 200, 'text/html; charset=utf-8', body, { 'Content-Security-Policy': HOSTED_CSP }, req.method === 'HEAD');
  }
  const STATIC_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
  function staticRoute(url: string, handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
    app.route({ method: [...STATIC_METHODS], url, handler });
  }
  staticRoute('/', consolePage);
  staticRoute('/shift', consolePage);

  function staticAsset(dir: URL, file: string, type: string, csp: string, _nonceName: string) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
          { Allow: 'GET, HEAD', 'Content-Security-Policy': csp });
      }
      let body: string | Buffer;
      try { body = await readAsset(dir, file); } catch {
        return sendText(reply, 503, 'text/plain; charset=utf-8', '{"error":"asset_unavailable"}\n', { 'Content-Security-Policy': csp });
      }
      return sendText(reply, 200, type, body, { 'Content-Security-Policy': csp }, req.method === 'HEAD');
    };
  }

  const consoleJs = staticAsset(WEB_HOSTED_DIR, 'console.js', 'text/javascript; charset=utf-8', HOSTED_CSP, 'console-js');
  const consoleCss = staticAsset(WEB_HOSTED_DIR, 'console.css', 'text/css; charset=utf-8', HOSTED_CSP, 'console-css');
  staticRoute('/console.js', consoleJs);
  staticRoute('/console.css', consoleCss);
  // Only these exact font files are served, so no path from a request reaches the disk.
  for (const font of ['hanken-grotesk', 'inter', 'jetbrains-mono']) {
    staticRoute(`/fonts/${font}.woff2`, staticAsset(WEB_HOSTED_DIR, `fonts/${font}.woff2`, 'font/woff2', HOSTED_CSP, `font-${font}`));
  }

  // The explorer is the exact frozen static bundle and nothing live.
  const explorerPage = staticAsset(EXPLORER_DIR, 'index.html', 'text/html; charset=utf-8', EXPLORER_CSP, 'explorer-page');
  staticRoute('/explore', explorerPage);
  app.all('/explore/', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(reply, 405, 'text/plain; charset=utf-8', '{"error":"method_not_allowed"}\n',
        { Allow: 'GET, HEAD', 'Content-Security-Policy': EXPLORER_CSP });
    }
    return sendText(reply, 308, 'text/plain; charset=utf-8', '', { Location: '/explore', 'Content-Security-Policy': EXPLORER_CSP }, true);
  });
  const explorerStyles = staticAsset(EXPLORER_DIR, 'styles.css', 'text/css; charset=utf-8', EXPLORER_CSP, 'explorer-styles');
  const explorerJs = staticAsset(EXPLORER_DIR, 'app.js', 'text/javascript; charset=utf-8', EXPLORER_CSP, 'explorer-js');
  const explorerSnapshotJs = staticAsset(EXPLORER_DIR, 'snapshot.js', 'text/javascript; charset=utf-8', EXPLORER_CSP, 'explorer-snapshot-js');
  const showcase = staticAsset(EXPLORER_DIR, 'snapshot.json', 'application/json; charset=utf-8', EXPLORER_CSP, 'showcase');
  staticRoute('/styles.css', explorerStyles);
  staticRoute('/app.js', explorerJs);
  staticRoute('/snapshot.js', explorerSnapshotJs);
  staticRoute('/showcase', showcase);

  app.get('/health', async (_req, reply) => {
    try {
      await options.pool.query('SELECT 1');
      return reply.header('Cache-Control', 'no-store').send({
        status: 'ok', service: 'ares-hosted', database: 'ok', lab_id: labId,
        time: new Date(nowMs()).toISOString(),
        git_commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.ARES_GIT_COMMIT ?? null,
      });
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({ status: 'unavailable', service: 'ares-hosted', database: 'unavailable' });
    }
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).header('Cache-Control', 'no-store').send({ error: 'not_found' }));
  app.setErrorHandler((error, _req, reply) => {
    const status = typeof (error as { statusCode?: unknown }).statusCode === 'number'
      ? (error as { statusCode: number }).statusCode : 500;
    if (status >= 400 && status < 500) {
      return reply.header('Cache-Control', 'no-store').code(status).send({ error: 'invalid_request' });
    }
    return reply.header('Cache-Control', 'no-store').code(500).send({ error: 'hosted_operation_failed' });
  });

  return {
    app,
    identity,
    store,
    migrations: () => applyHostedMigrations(options.pool),
    labelsFor: (ids: string[]) => labelsFor(labId, ids),
    close: async () => {
      await Promise.allSettled([...actorApis.values()].map((api) => api.close()));
      actorApis.clear();
      await app.close();
      await identity.close();
    },
    inject: (input: string | InjectOptions) => app.inject(input),
  };
}

export type HostedApp = Awaited<ReturnType<typeof createHostedApp>>;
