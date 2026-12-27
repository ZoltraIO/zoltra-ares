// Read-only hosted inquiry child adapter.
import type { Pool } from 'pg';
import type { InquiryTask } from '../../packages/contracts/p06.js';
import type { InquiryChildAdapter } from '../../packages/p06/inquiries.js';
import type { DefenderTurns } from '../../packages/p06/turns.js';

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
export function hostedInquiryChild(pool: Pool, labId: string, defenderTurns?: DefenderTurns): InquiryChildAdapter {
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
