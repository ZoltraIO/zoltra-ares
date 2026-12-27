// Approval-gated public export for one real delegated action.
// The exact redacted candidate artifact is the approved content. Publication is
// refused unless a recorded publication approval names that artifact's SHA-256,
// the artifact rebuilds identically from its own facts, and every fact, limit
// and boundary stays unchanged. Offline only: no live read, write or model call.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  checkDelegatedExportCandidate, serializeDelegatedExportCandidateJson,
  type DelegatedExportCandidateBundle,
} from './bundle.js';

export const APPROVED_DELEGATED_EXPORT_VERSION = '1.0';
export const APPROVED_DELEGATED_EXPORT_KIND = 'approved_frozen_delegated_export';
export const DELEGATED_EXPORT_APPROVAL_KIND = 'delegated_export_publication_approval';
export const APPROVED_DELEGATED_GATE_STATUS = 'APPROVED_FOR_PUBLICATION';

export type DelegatedExportPublicationApproval = {
  kind: typeof DELEGATED_EXPORT_APPROVAL_KIND;
  decision: 'approved';
  candidate_sha256: string;
  approved_at: string;
  approved_by: string;
};

export type ApprovedDelegatedFrozenExport = {
  v: typeof APPROVED_DELEGATED_EXPORT_VERSION;
  frozen: {
    kind: typeof APPROVED_DELEGATED_EXPORT_KIND;
    label: 'Approved frozen, redacted delegated case';
    approval_status: 'approved';
    publication_allowed: true;
    read_only: true;
    gate_status: typeof APPROVED_DELEGATED_GATE_STATUS;
    exported_at: string;
    exported_date: string;
    notice: string;
  };
  provenance: Omit<DelegatedExportCandidateBundle['provenance'], 'builder' | 'publication_approval'> & {
    source_candidate_sha256: string;
    builder: 'delegated-approved-export-v1';
    built_offline: true;
    live_read: false;
    publication_approval: 'approved';
  };
  approval: DelegatedExportPublicationApproval;
  case: DelegatedExportCandidateBundle['case'];
  evidence: DelegatedExportCandidateBundle['evidence'];
  attribution: DelegatedExportCandidateBundle['attribution'];
  authority: DelegatedExportCandidateBundle['authority'];
  fresh_evidence: DelegatedExportCandidateBundle['fresh_evidence'];
  action: DelegatedExportCandidateBundle['action'];
  not_attributed: DelegatedExportCandidateBundle['not_attributed'];
  absent_records: DelegatedExportCandidateBundle['absent_records'];
  limits: string[];
};

export type ApprovedDelegatedExportOptions = {
  liveTokens?: string[];
};

const APPROVAL_KEYS = ['kind', 'decision', 'candidate_sha256', 'approved_at', 'approved_by'] as const;
const APPROVED_FIRST_LIMIT =
  'Approved frozen delegated export. Approval is recorded for this exact redacted artifact; the public explorer example is replaced only by publishing this approved export.';

// Same personal/private token checks the unapproved candidate uses, plus the
// approved header and approval-record rules. Kept in this module so the carried
// over candidate builder stays byte-identical to the reviewed candidate.
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function reject(reason: string): never {
  throw new Error(`approved delegated export rejected: ${reason}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanlinessProblems(json: string, liveTokens: string[]): string[] {
  const problems: string[] = [];
  if (UUID_PATTERN.test(json)) problems.push('a UUID-shaped identifier remains');
  UUID_PATTERN.lastIndex = 0;
  if (/\bbpr-[A-Za-z0-9]/i.test(json)) problems.push('a billing charge reference remains');
  if (/\bgrants?\b/i.test(json) && /grant-[a-z0-9]/i.test(json)) problems.push('a grant identifier remains');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/.test(json)) problems.push('an email address remains');
  if (/\bhttps?:\/\//i.test(json)) problems.push('a URL remains');
  if (/\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|test|example|local)\b/i.test(json)) {
    problems.push('a hostname remains');
  }
  for (const token of liveTokens) {
    if (!token || token.length < 3) continue;
    const regex = token.length === 36
      ? new RegExp(escapeRegExp(token), 'i')
      : new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'i');
    if (regex.test(json)) problems.push('a live token remains');
  }
  for (const forbidden of ['analyst', 'admin', 'viewer', 'copperline', 'org-a', 'billing-clerk',
    'fixture-finance', 'fixture-billing-reader', 'fixture-support', 'fixture-maker', 'ticket-', 'approval-PI-']) {
    const regex = forbidden.endsWith('-')
      ? new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(forbidden)}`, 'i')
      : new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(forbidden)}(?![A-Za-z0-9_-])`, 'i');
    if (regex.test(json)) problems.push('a live token remains');
  }
  return problems;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// Approval and export times are UTC calendar timestamps: YYYY-MM-DDTHH:MM:SS[.sss]Z.
// Date.parse alone accepts zone-less, non-ISO and rolled-over dates, so check
// the shape and real calendar day before comparing.
const UTC_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function utcTimestampMs(value: unknown, label: string): number {
  if (typeof value !== 'string') reject(`${label} must be a valid UTC timestamp`);
  const match = UTC_TIMESTAMP_PATTERN.exec(value);
  if (!match) reject(`${label} must be a valid UTC timestamp`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59) {
    reject(`${label} must be a valid UTC timestamp`);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  return date.getTime();
}

function candidateArtifactText(candidate: unknown): { text: string; sha256: string } {
  if (typeof candidate === 'string') {
    return { text: candidate, sha256: sha256Hex(Buffer.from(candidate, 'utf8')) };
  }
  if (candidate instanceof Uint8Array) {
    return { text: Buffer.from(candidate).toString('utf8'), sha256: sha256Hex(candidate) };
  }
  return reject('candidate artifact bytes are required');
}

function validateApproval(
  value: unknown, candidateSha256: string, candidateExportedAtMs: number,
): DelegatedExportPublicationApproval {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    reject('a publication approval record is required');
  }
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => !(APPROVAL_KEYS as readonly string[]).includes(key));
  if (extra.length) reject(`approval has unsupported fields: ${extra.join(', ')}`);
  const missing = APPROVAL_KEYS.filter((key) => !(key in record));
  if (missing.length) reject(`approval is missing fields: ${missing.join(', ')}`);
  if (record.kind !== DELEGATED_EXPORT_APPROVAL_KIND) {
    reject(`approval kind must be ${DELEGATED_EXPORT_APPROVAL_KIND}`);
  }
  if (record.decision !== 'approved') reject('approval decision must be approved');
  if (typeof record.candidate_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.candidate_sha256)) {
    reject('approval candidate_sha256 must be 64 lowercase hex characters');
  }
  if (record.candidate_sha256 !== candidateSha256) {
    reject('approval candidate_sha256 does not match the exact redacted candidate artifact');
  }
  const approvedAt = record.approved_at;
  if (typeof approvedAt !== 'string') reject('approved_at must be a valid UTC timestamp');
  const approvedAtMs = utcTimestampMs(approvedAt, 'approved_at');
  if (approvedAtMs < candidateExportedAtMs) {
    reject('approval must not predate the candidate export');
  }
  if (typeof record.approved_by !== 'string' || record.approved_by.trim() === '') {
    reject('approval approved_by must be a non-empty label');
  }
  return {
    kind: DELEGATED_EXPORT_APPROVAL_KIND,
    decision: 'approved',
    candidate_sha256: record.candidate_sha256,
    approved_at: approvedAt,
    approved_by: record.approved_by,
  };
}

export function buildApprovedDelegatedFrozenExport(
  candidate: unknown, approvalValue: unknown, options: ApprovedDelegatedExportOptions = {},
): ApprovedDelegatedFrozenExport {
  const liveTokens = options.liveTokens ?? [];
  const { text, sha256 } = candidateArtifactText(candidate);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return reject('candidate artifact is not valid JSON');
  }
  let candidateBundle: DelegatedExportCandidateBundle;
  try {
    candidateBundle = checkDelegatedExportCandidate(parsed, liveTokens);
  } catch (error) {
    reject(`candidate artifact is not valid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (text !== serializeDelegatedExportCandidateJson(candidateBundle)) {
    reject('candidate artifact bytes are not the canonical serialized candidate');
  }
  if (candidateBundle.frozen.kind !== 'unapproved_frozen_export_candidate') {
    reject('candidate artifact must be the unapproved candidate kind');
  }
  if (candidateBundle.limits.length !== 8) {
    reject('candidate artifact must keep its eight limits');
  }
  const candidateExportedAtMs = utcTimestampMs(candidateBundle.frozen.exported_at, 'candidate export time');
  const approval = validateApproval(approvalValue, sha256, candidateExportedAtMs);
  const facts = {
    case: structuredClone(candidateBundle.case),
    evidence: structuredClone(candidateBundle.evidence),
    attribution: structuredClone(candidateBundle.attribution),
    authority: structuredClone(candidateBundle.authority),
    fresh_evidence: structuredClone(candidateBundle.fresh_evidence),
    action: structuredClone(candidateBundle.action),
    not_attributed: structuredClone(candidateBundle.not_attributed),
    absent_records: structuredClone(candidateBundle.absent_records),
  };
  const candidateProvenance = candidateBundle.provenance;
  const bundle: ApprovedDelegatedFrozenExport = {
    v: APPROVED_DELEGATED_EXPORT_VERSION,
    frozen: {
      kind: APPROVED_DELEGATED_EXPORT_KIND,
      label: 'Approved frozen, redacted delegated case',
      approval_status: 'approved',
      publication_allowed: true,
      read_only: true,
      gate_status: APPROVED_DELEGATED_GATE_STATUS,
      exported_at: candidateBundle.frozen.exported_at,
      exported_date: candidateBundle.frozen.exported_date,
      notice: 'Approved frozen export of one real delegated action, built offline from reviewed records. Read-only; approval is recorded for this exact redacted artifact.',
    },
    provenance: {
      evidence_label: candidateProvenance.evidence_label,
      evidence_sha256: candidateProvenance.evidence_sha256,
      evidence_generated_at: candidateProvenance.evidence_generated_at,
      public_base_commit: candidateProvenance.public_base_commit,
      receipt_sha256: structuredClone(candidateProvenance.receipt_sha256),
      source_candidate_sha256: sha256,
      builder: 'delegated-approved-export-v1',
      built_offline: true,
      live_read: false,
      publication_approval: 'approved',
      redaction: candidateProvenance.redaction,
    },
    approval,
    ...facts,
    limits: [APPROVED_FIRST_LIMIT, ...candidateBundle.limits.slice(1)],
  };
  assertApprovedDelegatedFrozenExportClean(bundle, liveTokens);
  const candidateFacts = {
    case: candidateBundle.case,
    evidence: candidateBundle.evidence,
    attribution: candidateBundle.attribution,
    authority: candidateBundle.authority,
    fresh_evidence: candidateBundle.fresh_evidence,
    action: candidateBundle.action,
    not_attributed: candidateBundle.not_attributed,
    absent_records: candidateBundle.absent_records,
  };
  if (!isDeepStrictEqual(facts, candidateFacts)) {
    reject('approved export facts must equal the candidate facts');
  }
  if (!isDeepStrictEqual(bundle.limits.slice(1), candidateBundle.limits.slice(1))) {
    reject('approved export must preserve the candidate limits beyond the publication note');
  }
  return bundle;
}

export function assertApprovedDelegatedFrozenExportClean(
  bundle: ApprovedDelegatedFrozenExport, liveTokens: string[] = [],
): void {
  const json = JSON.stringify(bundle);
  const problems = cleanlinessProblems(json, liveTokens);
  for (const [pattern, message] of [
    [/\bact-[A-Za-z0-9]/i, 'an action identifier remains'],
    [/\btt-[A-Za-z0-9]/i, 'a tool turn identifier remains'],
    [/\bwork-[A-Za-z0-9]/i, 'a work identifier remains'],
    [/\batt-[A-Za-z0-9]/i, 'an attempt identifier remains'],
    [/\bhnd-[A-Za-z0-9]/i, 'a handoff identifier remains'],
    [/\bapproval-[A-Za-z0-9]/i, 'an approval identifier remains'],
    [/\bafter independent confirmation\b/i, 'a Finance payee-confirmation claim remains'],
    [/\bFinance confirmed (?:the )?payee\b/i, 'a Finance payee-confirmation claim remains'],
    [/\b(?:did not|didn't|has not|hasn't|never) confirm(?:ed)? (?:the )?payee\b/i, 'a negative payee-confirmation claim remains'],
    [/\banalyst-[0-9a-f]{4,}/i, 'a hosted principal identifier remains'],
    [/\berp-user-[a-z0-9-]+/i, 'a hosted ERP actor identifier remains'],
    [/approved_frozen_case/i, 'a human fixture claim remains'],
    [/unapproved_frozen_export_candidate/i, 'an unapproved candidate claim remains'],
    [/"approval_status"\s*:\s*"(?!approved")[^"]+"/i, 'an approval status other than approved remains'],
    [/"publication_allowed"\s*:\s*false/i, 'a non-publication claim remains'],
    [/"gate_status"\s*:\s*"(?!APPROVED_FOR_PUBLICATION")[^"]+"/i, 'a gate status other than approved for publication remains'],
    [/"publication_approval"\s*:\s*"(?!approved")[^"]+"/i, 'a publication approval other than approved remains'],
  ] as Array<[RegExp, string]>) {
    if (pattern.test(json)) problems.push(message);
  }
  if (bundle?.frozen?.kind !== APPROVED_DELEGATED_EXPORT_KIND ||
      bundle?.frozen?.label !== 'Approved frozen, redacted delegated case' ||
      bundle?.frozen?.approval_status !== 'approved' ||
      bundle?.frozen?.publication_allowed !== true ||
      bundle?.frozen?.gate_status !== APPROVED_DELEGATED_GATE_STATUS ||
      bundle?.frozen?.read_only !== true) {
    problems.push('approved export header must record approval, publication allowed and read-only');
  }
  if (!bundle?.approval ||
      bundle.approval.kind !== DELEGATED_EXPORT_APPROVAL_KIND ||
      bundle.approval.decision !== 'approved' ||
      !/^[0-9a-f]{64}$/.test(bundle.approval.candidate_sha256 ?? '') ||
      bundle.approval.candidate_sha256 !== bundle.provenance?.source_candidate_sha256) {
    problems.push('approval record must bind the exact candidate artifact hash');
  }
  if (problems.length) {
    throw new Error(`approved delegated export is not clean: ${[...new Set(problems)].join('; ')}`);
  }
}

export function checkApprovedDelegatedFrozenExport(
  value: unknown, candidate: unknown, approvalValue: unknown,
  options: ApprovedDelegatedExportOptions = {},
): ApprovedDelegatedFrozenExport {
  const rebuilt = buildApprovedDelegatedFrozenExport(candidate, approvalValue, options);
  if (!isDeepStrictEqual(rebuilt, value)) {
    reject('the file differs from what the builder makes');
  }
  return rebuilt;
}

export function serializeApprovedDelegatedFrozenJson(bundle: ApprovedDelegatedFrozenExport): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function serializeApprovedDelegatedFrozenScript(bundle: ApprovedDelegatedFrozenExport): string {
  return `// Generated by npm run explorer:export. Do not edit by hand.\nwindow.ARES_EXPLORER_SNAPSHOT = ${JSON.stringify(bundle, null, 2)};\n`;
}
