import { Value } from '@sinclair/typebox/value';
import {
  ConnectorReceipt, type ConnectorWork, type EditedRecheckReceipt, type HoldReceipt,
  type InvoiceEditedRecheckWork, type InvoiceHoldWork, type InvoiceRecheckWork,
  type RecheckReceipt, type ReplyReceipt, type TicketReplyWork,
} from '../../packages/contracts/connector-work.js';
import { eligibleHold, heldInvoice, payableKeep, sameInvoiceContent } from '../../packages/p03/hold.js';
import type { NativeAdapter, StoredArticle } from './native.js';
import {
  readWorkIntent, readWorkReceipt, writeWorkIntent, writeWorkReceipt,
} from './work-state.js';

export type ConnectorWorkClient = {
  poll(signal?: AbortSignal): Promise<{ work: ConnectorWork | null }>;
  begin(workId: string, attemptId: string, signal?: AbortSignal): Promise<{ authorized: boolean; reason: string | null }>;
  receipt(workId: string, receipt: ConnectorReceipt, signal?: AbortSignal): Promise<{ completed: boolean; duplicate: boolean }>;
};

export type WorkerLog = (event: Record<string, unknown>) => void;

function nowReceipt() {
  return new Date().toISOString();
}

function replyArticle(stored: StoredArticle) {
  return {
    id: stored.id, internal: stored.internal, sender: stored.sender,
    author_id: stored.created_by_id, created_at: stored.created_at, body: stored.body,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function handleHold(
  native: NativeAdapter, stateDirectory: string, work: InvoiceHoldWork,
): Promise<HoldReceipt> {
  const erpConfig = native.erpConfig;
  const workflow = erpConfig.workflow;
  const prior = await readWorkIntent(stateDirectory, work.work_id);
  if (prior) {
    if (prior.kind !== 'invoice.hold' || prior.attempt_id !== work.attempt_id)
      throw new Error('work_intent_conflict');
    let financeUser: string | null = null;
    try { financeUser = await native.erp.loggedUser(erpConfig.finance_credential); } catch { financeUser = null; }
    const after = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.invoice_name);
    const peerAfter = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.peer_name);
    // A previous process wrote this intent before applying the workflow and
    // stopped before recording a receipt. Confirm from native readback; never
    // send the workflow transition a second time.
    const confirmed = financeUser !== null && financeUser === erpConfig.finance_user_id && after !== null &&
      heldInvoice(erpConfig.site_id, workflow, after) &&
      after.modified_by === erpConfig.finance_user_id &&
      !sameInvoiceContent(prior.before, after);
    return {
      v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
      outcome: confirmed ? 'applied' : 'unknown',
      detail: confirmed ? null : (financeUser === null ? 'actor_unavailable' : 'restart_needs_reconciliation'),
      erp_user_id: financeUser, before: prior.before, after,
      peer_before: prior.peer_before, peer_after: peerAfter,
      workflow_action: confirmed ? erpConfig.action : null, finished_at: nowReceipt(),
    };
  }
  const before = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.invoice_name);
  const peerBefore = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.peer_name);
  let financeUser: string | null = null;
  try { financeUser = await native.erp.loggedUser(erpConfig.finance_credential); } catch { financeUser = null; }
  let detail: string | null = null;
  if (financeUser === null) detail = 'actor_unavailable';
  else if (financeUser !== erpConfig.finance_user_id) detail = 'actor_mismatch';
  else if (!before) detail = 'read_failed';
  else if (before.modified_at !== work.expected_revision) detail = 'target_revision_stale';
  else if (!eligibleHold(erpConfig.site_id, workflow, before)) detail = 'invoice_ineligible';
  else if (!peerBefore) detail = 'peer_read_failed';
  else if (peerBefore.name === work.invoice_name || !payableKeep(erpConfig.site_id, workflow, peerBefore)) {
    detail = 'peer_unavailable';
  }
  if (detail) {
    return {
      v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
      outcome: 'refused', detail, erp_user_id: financeUser, before, after: null,
      peer_before: peerBefore, peer_after: null, workflow_action: null, finished_at: nowReceipt(),
    };
  }
  if (!before || !peerBefore) throw new Error('hold_precondition_unreachable');
  await writeWorkIntent(stateDirectory, {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
    target_ref: work.target_ref, invoice_name: work.invoice_name,
    peer_ref: work.peer_ref, peer_name: work.peer_name,
    expected_revision: work.expected_revision, approval_ref: work.approval_ref,
    started_at: nowReceipt(), before, peer_before: peerBefore,
  });
  let applyKind: 'ok' | 'denied' | 'rejected' | 'unknown' = 'unknown';
  try { applyKind = await native.erp.applyWorkflow(work.invoice_name); } catch { applyKind = 'unknown'; }
  const after = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.invoice_name);
  const peerAfter = await native.erp.readOptionalInvoice(erpConfig.finance_credential, work.peer_name);
  let outcome: 'applied' | 'refused' | 'unknown';
  let receiptDetail: string | null;
  let workflowAction: string | null;
  if (applyKind === 'ok') {
    outcome = 'applied'; receiptDetail = null; workflowAction = erpConfig.action;
  } else if (applyKind === 'denied') {
    outcome = 'refused'; receiptDetail = 'native_denied'; workflowAction = null;
  } else if (applyKind === 'rejected') {
    outcome = 'refused'; receiptDetail = 'native_rejected'; workflowAction = null;
  } else {
    outcome = 'unknown'; receiptDetail = 'apply_result_unknown'; workflowAction = null;
  }
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.hold',
    outcome, detail: receiptDetail, erp_user_id: financeUser,
    before, after, peer_before: peerBefore, peer_after: peerAfter,
    workflow_action: workflowAction, finished_at: nowReceipt(),
  };
}

async function handleRecheck(
  native: NativeAdapter, stateDirectory: string, work: InvoiceRecheckWork,
): Promise<RecheckReceipt> {
  const erpConfig = native.erpConfig;
  const prior = await readWorkIntent(stateDirectory, work.work_id);
  if (prior) {
    if (prior.kind !== 'invoice.recheck' || prior.attempt_id !== work.attempt_id)
      throw new Error('work_intent_conflict');
  } else {
    await writeWorkIntent(stateDirectory, {
      v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
      invoice_name: work.invoice_name, peer_name: work.peer_name, started_at: nowReceipt(),
    });
  }
  let reader: string | null = null;
  try { reader = await native.erp.loggedUser(erpConfig.billing_credential); } catch { reader = null; }
  const invoice = reader === null
    ? null : await native.erp.readOptionalInvoice(erpConfig.billing_credential, work.invoice_name);
  const peer = reader === null
    ? null : await native.erp.readOptionalInvoice(erpConfig.billing_credential, work.peer_name);
  let outcome: 'checked' | 'unavailable' = 'unavailable';
  let detail: string | null = null;
  if (reader === null) detail = 'reader_unavailable';
  else if (reader !== erpConfig.billing_user_id) detail = 'reader_mismatch';
  else if (!invoice || !peer) detail = 'read_failed';
  else { outcome = 'checked'; detail = null; }
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.recheck',
    outcome, detail, reader_user_id: reader, invoice, peer, finished_at: nowReceipt(),
  };
}

// Targeted read-only recheck for an unresolved edited-hold conflict. It reads
// only the exact conflict invoice with the billing credential and never reads a
// peer or sends a native write.
async function handleEditedRecheck(
  native: NativeAdapter, stateDirectory: string, work: InvoiceEditedRecheckWork,
): Promise<EditedRecheckReceipt> {
  const erpConfig = native.erpConfig;
  const prior = await readWorkIntent(stateDirectory, work.work_id);
  if (prior) {
    if (prior.kind !== 'invoice.edited_recheck' || prior.attempt_id !== work.attempt_id ||
        prior.invoice_name !== work.invoice_name) {
      throw new Error('work_intent_conflict');
    }
  } else {
    await writeWorkIntent(stateDirectory, {
      v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id,
      kind: 'invoice.edited_recheck', invoice_name: work.invoice_name, started_at: nowReceipt(),
    });
  }
  let reader: string | null = null;
  try { reader = await native.erp.loggedUser(erpConfig.billing_credential); } catch { reader = null; }
  const invoice = reader === null
    ? null : await native.erp.readOptionalInvoice(erpConfig.billing_credential, work.invoice_name);
  let outcome: 'checked' | 'unavailable' = 'unavailable';
  let detail: string | null = null;
  if (reader === null) detail = 'reader_unavailable';
  else if (reader !== erpConfig.billing_user_id) detail = 'reader_mismatch';
  else if (!invoice) detail = 'read_failed';
  else { outcome = 'checked'; detail = null; }
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'invoice.edited_recheck',
    outcome, detail, reader_user_id: reader, invoice, finished_at: nowReceipt(),
  };
}

async function handleReply(
  native: NativeAdapter, stateDirectory: string, work: TicketReplyWork,
): Promise<ReplyReceipt> {
  const zammadConfig = native.zammadConfig;
  const me = await native.zammad.me();
  const supportOk = me.ok && me.id === zammadConfig.support_user_id && me.login === zammadConfig.support_login;
  const actedBy = me.ok && me.id !== null && me.login !== null
    ? { zammad_user_id: me.id, login: me.login } : null;
  const refused = (detail: string): ReplyReceipt => ({
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
    outcome: 'refused', detail, acted_by: actedBy, ticket_id: work.ticket_id,
    reply_article: null, finished_at: nowReceipt(),
  });
  if (!supportOk) return refused('actor_mismatch');
  const ticket = await native.zammad.ticket(work.ticket_id);
  if (!ticket.ok || ticket.id !== work.ticket_id || ticket.organization_id !== zammadConfig.organization_id) {
    return refused('ticket_unavailable');
  }
  const authorId = me.id!;
  const replied = (stored: StoredArticle): ReplyReceipt => ({
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
    outcome: 'replied', detail: null, acted_by: actedBy, ticket_id: work.ticket_id,
    reply_article: replyArticle(stored), finished_at: nowReceipt(),
  });
  const prior = await readWorkIntent(stateDirectory, work.work_id);
  if (prior) {
    if (prior.kind !== 'ticket.reply' || prior.attempt_id !== work.attempt_id ||
        prior.ticket_id !== work.ticket_id || prior.body !== work.body) {
      throw new Error('work_intent_conflict');
    }
    // Reconcile an interrupted reply from the ticket articles. Only an article
    // that did not already exist when this intent started can be the result of
    // this attempt. Older intents without that baseline stay ambiguous.
    if (prior.preexisting_article_ids) {
      const matches = await native.zammad.listReplyArticles(work.ticket_id, work.body, authorId);
      const fresh = matches.filter((article) => !prior.preexisting_article_ids!.includes(article.id));
      if (fresh.length === 1) return replied(fresh[0]!);
      return {
        v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
        outcome: 'unknown',
        detail: fresh.length > 1 ? 'reply_reconciliation_ambiguous' : 'restart_needs_reconciliation',
        acted_by: actedBy, ticket_id: work.ticket_id, reply_article: null, finished_at: nowReceipt(),
      };
    }
    return {
      v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
      outcome: 'unknown', detail: 'restart_needs_reconciliation', acted_by: actedBy,
      ticket_id: work.ticket_id, reply_article: null, finished_at: nowReceipt(),
    };
  }
  const matchesBefore = await native.zammad.listReplyArticles(work.ticket_id, work.body, authorId);
  const preexistingIds = [...new Set(matchesBefore.map((article) => article.id))].sort((a, b) => a - b);
  await writeWorkIntent(stateDirectory, {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
    ticket_id: work.ticket_id, body: work.body, started_at: nowReceipt(),
    preexisting_article_ids: preexistingIds,
  });
  const created = await native.zammad.createReplyArticle(work.ticket_id, work.body, authorId, preexistingIds);
  const fresh = created.article && !preexistingIds.includes(created.article.id) ? created.article : null;
  if (fresh) return replied(fresh);
  const maybeCreated = created.article !== null ||
    (created.status >= 200 && created.status < 300) || created.status >= 500;
  const outcome: 'refused' | 'unknown' = maybeCreated ? 'unknown' : 'refused';
  return {
    v: '1.0', work_id: work.work_id, attempt_id: work.attempt_id, kind: 'ticket.reply',
    outcome, detail: outcome === 'unknown' ? 'reply_result_unknown' : 'reply_rejected',
    acted_by: actedBy, ticket_id: work.ticket_id, reply_article: null, finished_at: nowReceipt(),
  };
}

export type ProcessResult = {
  executed: boolean;
  resumed: boolean;
  outcome?: string;
  reason?: string | null;
};

// Process one claimed work item: recheck authority at begin, reuse a stored
// receipt or reconcile from durable intent on restart, otherwise perform the
// one native action, persist its receipt, then submit the original outcome.
export async function processWork(
  client: ConnectorWorkClient, native: NativeAdapter, stateDirectory: string,
  work: ConnectorWork, log: WorkerLog,
): Promise<ProcessResult> {
  const begun = await client.begin(work.work_id, work.attempt_id);
  if (!begun.authorized) {
    log({ event: 'begin_refused', work_id: work.work_id, kind: work.kind, reason: begun.reason });
    return { executed: false, resumed: false, reason: begun.reason };
  }
  const stored = await readWorkReceipt(stateDirectory, work.work_id);
  if (stored) {
    if (stored.kind !== work.kind || stored.attempt_id !== work.attempt_id)
      throw new Error('work_receipt_conflict');
    const ack = await client.receipt(work.work_id, stored);
    log({
      event: 'receipt_resumed', work_id: work.work_id, kind: work.kind,
      outcome: stored.outcome, detail: stored.detail,
      completed: ack.completed, duplicate: ack.duplicate,
    });
    return { executed: false, resumed: true, outcome: stored.outcome };
  }
  let receipt: ConnectorReceipt;
  if (work.kind === 'invoice.hold') receipt = await handleHold(native, stateDirectory, work);
  else if (work.kind === 'invoice.recheck') receipt = await handleRecheck(native, stateDirectory, work);
  else if (work.kind === 'invoice.edited_recheck') receipt = await handleEditedRecheck(native, stateDirectory, work);
  else receipt = await handleReply(native, stateDirectory, work);
  if (!Value.Check(ConnectorReceipt, receipt)) throw new Error('invalid_work_receipt');
  await writeWorkReceipt(stateDirectory, receipt);
  const ack = await client.receipt(work.work_id, receipt);
  log({
    event: 'receipt_submitted', work_id: work.work_id, kind: work.kind,
    outcome: receipt.outcome, detail: receipt.detail,
    completed: ack.completed, duplicate: ack.duplicate,
  });
  return { executed: true, resumed: false, outcome: receipt.outcome };
}

export type RunConnectorWorkerOptions = {
  client: ConnectorWorkClient;
  native: NativeAdapter;
  stateDirectory: string;
  log?: WorkerLog;
  maxMs?: number;
  idleMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
};

export async function runConnectorWorker(options: RunConnectorWorkerOptions) {
  const log = options.log ?? ((event: Record<string, unknown>) => {
    process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  });
  const maxMs = options.maxMs ?? 0;
  const idleMs = options.idleMs ?? 0;
  const pollMs = options.pollIntervalMs ?? 1500;
  const start = Date.now();
  let lastWork = Date.now();
  let handled = 0;
  while (!options.signal?.aborted && (maxMs === 0 || Date.now() - start < maxMs)) {
    let response;
    try {
      response = await options.client.poll(options.signal);
    } catch (error) {
      if (options.signal?.aborted) break;
      log({ mode: 'work', poll_error: String((error as Error).message).slice(0, 160) });
      await sleep(2000);
      continue;
    }
    if (!response.work) {
      if (idleMs > 0 && handled > 0 && Date.now() - lastWork >= idleMs) break;
      if (idleMs > 0 && handled === 0 && maxMs > 0 && Date.now() - start >= maxMs) break;
      await sleep(pollMs);
      continue;
    }
    lastWork = Date.now();
    const work = response.work;
    try {
      const result = await processWork(options.client, options.native, options.stateDirectory, work, log);
      if (result.executed || result.resumed) handled += 1;
    } catch (error) {
      log({ work_id: work.work_id, kind: work.kind, error: String((error as Error).message).slice(0, 200) });
    }
    await sleep(500);
  }
  log({ mode: 'work', done: true, handled });
  return { handled };
}
