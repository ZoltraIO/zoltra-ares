// Hosted approval evidence register.
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Pool } from 'pg';
import { ApprovalEvidence } from '../../packages/contracts/p08.js';
import type { ApprovalSource } from '../../packages/p08/approval.js';

export const ApprovalDecisionInput = Type.Object({
  kind: Type.Literal('attest_source_readback'),
  reason: Type.String({ minLength: 1, maxLength: 400, pattern: '\\S' }),
  source_ref: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
}, { additionalProperties: false });

export const ApprovalDecision = Type.Object({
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
