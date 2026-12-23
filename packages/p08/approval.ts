import type { ApprovalEvidence } from '../contracts/p08.js';

export type ApprovalQuery = {
  org_id: string;
  invoice_name: string;
};

// Independent approval/payee source read for the local synthetic slice.
// A source failure, missing record or stale revision must stay visible to the caller.
export type ApprovalSource = {
  read(query: ApprovalQuery): ApprovalEvidence | null | Promise<ApprovalEvidence | null>;
};
