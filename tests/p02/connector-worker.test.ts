import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NativeAdapter, StoredArticle } from '../../apps/connector/native.js';
import { processWork, type ConnectorWorkClient } from '../../apps/connector/worker.js';
import { readWorkIntent, readWorkReceipt, writeWorkIntent } from '../../apps/connector/work-state.js';
import type {
  ConnectorReceipt, ConnectorWork, InvoiceEditedRecheckWork, InvoiceHoldWork,
  InvoiceRecheckWork, TicketReplyWork,
} from '../../packages/contracts/connector-work.js';
import type { InvoiceObservation } from '../../packages/contracts/p03.js';

const REVISION = '2026-12-22T10:00:00.000000Z';
const HELD_REVISION = '2026-12-22T10:05:00.000000Z';
const INVOICE = 'PI-WORKER-0001';
const PEER = 'PI-WORKER-PEER-0001';
const FINANCE_ID = 'p03.finance@org-a.ares.test';
const BILLING_ID = 'p03.billing@org-a.ares.test';
const SUPPORT_ID = 7;
const SUPPORT_LOGIN = 'support.agent@ares.test';
const TICKET_ID = 777;
const REPLY_BODY = 'Temporary hold placed while the dispute is reviewed.';

function observation(name: string, overrides: Record<string, unknown> = {}): InvoiceObservation {
  return {
    site_id: 'org-a', name,
    modified_local: '2026-12-22 10:00:00.000000', time_zone: 'UTC',
    modified_at: REVISION, modified_by: 'Administrator', owner: 'Administrator',
    docstatus: 1, status: 'Unpaid', workflow_state: 'Pending Hold Review',
    on_hold: false, release_date: null, hold_comment: null,
    supplier: 'Org A Synthetic Vendor', bill_no: 'SUP-WORKER-0001',
    grand_total: 240, outstanding_amount: 240, is_return: false, is_paid: false,
    observed_at: REVISION,
    ...overrides,
  } as InvoiceObservation;
}

function heldObservation(name: string): InvoiceObservation {
  return observation(name, {
    modified_local: '2026-12-22 10:05:00.000000', modified_at: HELD_REVISION,
    modified_by: FINANCE_ID, workflow_state: 'Approved Hold', on_hold: true,
    observed_at: HELD_REVISION,
  });
}

const peerObservation = () => observation(PEER, {
  bill_no: 'SUP-WORKER-0002', grand_total: 410, outstanding_amount: 410,
});

const holdWork: InvoiceHoldWork = {
  v: '1.0', work_id: 'work-hold-1', attempt_id: 'att-hold-1', kind: 'invoice.hold',
  action_id: 'act-hold-1', case_id: 'case-hold-1', org_id: 'org-a',
  target_ref: `org-a:ap:${INVOICE}`, invoice_name: INVOICE, expected_revision: REVISION,
  peer_ref: `org-a:ap:${PEER}`, peer_name: PEER,
  approval_ref: 'approval-worker-1', approval_revision: REVISION, request_id: 'req-worker-1',
};

const replyWork: TicketReplyWork = {
  v: '1.0', work_id: 'work-reply-1', attempt_id: 'att-reply-1', kind: 'ticket.reply',
  action_id: 'act-hold-1', case_id: 'case-hold-1', org_id: 'org-a',
  ticket_id: TICKET_ID, body: REPLY_BODY,
};

const recheckWork: InvoiceRecheckWork = {
  v: '1.0', work_id: 'work-recheck-1', attempt_id: 'att-recheck-1', kind: 'invoice.recheck',
  action_id: 'act-hold-1', org_id: 'org-a', invoice_name: INVOICE, peer_ref: `org-a:ap:${PEER}`,
  peer_name: PEER, expected_state: 'held',
};

const editedRecheckWork: InvoiceEditedRecheckWork = {
  v: '1.0', work_id: 'work-edited-recheck-1', attempt_id: 'att-edited-recheck-1',
  kind: 'invoice.edited_recheck', action_id: 'act-hold-1', org_id: 'org-a',
  invoice_name: INVOICE,
};

function fakeClient() {
  const starts: Array<{ workId: string; attemptId: string }> = [];
  const receipts: Array<{ workId: string; receipt: ConnectorReceipt }> = [];
  const client: ConnectorWorkClient = {
    async poll() { return { work: null }; },
    async begin(workId, attemptId) {
      starts.push({ workId, attemptId });
      return { authorized: true, reason: null };
    },
    async receipt(workId, receipt) {
      receipts.push({ workId, receipt });
      return { completed: true, duplicate: false };
    },
  };
  return { client, starts, receipts };
}

function replyArticle(id: number, body = REPLY_BODY): StoredArticle {
  return {
    id, internal: false, sender: 'Agent', created_by_id: SUPPORT_ID,
    created_at: '2026-12-22T09:00:00.000Z', body,
  };
}

function fakeNative(options: {
  alreadyHeld?: boolean;
  articles?: StoredArticle[];
  loggedUserThrows?: 'finance' | 'billing' | null;
  peerUnavailable?: boolean;
  invoiceUnavailable?: boolean;
} = {}) {
  const state = {
    invoice: options.alreadyHeld ? heldObservation(INVOICE) : observation(INVOICE),
    peer: peerObservation(),
    applies: 0,
    creates: 0,
    logged: [] as string[],
    reads: [] as Array<{ credential: string; name: string }>,
    nextArticleId: 9001,
    articles: [...(options.articles ?? [])],
  };
  const native: NativeAdapter = {
    erpConfig: {
      site_id: 'org-a', host_header: 'org-a', port: 18080,
      company: 'Org A Customer Books', time_zone: 'UTC',
      workflow_state_field: 'workflow_state',
      workflow: {
        site_id: 'org-a', state_field: 'workflow_state', hold_field: 'on_hold',
        eligible_state: 'Pending Hold Review', held_state: 'Approved Hold',
        action: 'Approve Hold', release_action: 'Release Hold', allowed_role: 'P03 Finance',
        allow_self_approval: false, expected_post_docstatus: 1,
        payable_statuses: ['Unpaid', 'Overdue', 'Partly Paid'],
      },
      action: 'Approve Hold',
      finance_user_id: FINANCE_ID, finance_credential: 'finance-key:finance-secret',
      billing_user_id: BILLING_ID, billing_credential: 'billing-key:billing-secret',
    },
    zammadConfig: {
      base_url: 'https://zammad.test', organization_id: 501, support_token: 'support-token',
      support_user_id: SUPPORT_ID, support_login: SUPPORT_LOGIN,
    },
    erp: {
      async loggedUser(credential) {
        state.logged.push(credential);
        const finance = credential === 'finance-key:finance-secret';
        if ((finance && options.loggedUserThrows === 'finance') ||
            (!finance && options.loggedUserThrows === 'billing')) {
          throw new Error('erp_logged_user_401');
        }
        return finance ? FINANCE_ID : BILLING_ID;
      },
      async readInvoice(credential, name) {
        state.reads.push({ credential, name });
        if (name === INVOICE) {
          if (options.invoiceUnavailable) throw new Error('erp_read_503');
          return state.invoice;
        }
        if (name === PEER) {
          if (options.peerUnavailable) throw new Error('erp_read_503');
          return state.peer;
        }
        throw new Error('unknown_invoice');
      },
      async readOptionalInvoice(credential, name) {
        state.reads.push({ credential, name });
        if (name === INVOICE) return options.invoiceUnavailable ? null : state.invoice;
        if (name === PEER) return options.peerUnavailable ? null : state.peer;
        return null;
      },
      async applyWorkflow(name) {
        state.applies += 1;
        if (name === INVOICE) state.invoice = heldObservation(INVOICE);
        return 'ok';
      },
    },
    zammad: {
      async me() { return { ok: true, id: SUPPORT_ID, login: SUPPORT_LOGIN }; },
      async ticket(id) {
        return id === TICKET_ID
          ? { ok: true, id: TICKET_ID, organization_id: 501 }
          : { ok: false, id: null, organization_id: null };
      },
      async listReplyArticles(ticketId, body, authorId) {
        if (ticketId !== TICKET_ID) return [];
        return state.articles.filter((article) => article.body === body &&
          article.internal === false && article.created_by_id === authorId);
      },
      async createReplyArticle(ticketId, body, authorId, excludeArticleIds) {
        if (ticketId !== TICKET_ID) return { status: 404, article: null };
        state.creates += 1;
        const article: StoredArticle = {
          id: state.nextArticleId++, internal: false, sender: 'Agent', created_by_id: authorId,
          created_at: '2026-12-22T10:08:00.000Z', body,
        };
        state.articles.push(article);
        const fresh = state.articles.find((entry) => !excludeArticleIds.includes(entry.id)
          && entry.body === body && entry.internal === false && entry.created_by_id === authorId);
        return { status: 201, article: fresh ?? null };
      },
    },
  };
  return { native, state };
}

async function withPrivateDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp('/tmp/ares-p02-worker-');
  try { await run(directory); }
  finally {
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    await rmdir(directory);
  }
}

test('shipped connector worker persists intent and receipt, then resumes without replaying the native write', async () => {
  await withPrivateDir(async (directory) => {
    const logs: Array<Record<string, unknown>> = [];
    const log = (event: Record<string, unknown>) => { logs.push(event); };
    const first = fakeClient();
    const { native, state } = fakeNative();
    const processed = await processWork(first.client, native, directory, holdWork as ConnectorWork, log);
    assert.deepEqual(processed, { executed: true, resumed: false, outcome: 'applied' });
    assert.equal(state.applies, 1);
    assert.equal(first.receipts.length, 1);
    assert.equal(first.receipts[0]?.receipt.kind, 'invoice.hold');
    const intent = await readWorkIntent(directory, holdWork.work_id);
    assert.equal(intent?.kind, 'invoice.hold');
    assert.equal(intent?.attempt_id, holdWork.attempt_id);
    const stored = await readWorkReceipt(directory, holdWork.work_id);
    assert.deepEqual(stored, first.receipts[0]?.receipt);
    for (const name of [`work-${holdWork.work_id}.intent.json`, `work-${holdWork.work_id}.receipt.json`]) {
      assert.equal((await stat(join(directory, name))).mode & 0o777, 0o600);
    }

    // A restarted process receives the same in-flight work and resubmits the
    // persisted receipt instead of applying the workflow again.
    const second = fakeClient();
    const resumed = await processWork(second.client, native, directory, holdWork as ConnectorWork, log);
    assert.deepEqual(resumed, { executed: false, resumed: true, outcome: 'applied' });
    assert.equal(state.applies, 1);
    assert.equal(second.receipts.length, 1);
    assert.deepEqual(second.receipts[0]?.receipt, stored);
    assert.equal(logs.some((event) => event.event === 'receipt_resumed'), true);
  });
});

test('interrupted hold or reply intent is reconciled from native readback without a second write', async () => {
  await withPrivateDir(async (directory) => {
    const log = () => {};
    await writeWorkIntent(directory, {
      v: '1.0', work_id: holdWork.work_id, attempt_id: holdWork.attempt_id, kind: 'invoice.hold',
      target_ref: holdWork.target_ref, invoice_name: INVOICE,
      peer_ref: holdWork.peer_ref, peer_name: PEER,
      expected_revision: REVISION, approval_ref: holdWork.approval_ref,
      started_at: '2026-12-22T10:06:00.000Z',
      before: observation(INVOICE), peer_before: peerObservation(),
    });
    const unresolved = fakeClient();
    const nativeUnchanged = fakeNative();
    const result = await processWork(unresolved.client, nativeUnchanged.native, directory, holdWork as ConnectorWork, log);
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.equal(nativeUnchanged.state.applies, 0);
    const unknownReceipt = unresolved.receipts[0]?.receipt;
    assert.equal(unknownReceipt?.kind, 'invoice.hold');
    assert.equal(unknownReceipt?.detail, 'restart_needs_reconciliation');
    assert.deepEqual(await readWorkReceipt(directory, holdWork.work_id), unknownReceipt);

    // If the prior process did apply the hold, the readback confirms it and
    // the receipt records applied without another workflow transition.
    const secondDir = await mkdtemp('/tmp/ares-p02-worker-held-');
    try {
      const heldWork: InvoiceHoldWork = { ...holdWork, work_id: 'work-hold-2', attempt_id: 'att-hold-2' };
      await writeWorkIntent(secondDir, {
        v: '1.0', work_id: heldWork.work_id, attempt_id: heldWork.attempt_id, kind: 'invoice.hold',
        target_ref: heldWork.target_ref, invoice_name: INVOICE,
        peer_ref: heldWork.peer_ref, peer_name: PEER,
        expected_revision: REVISION, approval_ref: heldWork.approval_ref,
        started_at: '2026-12-22T10:06:00.000Z',
        before: observation(INVOICE), peer_before: peerObservation(),
      });
      const applied = fakeClient();
      const nativeHeld = fakeNative({ alreadyHeld: true });
      const confirmed = await processWork(applied.client, nativeHeld.native, secondDir, heldWork as ConnectorWork, log);
      assert.equal(confirmed.outcome, 'applied');
      assert.equal(nativeHeld.state.applies, 0);
      assert.equal(applied.receipts[0]?.receipt.kind, 'invoice.hold');
      assert.equal((applied.receipts[0]?.receipt as { detail: string | null }).detail, null);
    } finally {
      for (const name of await readdir(secondDir)) await unlink(join(secondDir, name));
      await rmdir(secondDir);
    }

    const replyDir = await mkdtemp('/tmp/ares-p02-worker-reply-');
    try {
      await writeWorkIntent(replyDir, {
        v: '1.0', work_id: replyWork.work_id, attempt_id: replyWork.attempt_id, kind: 'ticket.reply',
        ticket_id: TICKET_ID, body: REPLY_BODY, started_at: '2026-12-22T10:07:00.000Z',
        preexisting_article_ids: [],
      });
      const replyClient = fakeClient();
      const replyNative = fakeNative();
      const replyResult = await processWork(replyClient.client, replyNative.native, replyDir, replyWork as ConnectorWork, log);
      assert.equal(replyResult.outcome, 'unknown');
      assert.equal(replyNative.state.creates, 0);
      const replyReceipt = replyClient.receipts[0]?.receipt;
      assert.equal(replyReceipt?.kind, 'ticket.reply');
      assert.equal(replyReceipt?.detail, 'restart_needs_reconciliation');
    } finally {
      for (const name of await readdir(replyDir)) await unlink(join(replyDir, name));
      await rmdir(replyDir);
    }
  });
});

test('unavailable ERP identity never confirms a recheck and never authorizes a hold', async () => {
  await withPrivateDir(async (directory) => {
    const log = () => {};
    const recheckClient = fakeClient();
    const recheckNative = fakeNative({ loggedUserThrows: 'billing' });
    const checked = await processWork(
      recheckClient.client, recheckNative.native, directory, recheckWork as ConnectorWork, log);
    assert.deepEqual(checked, { executed: true, resumed: false, outcome: 'unavailable' });
    const receipt = recheckClient.receipts[0]?.receipt;
    assert.equal(receipt?.kind, 'invoice.recheck');
    assert.equal(receipt?.outcome, 'unavailable');
    assert.equal(receipt?.detail, 'reader_unavailable');
    assert.equal((receipt as { reader_user_id: unknown }).reader_user_id, null);
    assert.equal((receipt as { invoice: unknown }).invoice, null);
    assert.equal((receipt as { peer: unknown }).peer, null);
  });

  const holdDir = await mkdtemp('/tmp/ares-p02-worker-noid-');
  try {
    const holdClient = fakeClient();
    const holdNative = fakeNative({ loggedUserThrows: 'finance' });
    const held = await processWork(
      holdClient.client, holdNative.native, holdDir, holdWork as ConnectorWork, () => {});
    assert.deepEqual(held, { executed: true, resumed: false, outcome: 'refused' });
    assert.equal(holdNative.state.applies, 0);
    const receipt = holdClient.receipts[0]?.receipt;
    assert.equal(receipt?.kind, 'invoice.hold');
    assert.equal(receipt?.outcome, 'refused');
    assert.equal(receipt?.detail, 'actor_unavailable');
    assert.equal((receipt as { erp_user_id: unknown }).erp_user_id, null);
  } finally {
    for (const name of await readdir(holdDir)) await unlink(join(holdDir, name));
    await rmdir(holdDir);
  }
});

test('a pre-existing matching article is not this reply intent result and recovery stays ambiguous without a new one', async () => {
  const historical = replyArticle(8001);
  await withPrivateDir(async (directory) => {
    const log = () => {};
    const first = fakeClient();
    const nativeFresh = fakeNative({ articles: [historical] });
    const created = await processWork(first.client, nativeFresh.native, directory, replyWork as ConnectorWork, log);
    assert.deepEqual(created, { executed: true, resumed: false, outcome: 'replied' });
    assert.equal(nativeFresh.state.creates, 1);
    const receipt = first.receipts[0]?.receipt;
    assert.equal(receipt?.kind, 'ticket.reply');
    assert.equal(receipt?.outcome, 'replied');
    assert.equal(receipt?.reply_article?.id, 9001);
    assert.notEqual(receipt?.reply_article?.id, historical.id);
    const intent = await readWorkIntent(directory, replyWork.work_id);
    assert.equal(intent?.kind, 'ticket.reply');
    assert.deepEqual((intent as { preexisting_article_ids?: number[] }).preexisting_article_ids, [8001]);
  });

  const interrupted = async (workId: string, articles: StoredArticle[], preexisting?: number[]) => {
    const dir = await mkdtemp('/tmp/ares-p02-worker-reply-');
    try {
      await writeWorkIntent(dir, {
        v: '1.0', work_id: workId, attempt_id: `att-${workId}`, kind: 'ticket.reply',
        ticket_id: TICKET_ID, body: REPLY_BODY, started_at: '2026-12-22T10:07:00.000Z',
        ...(preexisting === undefined ? {} : { preexisting_article_ids: preexisting }),
      });
      const client = fakeClient();
      const fake = fakeNative({ articles });
      const work: TicketReplyWork = { ...replyWork, work_id: workId, attempt_id: `att-${workId}` };
      const result = await processWork(client.client, fake.native, dir, work as ConnectorWork, () => {});
      return { result, receipt: client.receipts[0]?.receipt, creates: fake.state.creates };
    } finally {
      for (const name of await readdir(dir)) await unlink(join(dir, name));
      await rmdir(dir);
    }
  };

  const onlyHistorical = await interrupted('work-reply-legacy', [historical]);
  assert.equal(onlyHistorical.result.outcome, 'unknown');
  assert.equal(onlyHistorical.receipt?.detail, 'restart_needs_reconciliation');
  assert.equal(onlyHistorical.creates, 0);

  const noNew = await interrupted('work-reply-none', [historical], [8001]);
  assert.equal(noNew.result.outcome, 'unknown');
  assert.equal(noNew.receipt?.detail, 'restart_needs_reconciliation');
  assert.equal(noNew.creates, 0);

  const newArticle = replyArticle(9001);
  const recovered = await interrupted('work-reply-new', [historical, newArticle], [8001]);
  assert.equal(recovered.result.outcome, 'replied');
  assert.equal((recovered.receipt as { reply_article?: { id?: number } } | undefined)?.reply_article?.id, 9001);
  assert.equal(recovered.creates, 0);

  const ambiguous = await interrupted(
    'work-reply-two', [historical, newArticle, replyArticle(9002)], [8001]);
  assert.equal(ambiguous.result.outcome, 'unknown');
  assert.equal(ambiguous.receipt?.detail, 'reply_reconciliation_ambiguous');
  assert.equal(ambiguous.creates, 0);
});

test('targeted edited recheck reads only the conflict invoice with an unavailable peer and never writes', async () => {
  await withPrivateDir(async (directory) => {
    const log = () => {};
    const first = fakeClient();
    const { native, state } = fakeNative({ peerUnavailable: true });
    const processed = await processWork(
      first.client, native, directory, editedRecheckWork as ConnectorWork, log);
    assert.deepEqual(processed, { executed: true, resumed: false, outcome: 'checked' });
    assert.equal(first.receipts.length, 1);
    const receipt = first.receipts[0]?.receipt as Record<string, unknown> | undefined;
    assert.equal(receipt?.kind, 'invoice.edited_recheck');
    assert.equal(receipt?.outcome, 'checked');
    assert.equal(receipt?.detail, null);
    assert.equal(receipt?.reader_user_id, BILLING_ID);
    assert.equal((receipt?.invoice as { name?: string } | null)?.name, INVOICE);
    assert.equal(receipt !== undefined && 'peer' in receipt, false);
    assert.equal(state.applies, 0);
    assert.equal(state.creates, 0);
    assert.deepEqual(state.logged, ['billing-key:billing-secret']);
    assert.deepEqual(state.reads, [{ credential: 'billing-key:billing-secret', name: INVOICE }]);
    const intent = await readWorkIntent(directory, editedRecheckWork.work_id);
    assert.equal(intent?.kind, 'invoice.edited_recheck');
    assert.equal(intent?.attempt_id, editedRecheckWork.attempt_id);
    assert.equal((intent as { invoice_name?: string }).invoice_name, INVOICE);
    assert.equal(intent !== null && 'peer_name' in intent, false);
    assert.deepEqual(await readWorkReceipt(directory, editedRecheckWork.work_id), receipt);

    // A restarted process resubmits the stored receipt without reading again.
    const second = fakeClient();
    const resumed = await processWork(
      second.client, native, directory, editedRecheckWork as ConnectorWork, log);
    assert.deepEqual(resumed, { executed: false, resumed: true, outcome: 'checked' });
    assert.equal(state.reads.length, 1);
    assert.deepEqual(second.receipts[0]?.receipt, receipt);
  });

  const missingDir = await mkdtemp('/tmp/ares-p02-worker-edited-missing-');
  try {
    const client = fakeClient();
    const { native, state } = fakeNative({ loggedUserThrows: 'billing' });
    const unavailable = await processWork(
      client.client, native, missingDir, editedRecheckWork as ConnectorWork, () => {});
    assert.deepEqual(unavailable, { executed: true, resumed: false, outcome: 'unavailable' });
    const receipt = client.receipts[0]?.receipt as Record<string, unknown> | undefined;
    assert.equal(receipt?.kind, 'invoice.edited_recheck');
    assert.equal(receipt?.detail, 'reader_unavailable');
    assert.equal(receipt?.reader_user_id, null);
    assert.equal(receipt?.invoice, null);
    assert.equal(state.reads.length, 0);
    assert.equal(state.applies, 0);
  } finally {
    for (const name of await readdir(missingDir)) await unlink(join(missingDir, name));
    await rmdir(missingDir);
  }
});

test('ordinary recheck still requires the peer while targeted edited recheck does not', async () => {
  await withPrivateDir(async (directory) => {
    const client = fakeClient();
    const { native, state } = fakeNative({ peerUnavailable: true });
    const result = await processWork(client.client, native, directory, recheckWork as ConnectorWork, () => {});
    assert.deepEqual(result, { executed: true, resumed: false, outcome: 'unavailable' });
    const receipt = client.receipts[0]?.receipt as Record<string, unknown> | undefined;
    assert.equal(receipt?.kind, 'invoice.recheck');
    assert.equal(receipt?.detail, 'read_failed');
    assert.equal(receipt?.reader_user_id, BILLING_ID);
    assert.equal((receipt?.invoice as { name?: string } | null)?.name, INVOICE);
    assert.equal(receipt?.peer, null);
    assert.deepEqual(state.reads.map((entry) => entry.name), [INVOICE, PEER]);
    assert.equal(state.reads.every((entry) => entry.credential === 'billing-key:billing-secret'), true);
    assert.equal(state.applies, 0);
  });

  const okDir = await mkdtemp('/tmp/ares-p02-worker-recheck-peer-ok-');
  try {
    const client = fakeClient();
    const { native, state } = fakeNative();
    const result = await processWork(client.client, native, okDir, recheckWork as ConnectorWork, () => {});
    assert.deepEqual(result, { executed: true, resumed: false, outcome: 'checked' });
    const receipt = client.receipts[0]?.receipt as Record<string, unknown> | undefined;
    assert.equal(receipt?.kind, 'invoice.recheck');
    assert.equal(receipt?.detail, null);
    assert.equal((receipt?.peer as { name?: string } | null)?.name, PEER);
    assert.deepEqual(state.reads.map((entry) => entry.name), [INVOICE, PEER]);
    assert.equal(state.applies, 0);
  } finally {
    for (const name of await readdir(okDir)) await unlink(join(okDir, name));
    await rmdir(okDir);
  }
});

test('normal reply creates one attributed article and a stored receipt prevents a duplicate', async () => {
  await withPrivateDir(async (directory) => {
    const log = () => {};
    const first = fakeClient();
    const { native, state } = fakeNative();
    const created = await processWork(first.client, native, directory, replyWork as ConnectorWork, log);
    assert.deepEqual(created, { executed: true, resumed: false, outcome: 'replied' });
    assert.equal(state.creates, 1);
    const receipt = first.receipts[0]?.receipt;
    assert.equal(receipt?.kind, 'ticket.reply');
    assert.equal(receipt?.outcome, 'replied');
    assert.equal(receipt?.ticket_id, TICKET_ID);
    assert.equal(receipt?.reply_article?.author_id, SUPPORT_ID);

    const second = fakeClient();
    const resumed = await processWork(second.client, native, directory, replyWork as ConnectorWork, log);
    assert.equal(resumed.resumed, true);
    assert.equal(state.creates, 1);
    assert.deepEqual(second.receipts[0]?.receipt, receipt);
  });
});
