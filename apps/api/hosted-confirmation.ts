// Hosted confirmation predicates for connector-delivered holds and rechecks.
import type { InvoiceObservation } from '../../packages/contracts/p03.js';
import type { RecheckReceipt } from '../../packages/contracts/connector-work.js';
import { configStaff, parseConfig } from '../../packages/p03/config.js';
import { heldInvoice, payableKeep, sameInvoiceContent } from '../../packages/p03/hold.js';

export type HostedP03Config = ReturnType<typeof parseConfig>;

// Derive confirmation for a connector-delivered hold from the validated
// action readback result: the target outcome, attribution, unchanged
// outstanding amount, hold predicate and payable peer readback. Raw on_hold
// booleans or a receipt alone never establish confirmation.
function actionReadbackConfirmed(
  p03Config: HostedP03Config | undefined, actionStatus: string, view: Record<string, unknown>,
): boolean {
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

export function independentRecheckConfirmed(
  p03Config: HostedP03Config | undefined,
  actionStatus: string, view: Record<string, unknown>,
  work: { work_id?: string; attempt_id?: string; status?: string } | null,
  receipt: RecheckReceipt | null,
): boolean {
  if (!p03Config || !receipt || !work) return false;
  const workflow = p03Config.workflow;
  const siteId = p03Config.erp_site.site_id;
  const billingId = configStaff(p03Config, 'billing').erp_account?.erp_user_id;
  if (!actionReadbackConfirmed(p03Config, actionStatus, view)) return false;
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
