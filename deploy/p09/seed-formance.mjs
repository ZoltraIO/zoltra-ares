// Seed the single Formance Ledger v2.4.12 ledger used by the P09 bridge
// (copperline-platform-settlement) through the local gateway's Ledger v2 route.
// Ledger v2 API only. Idempotent; never prints secrets.
import { writeFileSync } from 'node:fs';

const base = (process.env.P09_FORMANCE_URL || 'http://127.0.0.1:18082').replace(/\/$/, '');
const token = process.env.FORMANCE_TOKEN;
if (!token) {
  console.error('FORMANCE_TOKEN is required');
  process.exit(1);
}
const ledger = 'copperline-platform-settlement';
const headers = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
};

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

const receipt = { ok: false, base, ledger, api: 'Ledger v2 only' };
try {
  const before = await call('GET', `/api/ledger/v2/${ledger}`);
  let createStatus = null;
  if (before.status === 200) {
    receipt.created = false;
    receipt.exists = true;
  } else if (before.status === 404) {
    const created = await call('POST', `/api/ledger/v2/${ledger}`, {});
    createStatus = created.status;
    if (created.status !== 204 && created.status !== 200 && created.status !== 201) {
      throw new Error(`create ledger failed: HTTP ${created.status} ${JSON.stringify(created.data).slice(0, 600)}`);
    }
    const after = await call('GET', `/api/ledger/v2/${ledger}`);
    if (after.status !== 200) {
      throw new Error(`ledger not readable after create: HTTP ${after.status} ${JSON.stringify(after.data).slice(0, 600)}`);
    }
    receipt.created = true;
    receipt.exists = true;
    receipt.ledger_info = after.data?.data ?? after.data;
  } else {
    throw new Error(`get ledger failed: HTTP ${before.status} ${JSON.stringify(before.data).slice(0, 600)}`);
  }
  receipt.create_status = createStatus;
  if (!receipt.ledger_info) {
    const info = await call('GET', `/api/ledger/v2/${ledger}`);
    receipt.ledger_info = info.data?.data ?? info.data;
  }
  const tx = await call('GET', `/api/ledger/v2/${ledger}/transactions?pageSize=100`);
  if (tx.status !== 200) throw new Error(`list transactions failed: HTTP ${tx.status} ${JSON.stringify(tx.data).slice(0, 600)}`);
  const rows = tx.data?.cursor?.data;
  if (!Array.isArray(rows)) throw new Error(`unexpected transactions response: ${JSON.stringify(tx.data).slice(0, 400)}`);
  receipt.transactions_before_proof = rows.length;
  receipt.baseline_clean = rows.length === 0;
  receipt.ok = true;
} catch (error) {
  receipt.error = String(error?.stack || error);
  console.error(receipt.error);
}
const json = JSON.stringify(receipt, null, 2) + '\n';
if (process.env.P09_SEED_OUT) writeFileSync(process.env.P09_SEED_OUT, json, { mode: 0o600 });
console.log(json);
process.exit(receipt.ok && receipt.baseline_clean ? 0 : 1);
