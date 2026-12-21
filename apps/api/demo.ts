import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { manualApi } from './manual.js';
import { connector, disposableLab, invoice, operator } from './synthetic.js';
import type { CaseSnapshot, Observation } from '../../packages/contracts/v1.js';

const walkthrough = process.argv.length === 3 && process.argv[2] === '--walkthrough';
if (!walkthrough && (process.argv.length !== 2 || !stdin.isTTY))
  throw new Error('Run interactively or pass --walkthrough for the scripted synthetic proof.');
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

await disposableLab(async (store) => {
  const a = await store.ingest(connector, invoice('org-a', 18200));
  const b = await store.ingest(connector, invoice('org-b', 27600));
  const api = manualApi(store, operator);
  const call = async <T>(options: Parameters<typeof api.inject>[0], status = 200): Promise<T> => {
    const result = await api.inject(options);
    if (result.statusCode !== status) throw new Error(`Unexpected ${result.statusCode}: ${result.body}`);
    return result.json<T>();
  };

  try {
    const before = await call<Observation>(`/api/v1/observations/${b.ref}`);
    console.log(JSON.stringify({ mode: await call('/api/v1/me'),
      evidence: await call(`/api/v1/observations/${a.ref}`),
      separate_invoice: before }, null, 2));
    const opened = await call<CaseSnapshot>({ method: 'POST', url: '/api/v1/cases',
      payload: { v: '1.0', request_id: 'manual-open', evidence_ref: a.ref } }, 201);
    const input = walkthrough ? undefined : createInterface({ input: stdin, output: stdout });
    input?.once('SIGINT', () => process.exit(130));
    try {
      const reason = input
        ? await input.question('Record a routine-dispute disposition. Enter your reason, or leave blank to keep the case open: ')
        : 'Recorded billing dispute; evidence does not show any change to payment or approval.';
      if (reason.trim()) await call({ method: 'POST', url: `/api/v1/cases/${opened.case_id}/changes`,
        payload: { v: '1.0', request_id: 'manual-resolve', kind: 'resolve', expected_revision: opened.revision,
          disposition: 'routine_dispute', reason: reason.trim() } });
    } finally {
      input?.close();
    }
    const after = await call<Observation>(`/api/v1/observations/${b.ref}`);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Peer invoice evidence changed');
    console.log(JSON.stringify({ case_readback: await call(`/api/v1/cases/${opened.case_id}`),
      peer_evidence_unchanged: true, business_actions_executed: 0 }, null, 2));
  } finally {
    await api.close();
  }
});
