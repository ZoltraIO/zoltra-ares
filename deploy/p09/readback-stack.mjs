// Independent readback of the provisioned P09 live lab (Kill Bill, Formance Ledger v2,
// operator ERPNext, bridge PostgreSQL). Reads native state only through each service's
// API or database; prints a JSON receipt without secrets. Exit 0 only when every check passes.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const outDir = process.env.P09_OUT_DIR;
if (!outDir) {
  console.error('P09_OUT_DIR is required');
  process.exit(1);
}
const kbPort = Number(process.env.P09_KB_PORT || '18081');
const fmtGwPort = Number(process.env.P09_FMT_GW_PORT || '18082');
const erpPort = Number(process.env.P09_ERP_PORT || '18080');
const bridgePort = Number(process.env.P09_BRIDGE_DB_PORT || '18084');
const kbKey = process.env.KB_API_KEY;
const kbSecret = process.env.KB_API_SECRET;
const fmtToken = process.env.FORMANCE_TOKEN;
const bridgeDbPassword = process.env.BRIDGE_DB_PASSWORD;
const LEDGER = 'copperline-platform-settlement';
const COMPANY = 'Copperline Financial Technologies';

const tokens = JSON.parse(readFileSync(path.join(outDir, 'tokens-erp.json'), 'utf8'));
const bridgeEntry = tokens['p09.bridge@copperline-operator.ares.test'];
if (!bridgeEntry?.api_key || !bridgeEntry?.api_secret) throw new Error('bridge ERP token missing');
const erpCredential = `${bridgeEntry.api_key}:${bridgeEntry.api_secret}`;

function erpRequest(method, reqPath, form) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = http.request({
      host: '127.0.0.1',
      port: erpPort,
      method,
      path: reqPath,
      headers: {
        Host: 'copperline-operator',
        Accept: 'application/json',
        Authorization: `token ${erpCredential}`,
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function kbGet(pathname, extraHeaders = {}) {
  const res = await fetch(`http://127.0.0.1:${kbPort}${pathname}`, {
    headers: {
      Accept: 'application/json',
      'X-Killbill-ApiKey': kbKey,
      'X-Killbill-ApiSecret': kbSecret,
      ...extraHeaders,
    },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function fmtGet(pathname) {
  const res = await fetch(`http://127.0.0.1:${fmtGwPort}${pathname}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${fmtToken}` },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

const result = { ok: false, ports: { erpPort, kbPort, fmtGwPort, bridgePort } };

try {
  // --- Kill Bill ---
  const orgARes = await kbGet('/1.0/kb/accounts?externalKey=org-a');
  const orgBRes = await kbGet('/1.0/kb/accounts?externalKey=org-b');
  const pick = (r) => (Array.isArray(r.data) ? r.data[0] : r.data);
  const orgA = pick(orgARes);
  const orgB = pick(orgBRes);
  const orgAPayments = orgA?.accountId
    ? await kbGet(`/1.0/kb/accounts/${orgA.accountId}/payments?withAttempts=true&withPluginInfo=true`)
    : { status: 0, data: [] };
  const orgBPayments = orgB?.accountId
    ? await kbGet(`/1.0/kb/accounts/${orgB.accountId}/payments?withAttempts=true&withPluginInfo=true`)
    : { status: 0, data: [] };
  const orgAInvoices = orgA?.accountId ? await kbGet(`/1.0/kb/accounts/${orgA.accountId}/invoices`) : { status: 0, data: [] };
  const orgBInvoices = orgB?.accountId ? await kbGet(`/1.0/kb/accounts/${orgB.accountId}/invoices`) : { status: 0, data: [] };
  const orgATags = orgA?.accountId ? await kbGet(`/1.0/kb/accounts/${orgA.accountId}/tags`) : { status: 0, data: [] };
  const orgBTags = orgB?.accountId ? await kbGet(`/1.0/kb/accounts/${orgB.accountId}/tags`) : { status: 0, data: [] };
  const hasAutoPayOff = (r) => r.status === 200 && Array.isArray(r.data) &&
    r.data.some((t) => t.tagDefinitionName === 'AUTO_PAY_OFF' || t.tagDefinitionId === '00000000-0000-0000-0000-000000000001');
  const kb = {
    org_a: orgA ? { accountId: orgA.accountId, externalKey: orgA.externalKey, name: orgA.name, currency: orgA.currency, paymentMethodId: orgA.paymentMethodId } : null,
    org_b: orgB ? { accountId: orgB.accountId, externalKey: orgB.externalKey, name: orgB.name, currency: orgB.currency, paymentMethodId: orgB.paymentMethodId } : null,
    org_a_status: orgARes.status,
    org_b_status: orgBRes.status,
    org_a_payments: Array.isArray(orgAPayments.data) ? orgAPayments.data.length : null,
    org_b_payments: Array.isArray(orgBPayments.data) ? orgBPayments.data.length : null,
    org_a_invoice_status: orgAInvoices.status,
    org_b_invoice_status: orgBInvoices.status,
    org_a_invoice_ids: Array.isArray(orgAInvoices.data) ? orgAInvoices.data.map((i) => i.invoiceId) : orgAInvoices.data,
    org_b_invoice_ids: Array.isArray(orgBInvoices.data) ? orgBInvoices.data.map((i) => i.invoiceId) : orgBInvoices.data,
    org_a_tags: orgATags.status === 200 && Array.isArray(orgATags.data) ? orgATags.data.map((t) => t.tagDefinitionName ?? t.tagDefinitionId) : [],
    org_b_tags: orgBTags.status === 200 && Array.isArray(orgBTags.data) ? orgBTags.data.map((t) => t.tagDefinitionName ?? t.tagDefinitionId) : [],
  };
  // Prefer the seeded canonical org-b invoice so the readback receipt is stable even if the
  // account holds other synthetic invoices.
  let orgBInvoiceId = Array.isArray(orgBInvoices.data) ? orgBInvoices.data[0]?.invoiceId : null;
  try {
    const seedKb = JSON.parse(readFileSync(path.join(outDir, 'receipts', 'seed-killbill.json'), 'utf8'));
    if (seedKb?.org_b_invoice?.invoiceId) orgBInvoiceId = seedKb.org_b_invoice.invoiceId;
  } catch { /* fall back to the first listed invoice */ }
  if (orgBInvoiceId) {
    const inv = await kbGet(`/1.0/kb/invoices/${orgBInvoiceId}?includeInvoiceComponents=true`);
    kb.org_b_invoice = inv.data && typeof inv.data === 'object'
      ? { invoiceId: inv.data.invoiceId, accountId: inv.data.accountId, amount: inv.data.amount, currency: inv.data.currency, status: inv.data.status, balance: inv.data.balance }
      : null;
  }
  kb.checks = {
    org_a_found_external_key: kb.org_a?.externalKey === 'org-a' && kb.org_a?.currency === 'USD',
    org_b_found_external_key: kb.org_b?.externalKey === 'org-b' && kb.org_b?.currency === 'USD',
    org_a_and_b_distinct_accounts: Boolean(kb.org_a?.accountId && kb.org_b?.accountId && kb.org_a.accountId !== kb.org_b.accountId),
    org_a_default_payment_method_set: Boolean(kb.org_a?.paymentMethodId),
    org_b_default_payment_method_set: Boolean(kb.org_b?.paymentMethodId),
    org_b_invoice_committed_4321: kb.org_b_invoice?.status === 'COMMITTED' && Number(kb.org_b_invoice?.amount) === 4321 && kb.org_b_invoice?.accountId === kb.org_b?.accountId,
    org_a_has_no_org_b_invoice: Array.isArray(kb.org_a_invoice_ids) && kb.org_b_invoice?.invoiceId && !kb.org_a_invoice_ids.includes(kb.org_b_invoice.invoiceId),
    org_a_auto_pay_off: hasAutoPayOff(orgATags),
    org_b_auto_pay_off: hasAutoPayOff(orgBTags),
    org_a_has_no_payments: kb.org_a_payments === 0,
    org_b_invoice_unpaid_4321: kb.org_b_invoice?.status === 'COMMITTED' &&
      Number(kb.org_b_invoice?.balance) === 4321 && kb.org_b_payments === 0,
  };
  result.killbill = kb;

  // --- Formance Ledger v2 ---
  const ledgerRes = await fmtGet(`/api/ledger/v2/${LEDGER}`);
  const txRes = await fmtGet(`/api/ledger/v2/${LEDGER}/transactions?pageSize=1000`);
  const accounts = {};
  for (const address of ['external:org-a', 'processor:clearing', 'copperline:bank']) {
    const res = await fmtGet(`/api/ledger/v2/${LEDGER}/accounts/${encodeURIComponent(address)}?expand=effectiveVolumes`);
    accounts[address] = res.status === 200 ? res.data?.data ?? res.data : { status: res.status };
  }
  const txRows = txRes.data?.cursor?.data;
  const formance = {
    ledger_status: ledgerRes.status,
    ledger_info: ledgerRes.status === 200 ? (ledgerRes.data?.data ?? ledgerRes.data) : null,
    transactions_status: txRes.status,
    transactions_count: Array.isArray(txRows) ? txRows.length : null,
    transactions: Array.isArray(txRows) ? txRows.map((t) => ({ id: t.id, reference: t.reference, postings: t.postings?.length })) : null,
    accounts,
  };
  formance.checks = {
    ledger_exists: ledgerRes.status === 200 && (ledgerRes.data?.data?.name ?? ledgerRes.data?.name) === LEDGER,
    transactions_list_readable: txRes.status === 200 && Array.isArray(txRows),
  };
  result.formance = formance;

  // --- operator ERPNext ---
  const ping = await erpRequest('GET', '/api/method/ping');
  const companyRes = await erpRequest('GET', `/api/resource/Company/${encodeURIComponent(COMPANY)}`);
  const company = companyRes.status === 200 ? companyRes.data?.data : null;
  const acctRes = await erpRequest('GET', `/api/resource/Account?filters=${encodeURIComponent(JSON.stringify([['company', '=', COMPANY]]))}&fields=${encodeURIComponent(JSON.stringify(['name', 'account_name', 'account_type', 'root_type', 'is_group']))}&limit_page_length=500`);
  const accountsList = acctRes.status === 200 && Array.isArray(acctRes.data?.data) ? acctRes.data.data : [];
  const clearing = accountsList.find((a) => a.account_name === 'Processor Clearing') || null;
  const bank = accountsList.find((a) => !a.is_group && String(a.name).startsWith('Copperline Synthetic Bank')) || null;
  const customerRes = await erpRequest('GET', `/api/resource/Customer?filters=${encodeURIComponent(JSON.stringify([['customer_name', '=', 'Org A Platform Customer']]))}&fields=${encodeURIComponent(JSON.stringify(['name', 'customer_name']))}`);
  const customer = customerRes.status === 200 ? customerRes.data?.data?.[0] ?? null : null;
  const itemRes = await erpRequest('GET', `/api/resource/Item/COPPERLINE-SAAS?fields=${encodeURIComponent(JSON.stringify(['name', 'item_name', 'stock_uom', 'is_sales_item']))}`);
  const item = itemRes.status === 200 ? itemRes.data?.data ?? null : null;
  // The bridge credential intentionally cannot read GL Entry; that count is read
  // through the Frappe backend by runtime-readback.py instead.
  const counts = {};
  for (const dt of ['Sales Invoice', 'Payment Entry', 'Journal Entry']) {
    const res = await erpRequest('GET', `/api/resource/${encodeURIComponent(dt)}?filters=${encodeURIComponent(JSON.stringify([['company', '=', COMPANY]]))}&fields=${encodeURIComponent(JSON.stringify(['name']))}&limit_page_length=1000`);
    counts[dt] = res.status === 200 && Array.isArray(res.data?.data) ? res.data.data.length : null;
  }
  const erp = {
    ping_status: ping.status,
    ping_message: ping.data?.message ?? null,
    authenticated_company_status: companyRes.status,
    company: company ? {
      name: company.name,
      abbr: company.abbr,
      default_currency: company.default_currency,
      default_receivable_account: company.default_receivable_account,
      default_income_account: company.default_income_account,
      default_bank_account: company.default_bank_account,
      cost_center: company.cost_center,
    } : null,
    clearing: clearing ? { name: clearing.name, account_type: clearing.account_type, root_type: clearing.root_type, is_group: clearing.is_group } : null,
    bank: bank ? { name: bank.name, account_type: bank.account_type, root_type: bank.root_type, is_group: bank.is_group } : null,
    customer,
    item,
    counts,
  };
  erp.checks = {
    ping_200: ping.status === 200,
    authenticated_read_ok: companyRes.status === 200 && customerRes.status === 200 && itemRes.status === 200 && acctRes.status === 200,
    company_present_usd: company?.name === COMPANY && company?.abbr === 'CFT' && company?.default_currency === 'USD',
    clearing_account_present: Boolean(clearing) && clearing.is_group === 0 && clearing.root_type === 'Asset',
    bank_account_present: Boolean(bank) && bank.is_group === 0 && bank.account_type === 'Bank',
    customer_present: Boolean(customer),
    item_present_sales_uom: item?.name === 'COPPERLINE-SAAS' && item?.stock_uom === 'Nos' && Boolean(item?.is_sales_item),
    counts_readable: Object.values(counts).every((v) => typeof v === 'number'),
  };
  result.erpnext = erp;

  // --- bridge PostgreSQL ---
  const pool = new pg.Pool({ host: '127.0.0.1', port: bridgePort, user: 'bridge', database: 'ares_bridge', password: bridgeDbPassword, max: 2 });
  try {
    const migrations = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    const labs = await pool.query('SELECT id FROM labs ORDER BY id');
    const memberships = await pool.query('SELECT lab_id, principal_id, role FROM memberships ORDER BY principal_id');
    const countsSql = {};
    for (const table of ['p09_payments', 'p09_charge_requests', 'p09_payment_links', 'p09_payment_steps', 'p09_settlement_jobs', 'p09_reconciliations']) {
      const r = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
      countsSql[table] = r.rows[0].n;
    }
    const db = {
      migrations: migrations.rows.map((r) => r.version),
      labs: labs.rows.map((r) => r.id),
      memberships: memberships.rows,
      counts: countsSql,
    };
    db.checks = {
      migrations_applied: [1, 2, 16].every((v) => db.migrations.includes(v)),
      lab_copperline_present: db.labs.includes('copperline'),
      memberships_present: ['owner', 'operator', 'viewer'].every((role) => db.memberships.some((m) => m.lab_id === 'copperline' && m.role === role)),
      tables_readable: Object.values(countsSql).every((v) => typeof v === 'number'),
    };
    result.bridge_db = db;
  } finally {
    await pool.end();
  }

  result.seed_receipts = {
    killbill: JSON.parse(readFileSync(path.join(outDir, 'receipts', 'seed-killbill.json'), 'utf8')).ok,
    formance: JSON.parse(readFileSync(path.join(outDir, 'receipts', 'seed-formance.json'), 'utf8')).ok,
    erp: JSON.parse(readFileSync(path.join(outDir, 'receipts', 'seed-erp.json'), 'utf8')).ok,
    bridge: JSON.parse(readFileSync(path.join(outDir, 'receipts', 'seed-bridge.json'), 'utf8')).ok,
  };
  const allChecks = [
    ...Object.values(kb.checks),
    ...Object.values(formance.checks),
    ...Object.values(erp.checks),
    ...Object.values(result.bridge_db.checks),
    ...Object.values(result.seed_receipts),
  ];
  result.ok = allChecks.every(Boolean);
} catch (error) {
  result.error = String(error?.stack || error);
  console.error(result.error);
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
