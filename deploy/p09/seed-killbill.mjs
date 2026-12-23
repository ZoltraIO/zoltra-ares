// Seed the synthetic Kill Bill 0.24.22 lab tenant over the real HTTP API:
//   - tenant with synthetic apiKey/apiSecret (from the owner-private secrets file)
//   - accounts externalKey=org-a and externalKey=org-b, currency USD
//   - default payment method backed by Payment Test plugin 8.0.1 (killbill-payment-test)
//   - one COMMITTED external-charge invoice for org-b for isolation readback
// Idempotent; never prints or writes secrets. Writes a JSON receipt to P09_SEED_OUT when set.
import { writeFileSync } from 'node:fs';

const base = (process.env.P09_KB_URL || 'http://127.0.0.1:18081').replace(/\/$/, '');
const apiKey = process.env.KB_API_KEY;
const apiSecret = process.env.KB_API_SECRET;
if (!apiKey || !apiSecret) {
  console.error('KB_API_KEY and KB_API_SECRET are required');
  process.exit(1);
}
const createdBy = 'p09-seed';
const AUTO_PAY_OFF = '00000000-0000-0000-0000-000000000001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function headers(json = true, extra = {}) {
  const h = {
    Accept: 'application/json',
    'X-Killbill-ApiKey': apiKey,
    'X-Killbill-ApiSecret': apiSecret,
    'X-Killbill-CreatedBy': createdBy,
    ...extra,
  };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

async function request(method, path, { body, auth, json = true } = {}) {
  const h = auth === 'admin'
    ? { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Killbill-CreatedBy': createdBy }
    : headers(json);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, headers: res.headers, data };
}

function fail(what, res) {
  const detail = typeof res.data === 'string' ? res.data.slice(0, 800) : JSON.stringify(res.data).slice(0, 800);
  throw new Error(`${what} failed: HTTP ${res.status} ${detail}`);
}

async function ensureTenant() {
  let res = await request('POST', '/1.0/kb/tenants', { body: { apiKey, apiSecret } });
  let tenantId = null;
  if (res.status === 201 || res.status === 200) {
    const loc = res.headers.get('location') || '';
    tenantId = loc.split('/').filter(Boolean).pop() || res.data?.tenantId || null;
    return { created: true, status: res.status, tenantId };
  }
  if (res.status === 409) {
    const lookup = await request('GET', `/1.0/kb/tenants?apiKey=${encodeURIComponent(apiKey)}`);
    if (lookup.status === 200) tenantId = lookup.data?.tenantId ?? null;
    return { created: false, status: res.status, tenantId, lookupStatus: lookup.status };
  }
  fail('create tenant', res);
}

async function findAccount(externalKey) {
  const res = await request('GET', `/1.0/kb/accounts?externalKey=${encodeURIComponent(externalKey)}`);
  if (res.status === 200) {
    const account = Array.isArray(res.data) ? res.data[0] : res.data;
    return account || null;
  }
  if (res.status === 404) return null;
  fail(`get account ${externalKey}`, res);
}

async function ensureAccount(externalKey, name) {
  let account = await findAccount(externalKey);
  let created = false;
  if (!account) {
    const res = await request('POST', '/1.0/kb/accounts', {
      body: { name, externalKey, currency: 'USD', timeZone: 'UTC' },
    });
    if (res.status !== 201) fail(`create account ${externalKey}`, res);
    created = true;
    account = await findAccount(externalKey);
    if (!account) throw new Error(`account ${externalKey} not readable after create`);
  }
  if (account.externalKey !== externalKey) throw new Error(`account externalKey mismatch for ${externalKey}`);
  if (account.currency !== 'USD') throw new Error(`account currency mismatch for ${externalKey}: ${account.currency}`);
  return { account, created };
}

async function listPaymentMethods(accountId) {
  const res = await request('GET', `/1.0/kb/accounts/${accountId}/paymentMethods?withPluginInfo=true`);
  if (res.status !== 200) fail(`list payment methods ${accountId}`, res);
  return Array.isArray(res.data) ? res.data : [];
}

async function ensurePaymentMethod(accountId) {
  const existing = await listPaymentMethods(accountId);
  const match = existing.find((m) => m.pluginName === 'killbill-payment-test');
  if (match) return { paymentMethodId: match.paymentMethodId, created: false, pluginName: match.pluginName };
  let last = null;
  for (let i = 0; i < 45; i += 1) {
    const res = await request('POST', `/1.0/kb/accounts/${accountId}/paymentMethods?isDefault=true`, {
      body: { pluginName: 'killbill-payment-test', isDefault: true },
    });
    if (res.status === 201 || res.status === 200) {
      const loc = res.headers.get('location') || '';
      const paymentMethodId = loc.split('/').filter(Boolean).pop() || res.data?.paymentMethodId || null;
      const after = await listPaymentMethods(accountId);
      const found = after.find((m) => m.pluginName === 'killbill-payment-test') || null;
      const acct = await request('GET', `/1.0/kb/accounts/${accountId}`);
      if (acct.status !== 200) fail(`read account ${accountId}`, acct);
      if (!found || !acct.data?.paymentMethodId) throw new Error('payment method missing after create');
      return {
        paymentMethodId: found.paymentMethodId || paymentMethodId,
        created: true,
        pluginName: found.pluginName,
        isDefault: acct.data.paymentMethodId === (found.paymentMethodId || paymentMethodId),
      };
    }
    last = res;
    // Plugin bundle may still be loading right after Kill Bill starts; retry bounded.
    await sleep(2000);
  }
  fail('create payment method killbill-payment-test', last);
}

function invoiceShape(invoice) {
  if (invoice.status !== 'COMMITTED') {
    throw new Error(`invoice ${invoice.invoiceId} expected COMMITTED, got ${invoice.status}`);
  }
  return {
    invoiceId: invoice.invoiceId,
    invoiceNumber: invoice.invoiceNumber,
    accountId: invoice.accountId,
    amount: invoice.amount,
    currency: invoice.currency,
    status: invoice.status,
    balance: invoice.balance,
    items: (invoice.items || []).map((it) => ({
      invoiceItemId: it.invoiceItemId,
      amount: it.amount,
      currency: it.currency,
      description: it.description,
      itemType: it.itemType,
    })),
  };
}

// Kill Bill auto-pays committed invoices through its invoice-creation bus event unless the
// account carries the native AUTO_PAY_OFF control tag. The bridge triggers the single planned
// API purchase attempt itself, so the lab accounts turn background auto-payment off.
async function ensureAutoPayOff(accountId) {
  const before = await request('GET', `/1.0/kb/accounts/${accountId}/tags`);
  if (before.status !== 200) fail(`list tags ${accountId}`, before);
  const tags = Array.isArray(before.data) ? before.data : [];
  const has = (list) => list.some((t) => t.tagDefinitionId === AUTO_PAY_OFF || t.tagDefinitionName === 'AUTO_PAY_OFF');
  if (has(tags)) return { tagDefinitionId: AUTO_PAY_OFF, name: 'AUTO_PAY_OFF', created: false };
  const res = await request('POST', `/1.0/kb/accounts/${accountId}/tags`, { body: [AUTO_PAY_OFF] });
  if (res.status !== 201 && res.status !== 200) fail(`add AUTO_PAY_OFF ${accountId}`, res);
  const after = await request('GET', `/1.0/kb/accounts/${accountId}/tags`);
  if (after.status !== 200 || !Array.isArray(after.data) || !has(after.data)) {
    throw new Error(`AUTO_PAY_OFF tag not readable after add for ${accountId}`);
  }
  return { tagDefinitionId: AUTO_PAY_OFF, name: 'AUTO_PAY_OFF', created: true };
}

async function findOrgBInvoice(account, amount, description) {
  const res = await request('GET', `/1.0/kb/accounts/${account.accountId}/invoices`);
  if (res.status !== 200) return null;
  const list = Array.isArray(res.data) ? res.data : [];
  for (const inv of list) {
    // The account invoice list omits computed item amounts; read each invoice's components.
    const full = await request('GET', `/1.0/kb/invoices/${inv.invoiceId}?includeInvoiceComponents=true`);
    if (full.status !== 200) continue;
    const items = Array.isArray(full.data.items) ? full.data.items : [];
    if (items.some((it) => it.itemType === 'EXTERNAL_CHARGE' && it.description === description &&
      Math.round(Number(it.amount) * 100) === Math.round(amount * 100))) {
      return invoiceShape(full.data);
    }
  }
  return null;
}

async function createChargeInvoice(account, amount, description) {
  const existing = await findOrgBInvoice(account, amount, description);
  if (existing) return { invoice: existing, created: false };
  const res = await request('POST', `/1.0/kb/invoices/charges/${account.accountId}?autoCommit=true`, {
    body: [{ amount, currency: 'USD', description, itemType: 'EXTERNAL_CHARGE' }],
  });
  if (res.status !== 200 && res.status !== 201) fail('create external charge', res);
  const items = Array.isArray(res.data) ? res.data : [res.data];
  const invoiceId = items[0]?.invoiceId;
  if (!invoiceId) throw new Error(`external charge response missing invoiceId: ${JSON.stringify(res.data).slice(0, 400)}`);
  const invRes = await request('GET', `/1.0/kb/invoices/${invoiceId}?includeInvoiceComponents=true`);
  if (invRes.status !== 200) fail(`read invoice ${invoiceId}`, invRes);
  return { invoice: invoiceShape(invRes.data), created: true };
}

const receipt = { ok: false, base, accounts: {}, plugin: { name: 'killbill-payment-test', version: '8.0.1' } };
try {
  const tenant = await ensureTenant();
  receipt.tenant = tenant;
  const orgA = await ensureAccount('org-a', 'Org A Platform Customer');
  const orgB = await ensureAccount('org-b', 'Org B Platform Customer');
  const pmA = await ensurePaymentMethod(orgA.account.accountId);
  const pmB = await ensurePaymentMethod(orgB.account.accountId);
  const apA = await ensureAutoPayOff(orgA.account.accountId);
  const apB = await ensureAutoPayOff(orgB.account.accountId);
  receipt.accounts['org-a'] = {
    accountId: orgA.account.accountId,
    externalKey: orgA.account.externalKey,
    name: orgA.account.name,
    currency: orgA.account.currency,
    created: orgA.created,
    paymentMethodId: pmA.paymentMethodId,
    paymentMethodPlugin: pmA.pluginName,
    paymentMethodDefault: pmA.isDefault ?? true,
    paymentMethodCreated: pmA.created,
    autoPayOffTag: apA,
  };
  receipt.accounts['org-b'] = {
    accountId: orgB.account.accountId,
    externalKey: orgB.account.externalKey,
    name: orgB.account.name,
    currency: orgB.account.currency,
    created: orgB.created,
    paymentMethodId: pmB.paymentMethodId,
    paymentMethodPlugin: pmB.pluginName,
    paymentMethodDefault: pmB.isDefault ?? true,
    paymentMethodCreated: pmB.created,
    autoPayOffTag: apB,
  };
  const orgBInvoice = await createChargeInvoice(orgB.account, 4321.0, 'Org B isolated platform subscription');
  receipt.org_b_invoice = orgBInvoice.invoice;
  receipt.org_b_invoice_created = orgBInvoice.created;
  receipt.plugin.loaded = true;
  receipt.ok = true;
} catch (error) {
  receipt.error = String(error?.stack || error);
  console.error(receipt.error);
}
const json = JSON.stringify(receipt, null, 2) + '\n';
if (process.env.P09_SEED_OUT) writeFileSync(process.env.P09_SEED_OUT, json, { mode: 0o600 });
console.log(json);
process.exit(receipt.ok ? 0 : 1);
