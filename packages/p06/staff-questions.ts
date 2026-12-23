import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import { isUtc } from '../contracts/v1.js';
import {
  StaffAnswerInput as StaffAnswerInputSchema,
  StaffAskRequest as StaffAskRequestSchema,
  StaffQuestionDelivery as StaffQuestionDeliverySchema,
  StaffQuestionView as StaffQuestionViewSchema,
  type StaffAnswerInput,
  type StaffAskRequest,
  type StaffDeliveryStatus,
  type StaffQuestionAnswer,
  type StaffQuestionDelivery,
  type StaffQuestionView,
  type StaffQuestionsRead,
} from '../contracts/p06.js';
import { validateSeatDirectory, type SeatDestinationMap } from '../p04/delivery.js';
import { Rejection, type Member } from '../core/store.js';

const SEAT_ADDRESS_PATTERN = /^[a-z0-9][a-z0-9_-]*@[a-z0-9][a-z0-9_-]*$/i;
const STAFF_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

const DELIVERY_STATUSES = new Set<StaffDeliveryStatus>([
  'delivered', 'rendered_unconfirmed', 'recorded', 'retained', 'bridged', 'unconfirmed',
]);
const MESSAGE_DELIVERY_STATUSES = new Set<StaffDeliveryStatus>([
  'delivered', 'rendered_unconfirmed', 'recorded', 'retained', 'bridged',
]);
const ANSWERABLE_DELIVERY_STATUSES = new Set<StaffDeliveryStatus>([
  'delivered', 'rendered_unconfirmed', 'bridged',
]);

type QuestionRow = {
  question_id: string;
  request_id: string;
  case_id: string;
  seat: string;
  question: string;
  business_refs: string[];
  request: StaffAskRequest;
  recorded_by: string;
  recorded_at: Date;
};

type DeliveryRow = {
  destination: string;
  sender: string;
  status: string;
  recorded_at: Date;
};

type AnswerRow = {
  question_id: string;
  request_id: string;
  seat: string;
  body: string;
  input: StaffAnswerInput;
  recorded_by: string;
  recorded_at: Date;
};

type CaseSubject = { org_id: string; source: string; native_invoice_id: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Trusted composition bindings: the fixture or composition that knows the staff seat
// directory, the customer organizations each seat is assigned to, and the local caller
// principal's verified staff seat supplies these narrow joins. They are never taken from
// a request payload or a seat label chosen by the caller.
export type StaffSeatOrgScopes = Readonly<Record<string, readonly string[]>>;
export type StaffSeatIdentity = {
  aresLabId: string;
  principalId: string;
  seat: string;
};

function validateSeatOrgScopes(
  value: unknown, allowedSeats: ReadonlySet<string>,
): Map<string, ReadonlySet<string>> {
  if (!isRecord(value)) throw new Error('invalid_staff_question_config');
  const scopes = new Map<string, ReadonlySet<string>>();
  for (const [seat, orgs] of Object.entries(value)) {
    if (!allowedSeats.has(seat)) throw new Error('invalid_staff_question_config');
    if (!Array.isArray(orgs) || orgs.length === 0)
      throw new Error('invalid_staff_question_config');
    const orgSet = new Set<string>();
    for (const org of orgs) {
      if (typeof org !== 'string' || !STAFF_ID_PATTERN.test(org) || orgSet.has(org))
        throw new Error('invalid_staff_question_config');
      orgSet.add(org);
    }
    scopes.set(seat, orgSet);
  }
  return scopes;
}

function validateSeatIdentities(
  value: unknown, aresLabId: string, allowedSeats: ReadonlySet<string>,
): Map<string, string> {
  if (!Array.isArray(value)) throw new Error('invalid_staff_question_config');
  const identities = new Map<string, string>();
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error('invalid_staff_question_config');
    const keys = Object.keys(entry).sort();
    if (keys.length !== 3 || keys[0] !== 'aresLabId' || keys[1] !== 'principalId' ||
      keys[2] !== 'seat')
      throw new Error('invalid_staff_question_config');
    const { aresLabId: entryLab, principalId, seat } = entry;
    if (entryLab !== aresLabId || typeof principalId !== 'string' ||
      !STAFF_ID_PATTERN.test(principalId) || typeof seat !== 'string' ||
      !allowedSeats.has(seat))
      throw new Error('invalid_staff_question_config');
    if (identities.has(principalId)) throw new Error('invalid_staff_question_config');
    identities.set(principalId, seat);
  }
  return identities;
}

export type StaffQuestionConfig = { guardianContact: string };

export function validateStaffQuestionConfig(value: unknown): StaffQuestionConfig {
  if (!isRecord(value)) throw new Error('invalid_staff_question_config');
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'guardian_contact')
    throw new Error('invalid_staff_question_config');
  const contact = value.guardian_contact;
  if (typeof contact !== 'string' || !SEAT_ADDRESS_PATTERN.test(contact))
    throw new Error('invalid_staff_question_config');
  return { guardianContact: contact };
}

export async function loadStaffQuestionConfig(path: string): Promise<StaffQuestionConfig> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error('staff_question_config_unavailable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('invalid_staff_question_config');
  }
  return validateStaffQuestionConfig(parsed);
}

export class StaffQuestionDeliveryError extends Error {
  constructor(readonly code: string, readonly detail: string = code) {
    super(detail);
    this.name = 'StaffQuestionDeliveryError';
  }
}

export type StaffMessageDeliveryStatus = Exclude<StaffDeliveryStatus, 'unconfirmed'>;
export type StaffMessageDeliverRequest = { destination: string; sender: string; text: string };
export type StaffMessageDeliverResult = { status: StaffMessageDeliveryStatus };
export type StaffMessageDeliverer = (
  request: StaffMessageDeliverRequest,
) => Promise<StaffMessageDeliverResult>;

export type StaffCommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  error: string | null;
};

export type StaffCommandRunner = (
  argv: string[],
  env: NodeJS.ProcessEnv,
) => Promise<StaffCommandResult>;

function runStaffRigCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<StaffCommandResult> {
  const [program, ...args] = argv;
  return new Promise((resolve) => {
    if (!program) {
      resolve({ code: null, stdout: '', stderr: '', signal: null, error: 'missing_command' });
      return;
    }
    execFile(
      program,
      args,
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!error) {
          resolve({ code: 0, stdout: out, stderr: err, signal: null, error: null });
          return;
        }
        const errno = error as NodeJS.ErrnoException & { signal?: NodeJS.Signals | null };
        const exitCode = typeof errno.code === 'number' ? errno.code : null;
        const detail = exitCode !== null ? null : String(errno.code ?? errno.message);
        resolve({
          code: exitCode, stdout: out, stderr: err, signal: errno.signal ?? null, error: detail,
        });
      },
    );
  });
}

// The only staff-seat message consumer approved to receive a delivered question: an OpenRig
// community-harness Hermes seat whose pane is running the harness (not a shell). Delivered text
// is conversation input to that consumer, never a shell command line. A terminal seat's shell
// would execute the lines, so it is refused; absent, duplicate, unknown or stopped seats fail
// closed before any message text is written or sent.
const APPROVED_RECEIVER_RUNTIME = 'hermes';
const SHELL_FOREGROUND_BASENAMES = new Set([
  'bash', 'zsh', 'sh', 'fish', 'nu', 'dash', 'ksh', 'tcsh', 'csh',
  'powershell', 'pwsh', 'cmd',
]);

function foregroundIsShell(command: string): boolean {
  const trimmed = command.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  const withoutLogin = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed;
  const basename = withoutLogin.split('/').pop() ?? withoutLogin;
  return SHELL_FOREGROUND_BASENAMES.has(basename.replace(/\.exe$/, ''));
}

type ReceiverVerdict = { ok: true } | { ok: false; reason: string };

function verifyApprovedReceiver(
  node: Record<string, unknown>, destination: string, rig: string,
): ReceiverVerdict {
  if (node.canonicalSessionName !== destination) return { ok: false, reason: 'session_mismatch' };
  if (node.rigName !== rig) return { ok: false, reason: 'rig_mismatch' };
  if (node.nodeKind !== 'agent') return { ok: false, reason: 'not_agent_seat' };
  if (node.attachmentType !== 'tmux') return { ok: false, reason: 'not_tmux_bound' };
  if (node.runtime !== APPROVED_RECEIVER_RUNTIME) return { ok: false, reason: 'runtime_not_approved' };
  if (node.sessionStatus !== 'running') return { ok: false, reason: 'session_not_running' };
  if (node.startupStatus !== 'ready') return { ok: false, reason: 'startup_not_ready' };
  if (node.lifecycleState !== 'running') return { ok: false, reason: 'lifecycle_not_running' };
  if (node.occupantLifecycle !== 'active') return { ok: false, reason: 'occupant_not_active' };
  if (node.intentionallyStopped !== false) return { ok: false, reason: 'seat_stopped' };
  if (node.standbyStopped === true || node.stopRequested === true || node.externalAttachment !== undefined)
    return { ok: false, reason: 'seat_stopping_or_external' };
  if (node.agentLiveness !== undefined && node.agentLiveness !== null)
    return { ok: false, reason: 'shell_foreground' };
  const harness = node.communityHarness;
  if (!isRecord(harness)) return { ok: false, reason: 'community_harness_missing' };
  if (harness.harness !== APPROVED_RECEIVER_RUNTIME || harness.community !== true ||
    harness.testedByOpenRig !== false)
    return { ok: false, reason: 'community_harness_mismatch' };
  if (harness.presetError !== undefined && harness.presetError !== null)
    return { ok: false, reason: 'community_harness_unusable' };
  const named = typeof harness.namedConversation === 'string' &&
    harness.namedConversation.trim().length > 0;
  const reported = typeof harness.reportedConversation === 'string' &&
    harness.reportedConversation.trim().length > 0;
  if (!named && !reported) return { ok: false, reason: 'conversation_unidentified' };
  const identity = node.identityVerdict;
  if (!isRecord(identity) || typeof identity.verdict !== 'string' ||
    typeof identity.observedAt !== 'string' || identity.observedAt.length === 0)
    return { ok: false, reason: 'identity_unknown' };
  if (identity.verdict !== 'verified' && identity.verdict !== 'unconfirmed')
    return { ok: false, reason: `identity_${identity.verdict}` };
  if (identity.verdict === 'unconfirmed' && identity.reason !== 'process_identity_unconfirmed')
    return {
      ok: false,
      reason: typeof identity.reason === 'string' ? `identity_${identity.reason}` : 'identity_unconfirmed',
    };
  const evidence = identity.evidence;
  if (!isRecord(evidence) || typeof evidence.observedCommand !== 'string' ||
    evidence.observedCommand.trim().length === 0)
    return { ok: false, reason: 'foreground_unknown' };
  if (foregroundIsShell(evidence.observedCommand))
    return { ok: false, reason: 'shell_foreground' };
  return { ok: true };
}

// Native OpenRig plain-message delivery for one staff question: `rig send <seat> --text-file
// <temp> --json` under the guardian's organizational contact (`OPENRIG_SESSION_NAME`), never
// `rig queue create` (a question does not become assigned work) and never `--from` (ignored).
// Before any question text is written or sent, `rig ps --nodes --rig <rig> --session <seat>
// --json --full` must positively identify the destination as an approved message consumer;
// absent, duplicate, unknown or shell-backed seats fail closed with zero send. The returned
// daemon result is validated and normalized; only an explicit delivered outcome is reported
// as delivered. Temp question text is 0600 in a unique directory removed after use.
export function openRigMessageDeliverer(options: {
  rigBin: string;
  runner?: StaffCommandRunner;
  tempRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): StaffMessageDeliverer {
  if (typeof options.rigBin !== 'string' || options.rigBin.trim().length === 0)
    throw new Error('invalid_rig_bin');
  const runner = options.runner ?? runStaffRigCommand;
  const baseEnv = options.baseEnv ?? process.env;
  return async ({ destination, sender, text }) => {
    if (!SEAT_ADDRESS_PATTERN.test(destination))
      throw new StaffQuestionDeliveryError('invalid_destination', 'destination must be an OpenRig seat address');
    if (!SEAT_ADDRESS_PATTERN.test(sender))
      throw new StaffQuestionDeliveryError('invalid_sender', 'sender must be an OpenRig organizational address');
    const env: NodeJS.ProcessEnv = { ...baseEnv, OPENRIG_SESSION_NAME: sender };
    delete env.RIGGED_SESSION_NAME;
    const rig = destination.slice(destination.indexOf('@') + 1);
    const preflight = await runner([
      options.rigBin, 'ps', '--nodes', '--rig', rig, '--session', destination, '--json', '--full',
    ], env);
    if (preflight.code !== 0) {
      const reason = preflight.error ?? `exit_${preflight.code ?? preflight.signal ?? 'unknown'}`;
      const stderr = preflight.stderr.trim().slice(0, 500);
      throw new StaffQuestionDeliveryError(
        'receiver_check_failed', stderr.length > 0 ? `${reason}: ${stderr}` : reason,
      );
    }
    let nodes: unknown;
    try {
      nodes = JSON.parse(preflight.stdout.trim());
    } catch {
      throw new StaffQuestionDeliveryError('receiver_check_invalid', 'rig ps did not return JSON');
    }
    if (!Array.isArray(nodes) || nodes.some((node) => !isRecord(node)))
      throw new StaffQuestionDeliveryError(
        'receiver_check_invalid', 'rig ps did not return a bare node array',
      );
    const matches = (nodes as Record<string, unknown>[])
      .filter((node) => node.canonicalSessionName === destination);
    if (matches.length === 0)
      throw new StaffQuestionDeliveryError('receiver_not_verified', 'receiver_absent');
    if (matches.length > 1)
      throw new StaffQuestionDeliveryError('receiver_not_verified', 'receiver_ambiguous');
    const verdict = verifyApprovedReceiver(matches[0]!, destination, rig);
    if (!verdict.ok)
      throw new StaffQuestionDeliveryError('receiver_not_verified', verdict.reason);
    const parent = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'ares-p06-staff-'));
    const textPath = join(parent, 'question.txt');
    try {
      const fd = await open(
        textPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        await fd.writeFile(text, 'utf8');
      } finally {
        await fd.close();
      }
      const argv = [options.rigBin, 'send', destination, '--text-file', textPath, '--json'];
      const result = await runner(argv, env);
      if (result.code !== 0) {
        const reason = result.error ?? `exit_${result.code ?? result.signal ?? 'unknown'}`;
        const stderr = result.stderr.trim().slice(0, 500);
        throw new StaffQuestionDeliveryError(
          'message_delivery_failed',
          stderr.length > 0 ? `${reason}: ${stderr}` : reason,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout.trim());
      } catch {
        throw new StaffQuestionDeliveryError('message_response_invalid', 'rig send did not return JSON');
      }
      if (!isRecord(parsed))
        throw new StaffQuestionDeliveryError('message_response_invalid', 'rig send returned a non-object result');
      if (parsed.ok !== true) {
        const error = typeof parsed.error === 'string' ? parsed.error.slice(0, 500) : 'rig send did not confirm success';
        throw new StaffQuestionDeliveryError('message_delivery_unconfirmed', error);
      }
      if (parsed.sessionName !== destination) {
        throw new StaffQuestionDeliveryError(
          'destination_mismatch',
          `expected destination ${destination}, received ${String(parsed.sessionName)}`,
        );
      }
      const outcome = parsed.outcome;
      if (typeof outcome === 'string') {
        switch (outcome) {
          case 'delivered': return { status: 'delivered' };
          case 'rendered-unconfirmed': return { status: 'rendered_unconfirmed' };
          case 'recorded': return { status: 'recorded' };
          case 'retained': return { status: 'retained' };
          case 'bridged': return { status: 'bridged' };
          default:
            throw new StaffQuestionDeliveryError(
              'message_response_invalid', `unknown rig send outcome: ${outcome}`,
            );
        }
      }
      if (parsed.verified === true) return { status: 'delivered' };
      // A successful transport reply without an explicit confirmed outcome landed but did not
      // confirm the render; never upgrade it to delivered.
      return { status: 'rendered_unconfirmed' };
    } finally {
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    }
  };
}

function staffQuestionMessage(questionId: string, input: StaffAskRequest): string {
  return [
    `Staff question ${questionId}`,
    `Case: ${input.case_id}`,
    `Business records: ${input.business_record_refs.join(', ')}`,
    `Question: ${input.question}`,
  ].join('\n');
}

// Scoped staff questions for one bound ARES lab. Allowed seats come from the composed P04 seat
// directory and must be authorized by trusted composed org scope for the case's organization
// before a question is stored or sent. The connector sends one normal OpenRig message under the
// guardian's organizational contact through the injected deliverer. Answers are attributed only
// from the caller's trusted verified seat identity, never the seat address in the payload;
// delivery receipts and attributed answers are stored separately and exposed only as the
// case-linked exchange. Nothing here changes a case, P03/P04 record, assignment, commitment,
// permission or business result.
export class StaffQuestions {
  private readonly allowedSeats: ReadonlySet<string>;
  private readonly seatOrgScopes: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly seatIdentities: ReadonlyMap<string, string>;
  private readonly guardianContact: string;

  constructor(private readonly options: {
    pool: Pool;
    aresLabId: string;
    seats: SeatDestinationMap;
    seatOrgScopes: StaffSeatOrgScopes;
    seatIdentities: readonly StaffSeatIdentity[];
    guardianContact: string;
    deliver: StaffMessageDeliverer;
    now?: () => string;
  }) {
    if (typeof options.aresLabId !== 'string' || options.aresLabId.length === 0)
      throw new Error('invalid_staff_question_config');
    if (typeof options.guardianContact !== 'string' ||
      !SEAT_ADDRESS_PATTERN.test(options.guardianContact))
      throw new Error('invalid_staff_question_config');
    if (typeof options.deliver !== 'function')
      throw new Error('invalid_staff_question_config');
    const seats = validateSeatDirectory(options.seats);
    const destinations = Object.values(seats);
    if (destinations.some((seat) => seat.toLowerCase() === options.guardianContact.toLowerCase()))
      throw new Error('invalid_staff_question_config');
    const allowedSeats = new Set(destinations);
    this.allowedSeats = allowedSeats;
    this.seatOrgScopes = validateSeatOrgScopes(options.seatOrgScopes, allowedSeats);
    this.seatIdentities = validateSeatIdentities(
      options.seatIdentities, options.aresLabId, allowedSeats);
    this.guardianContact = options.guardianContact;
  }

  private seatAllowedForOrg(seat: string, orgId: string): boolean {
    return this.seatOrgScopes.get(seat)?.has(orgId) === true;
  }

  private get pool(): Pool { return this.options.pool; }

  private now(): string {
    return this.options.now ? this.options.now() : new Date().toISOString();
  }

  private boundAresLab(actor: Member, missing: 'case_not_found' | 'question_not_found'): string {
    if (!this.options.aresLabId || actor.labId !== this.options.aresLabId)
      throw new Rejection(404, missing);
    return this.options.aresLabId;
  }

  private async tx<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); }
      catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], 'P06 staff question transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  private async role(db: PoolClient, actor: Member, write = false) {
    const { rows: [membership] } = await db.query<{ role: 'viewer' | 'operator' | 'owner' }>(
      'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL FOR SHARE',
      [actor.labId, actor.principalId],
    );
    if (!membership || (write && membership.role === 'viewer'))
      throw new Rejection(403, 'membership_required');
    return membership.role;
  }

  private async questionRow(
    db: PoolClient, labId: string, questionId: string,
  ): Promise<QuestionRow | null> {
    const { rows: [row] } = await db.query<QuestionRow>(`
      SELECT question_id, request_id, case_id::text AS case_id, seat, question,
             business_refs, request, recorded_by, recorded_at
      FROM p06_staff_questions
      WHERE lab_id=$1 AND question_id=$2`, [labId, questionId]);
    return row ?? null;
  }

  private async caseSubject(db: PoolClient, labId: string, caseId: string): Promise<CaseSubject> {
    const current = await db.query(
      'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [labId, caseId]);
    if (!current.rowCount) throw new Rejection(404, 'case_not_found');
    const { rows: [row] } = await db.query<CaseSubject>(`
      SELECT c.org_id, c.source, c.native_invoice_id
      FROM cases c
      JOIN observations o
        ON o.lab_id=c.lab_id AND o.ref=c.evidence_ref
       AND o.org_id=c.org_id AND o.source=c.source AND o.native_invoice_id=c.native_invoice_id
      WHERE c.lab_id=$1 AND c.case_id::text=$2`, [labId, caseId]);
    if (!row) throw new Error('Case staff question evidence is missing');
    return row;
  }

  private async viewFor(
    db: PoolClient, labId: string, row: QuestionRow,
  ): Promise<StaffQuestionView> {
    if (!Value.Check(StaffAskRequestSchema, row.request))
      throw new Error('Stored staff question request is invalid');
    const input = row.request;
    const { rows: [deliveryRow] } = await db.query<DeliveryRow>(`
      SELECT destination, sender, status, recorded_at
      FROM p06_staff_question_deliveries
      WHERE lab_id=$1 AND question_id=$2`, [labId, row.question_id]);
    let delivery: StaffQuestionDelivery | null = null;
    if (deliveryRow) {
      const receipt = {
        status: deliveryRow.status,
        destination: deliveryRow.destination,
        sender: deliveryRow.sender,
        recorded_at: deliveryRow.recorded_at.toISOString(),
      };
      if (!DELIVERY_STATUSES.has(receipt.status as StaffDeliveryStatus) ||
        !Value.Check(StaffQuestionDeliverySchema, receipt))
        throw new Error('Stored staff question delivery receipt is invalid');
      delivery = receipt as StaffQuestionDelivery;
    }
    const { rows: [answerRow] } = await db.query<AnswerRow>(`
      SELECT question_id, request_id, seat, body, input, recorded_by, recorded_at
      FROM p06_staff_question_answers
      WHERE lab_id=$1 AND question_id=$2`, [labId, row.question_id]);
    let answer: StaffQuestionAnswer | null = null;
    if (answerRow) {
      if (!Value.Check(StaffAnswerInputSchema, answerRow.input))
        throw new Error('Stored staff question answer is invalid');
      const answerInput = answerRow.input;
      if (answerInput.question_id !== row.question_id || answerInput.seat !== answerRow.seat ||
        answerInput.body !== answerRow.body || answerRow.request_id !== answerInput.request_id)
        throw new Error('Stored staff question answer does not match its row');
      answer = {
        seat: answerRow.seat,
        body: answerRow.body,
        recorded_by: answerRow.recorded_by,
        recorded_at: answerRow.recorded_at.toISOString(),
      };
    }
    const view: StaffQuestionView = {
      question_id: row.question_id,
      case_id: row.case_id,
      seat: input.seat,
      question: input.question,
      business_record_refs: input.business_record_refs,
      status: answer ? 'answered' : 'open',
      delivery,
      answer,
      recorded_by: row.recorded_by,
      recorded_at: row.recorded_at.toISOString(),
    };
    if (!Value.Check(StaffQuestionViewSchema, view))
      throw new Error('Stored staff question view is invalid');
    return view;
  }

  private async recordDelivery(
    labId: string, questionId: string, destination: string, status: StaffDeliveryStatus,
  ): Promise<string> {
    const rawTime = this.now();
    if (!isUtc(rawTime)) throw new Error('Invalid staff question delivery recorded_at');
    const recordedAt = new Date(rawTime).toISOString();
    await this.tx(async (db) => {
      await db.query(`
        INSERT INTO p06_staff_question_deliveries(
          lab_id,question_id,destination,sender,status,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        labId, questionId, destination, this.guardianContact, status, recordedAt,
      ]);
    });
    return recordedAt;
  }

  // In-process staff.ask intake. Validates membership, bound ARES lab, case, allowed seat and
  // business-record scope before persisting or calling the deliverer. Out-of-scope seat or
  // record is rejected with zero delivery and no stored question. The question row is committed
  // before the message send so a lost reply cannot lose it; replaying the same request_id and
  // body returns the stored exchange without sending again.
  async ask(actor: Member, input: unknown): Promise<StaffQuestionView> {
    if (!Value.Check(StaffAskRequestSchema, input))
      throw new Rejection(422, 'invalid_staff_ask');
    const rawTime = this.now();
    if (!isUtc(rawTime)) throw new Error('Invalid staff question recorded_at');
    const recordedAt = new Date(rawTime).toISOString();
    const requestJson = JSON.stringify(input);
    const created = await this.tx(async (db) => {
      const labId = this.boundAresLab(actor, 'case_not_found');
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [labId]);
      const { rows: [prior] } = await db.query<QuestionRow & { matches: boolean }>(`
        SELECT question_id, request_id, case_id::text AS case_id, seat, question,
               business_refs, request, recorded_by, recorded_at,
               request=$4::jsonb AS matches
        FROM p06_staff_questions
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [labId, actor.principalId, input.request_id, requestJson]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        return { replay: true as const, labId, questionId: prior.question_id,
          view: await this.viewFor(db, labId, prior) };
      }
      const subject = await this.caseSubject(db, labId, input.case_id);
      if (!this.allowedSeats.has(input.seat) ||
        !this.seatAllowedForOrg(input.seat, subject.org_id))
        throw new Rejection(403, 'seat_not_allowed');
      const { rows: refRows } = await db.query<{
        ref: string; org_id: string; source: string; native_invoice_id: string;
      }>(`
        SELECT ref::text AS ref, org_id, source, native_invoice_id
        FROM observations
        WHERE lab_id=$1 AND ref::text = ANY($2::text[])`,
      [labId, input.business_record_refs]);
      if (refRows.length !== input.business_record_refs.length)
        throw new Rejection(422, 'business_record_out_of_scope');
      for (const refRow of refRows) {
        if (refRow.org_id !== subject.org_id || refRow.source !== subject.source ||
          refRow.native_invoice_id !== subject.native_invoice_id)
          throw new Rejection(422, 'business_record_out_of_scope');
      }
      const questionId = `question-${randomUUID()}`;
      await db.query(`
        INSERT INTO p06_staff_questions(
          lab_id,question_id,request_id,case_id,seat,question,business_refs,request,recorded_by,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
        labId, questionId, input.request_id, input.case_id, input.seat, input.question,
        JSON.stringify(input.business_record_refs), requestJson, actor.principalId, recordedAt,
      ]);
      return {
        replay: false as const, labId, questionId,
        view: {
          question_id: questionId, case_id: input.case_id, seat: input.seat,
          question: input.question, business_record_refs: input.business_record_refs,
          status: 'open' as const, delivery: null, answer: null,
          recorded_by: actor.principalId, recorded_at: recordedAt,
        } satisfies StaffQuestionView,
      };
    });
    if (created.replay) return created.view;

    const message = staffQuestionMessage(created.questionId, input);
    let status: StaffDeliveryStatus;
    try {
      const delivered = await this.options.deliver({
        destination: input.seat, sender: this.guardianContact, text: message,
      });
      const deliveredStatus = isRecord(delivered) ? delivered.status : undefined;
      if (typeof deliveredStatus !== 'string' ||
        !MESSAGE_DELIVERY_STATUSES.has(deliveredStatus as StaffDeliveryStatus))
        throw new StaffQuestionDeliveryError('message_response_invalid', 'deliverer returned an invalid status');
      status = deliveredStatus as StaffDeliveryStatus;
    } catch {
      await this.recordDelivery(created.labId, created.questionId, input.seat, 'unconfirmed');
      throw new Rejection(503, 'delivery_unconfirmed');
    }
    await this.recordDelivery(created.labId, created.questionId, input.seat, status);
    return this.tx(async (db) => {
      const row = await this.questionRow(db, created.labId, created.questionId);
      if (!row) throw new Error('Persisted staff question is missing');
      return this.viewFor(db, created.labId, row);
    });
  }

  // In-process attributed answer intake. The caller's verified staff seat comes from trusted
  // composition wiring for the bound lab and caller principal, never from the payload seat
  // label; a caller without a verified seat is refused, and a payload seat that differs from
  // the verified seat is refused as impersonation. Only the asked seat can be attributed, only
  // a question whose delivery landed (delivered, rendered_unconfirmed or bridged) can be
  // answered, and one question holds at most one answer. It never changes the question,
  // delivery receipt, case, assignment, commitment, permission or business record. Replaying
  // the same request_id and body returns the stored exchange; changed input is 409
  // request_conflict.
  async recordAnswer(actor: Member, input: unknown): Promise<StaffQuestionView> {
    if (!Value.Check(StaffAnswerInputSchema, input))
      throw new Rejection(422, 'invalid_staff_answer');
    const rawTime = this.now();
    if (!isUtc(rawTime)) throw new Error('Invalid staff answer recorded_at');
    const recordedAt = new Date(rawTime).toISOString();
    const inputJson = JSON.stringify(input);
    return this.tx(async (db) => {
      const labId = this.boundAresLab(actor, 'question_not_found');
      await this.role(db, actor, true);
      await db.query('SELECT id FROM labs WHERE id=$1 FOR NO KEY UPDATE', [labId]);
      const verifiedSeat = this.seatIdentities.get(actor.principalId);
      if (!verifiedSeat) throw new Rejection(403, 'seat_identity_required');
      if (input.seat !== verifiedSeat)
        throw new Rejection(403, 'seat_identity_mismatch');
      const { rows: [prior] } = await db.query<AnswerRow & { matches: boolean }>(`
        SELECT question_id, request_id, seat, body, input, recorded_by, recorded_at,
               input=$4::jsonb AS matches
        FROM p06_staff_question_answers
        WHERE lab_id=$1 AND recorded_by=$2 AND request_id=$3`,
      [labId, actor.principalId, input.request_id, inputJson]);
      if (prior) {
        if (!prior.matches) throw new Rejection(409, 'request_conflict');
        const question = await this.questionRow(db, labId, prior.question_id);
        if (!question) throw new Error('Stored staff question answer has no question');
        return this.viewFor(db, labId, question);
      }
      const question = await this.questionRow(db, labId, input.question_id);
      if (!question) throw new Rejection(404, 'question_not_found');
      if (verifiedSeat !== question.seat)
        throw new Rejection(422, 'answer_seat_mismatch');
      const existing = await db.query(
        'SELECT 1 FROM p06_staff_question_answers WHERE lab_id=$1 AND question_id=$2',
        [labId, input.question_id]);
      if (existing.rowCount)
        throw new Rejection(409, 'question_already_answered');
      const { rows: [delivery] } = await db.query<{ status: string }>(
        'SELECT status FROM p06_staff_question_deliveries WHERE lab_id=$1 AND question_id=$2',
        [labId, input.question_id]);
      if (!delivery || !ANSWERABLE_DELIVERY_STATUSES.has(delivery.status as StaffDeliveryStatus))
        throw new Rejection(409, 'question_not_delivered');
      await db.query(`
        INSERT INTO p06_staff_question_answers(
          lab_id,question_id,request_id,seat,body,input,recorded_by,recorded_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [
        labId, input.question_id, input.request_id, verifiedSeat, input.body, inputJson,
        actor.principalId, recordedAt,
      ]);
      return this.viewFor(db, labId, question);
    });
  }

  // Read-only case-linked exchange view for lab members (viewer allowed). Only questions
  // recorded against this case in the bound lab are returned, each with its own delivery
  // receipt and attributed answer; no other questions, staff message store or seat map is exposed.
  async questionsForCase(actor: Member, caseId: string): Promise<StaffQuestionsRead> {
    return this.tx(async (db) => {
      const labId = this.boundAresLab(actor, 'case_not_found');
      await this.role(db, actor, false);
      const current = await db.query(
        'SELECT 1 FROM cases WHERE lab_id=$1 AND case_id::text=$2', [labId, caseId]);
      if (!current.rowCount) throw new Rejection(404, 'case_not_found');
      const { rows } = await db.query<QuestionRow>(`
        SELECT question_id, request_id, case_id::text AS case_id, seat, question,
               business_refs, request, recorded_by, recorded_at
        FROM p06_staff_questions
        WHERE lab_id=$1 AND case_id::text=$2
        ORDER BY recorded_at, question_id`, [labId, caseId]);
      const questions: StaffQuestionView[] = [];
      for (const row of rows) questions.push(await this.viewFor(db, labId, row));
      return { v: '1.0', case_id: caseId, questions };
    });
  }
}
