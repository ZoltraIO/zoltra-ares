import type { InvoiceObservation, WorkflowConfig } from '../contracts/p03.js';

// Shared Finance hold predicates and readback comparison from the P03 hold path.
// Reused by P08's bounded action service so both slices accept the same invoice state.
export function sameInvoiceContent(a: InvoiceObservation, b: InvoiceObservation): boolean {
  return a.site_id === b.site_id && a.name === b.name && a.modified_local === b.modified_local &&
    a.time_zone === b.time_zone && a.modified_at === b.modified_at &&
    a.modified_by === b.modified_by && a.owner === b.owner && a.docstatus === b.docstatus &&
    a.status === b.status && a.workflow_state === b.workflow_state && a.on_hold === b.on_hold &&
    a.release_date === b.release_date && a.hold_comment === b.hold_comment &&
    a.supplier === b.supplier && a.bill_no === b.bill_no && a.grand_total === b.grand_total &&
    a.outstanding_amount === b.outstanding_amount && a.is_return === b.is_return &&
    a.is_paid === b.is_paid;
}

export function eligibleHold(siteId: string, workflow: WorkflowConfig, obs: InvoiceObservation): boolean {
  return obs.site_id === siteId && obs.docstatus === 1 &&
    !obs.is_return && !obs.is_paid && !obs.on_hold && obs.outstanding_amount > 0 &&
    obs.workflow_state === workflow.eligible_state &&
    workflow.payable_statuses.includes(obs.status);
}

export function payableKeep(siteId: string, workflow: WorkflowConfig, obs: InvoiceObservation): boolean {
  return obs.site_id === siteId && obs.docstatus === 1 &&
    !obs.is_return && !obs.is_paid && !obs.on_hold && obs.outstanding_amount > 0 &&
    workflow.payable_statuses.includes(obs.status);
}

export function heldInvoice(siteId: string, workflow: WorkflowConfig, obs: InvoiceObservation): boolean {
  return obs.site_id === siteId && !obs.is_return &&
    obs.docstatus === workflow.expected_post_docstatus &&
    obs.workflow_state === workflow.held_state && obs.on_hold;
}

export function releasedInvoice(siteId: string, workflow: WorkflowConfig, obs: InvoiceObservation): boolean {
  return obs.site_id === siteId && !obs.is_return &&
    obs.docstatus === workflow.expected_post_docstatus &&
    obs.workflow_state === workflow.eligible_state &&
    obs.on_hold === false && !obs.is_paid && obs.outstanding_amount > 0 &&
    workflow.payable_statuses.includes(obs.status);
}

// Reversible release: same supplier, bill, total and outstanding, with native attribution to
// the acting Finance ERP user and a changed document modification revision.
export function releaseMatches(
  siteId: string, workflow: WorkflowConfig,
  held: InvoiceObservation, released: InvoiceObservation, erpUserId: string,
): boolean {
  return releasedInvoice(siteId, workflow, released) && released.name === held.name &&
    released.supplier === held.supplier && released.bill_no === held.bill_no &&
    released.grand_total === held.grand_total &&
    released.outstanding_amount === held.outstanding_amount &&
    released.is_return === held.is_return && released.is_paid === held.is_paid &&
    released.modified_by === erpUserId &&
    released.modified_local !== held.modified_local &&
    released.modified_at !== held.modified_at;
}
