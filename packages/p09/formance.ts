import { P09AdapterFailure } from './errors.js';

// Ledger v2 client for Formance Stack v3.2.11 / Ledger v2.4.12 ONLY.
// API shapes relied on (see docs/local-p09.md):
//   POST /api/ledger/v2/{ledger}/transactions
//        headers: Authorization: Bearer <token>, Idempotency-Key: <stable key>
//        body: { postings: [{ source, destination, amount, asset }], reference, metadata, force? }
//        -> 200 { data: V2Transaction }; replaying the same key + identical body returns the
//           cached response (Idempotency-Hit: true); a changed body under the same key is rejected.
//           Reusing a reference with another key is a uniqueness conflict (409 CONFLICT).
//        Ledger v2.4.12 enforces balance checks on posting sources unless `force: true` is
//        present in the body (V2PostTransaction.force). Charges set it because the
//        `external:<org_id>` account is an outside-world source allowed to go negative;
//        settlements never set it so the clearing balance stays enforced.
//   GET  /api/ledger/v2/{ledger}/transactions?query=<JSON {"$match":{"reference":"..."}}>
//        -> 200 { resource: "transactions", cursor: { pageSize, hasMore, data: V2Transaction[] } }
//   GET  /api/ledger/v2/{ledger}/transactions/{id} -> 200 { data: V2Transaction }
//   GET  /api/ledger/v2/{ledger}/accounts/{address}?expand=effectiveVolumes
//        -> 200 { data: V2Account } or 404. Ledger v2.4.12 omits volumes unless
//           `expand=volumes` or `expand=effectiveVolumes` is requested.
// V2Transaction uses an integer `id` (not `txid`) and string-only metadata values.
// Amounts are integer minor units with an explicit asset such as USD/2.

export type FormancePosting = {
  source: string;
  destination: string;
  amount: number;
  asset: string;
};

export type FormancePostTransactionBody = {
  postings: FormancePosting[];
  reference: string;
  metadata: Record<string, string>;
  force?: boolean;
};

export type FormanceTransaction = {
  id: number;
  postings: FormancePosting[];
  reference: string | null;
  metadata: Record<string, string>;
  timestamp: string;
  reverted: boolean;
};

export type FormanceVolume = { input: number; output: number; balance: number };
export type FormanceAccount = {
  address: string;
  volumes: Record<string, FormanceVolume>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseIntAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parsePosting(raw: unknown): FormancePosting {
  if (!isRecord(raw)) throw new P09AdapterFailure('invalid');
  const amount = parseIntAmount(raw.amount);
  if (typeof raw.source !== 'string' || raw.source.length === 0 || raw.source.length > 200) throw new P09AdapterFailure('invalid');
  if (typeof raw.destination !== 'string' || raw.destination.length === 0 || raw.destination.length > 200)
    throw new P09AdapterFailure('invalid');
  if (typeof raw.asset !== 'string' || raw.asset.length === 0 || raw.asset.length > 80) throw new P09AdapterFailure('invalid');
  if (amount === null) throw new P09AdapterFailure('invalid');
  return { source: raw.source, destination: raw.destination, amount, asset: raw.asset };
}

function parseMetadata(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) throw new P09AdapterFailure('invalid');
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || key.length === 0 || key.length > 120 || value.length > 800)
      throw new P09AdapterFailure('invalid');
    metadata[key] = value;
  }
  return metadata;
}

function parseTransaction(raw: unknown): FormanceTransaction {
  if (!isRecord(raw)) throw new P09AdapterFailure('invalid');
  if (typeof raw.id !== 'number' || !Number.isInteger(raw.id) || raw.id < 0) throw new P09AdapterFailure('invalid');
  if (!Array.isArray(raw.postings)) throw new P09AdapterFailure('invalid');
  if (raw.reference !== null && raw.reference !== undefined && typeof raw.reference !== 'string')
    throw new P09AdapterFailure('invalid');
  if (typeof raw.timestamp !== 'string' || raw.timestamp.length === 0 || raw.timestamp.length > 60)
    throw new P09AdapterFailure('invalid');
  if (typeof raw.reverted !== 'boolean') throw new P09AdapterFailure('invalid');
  return {
    id: raw.id,
    postings: raw.postings.map(parsePosting),
    reference: typeof raw.reference === 'string' ? raw.reference : null,
    metadata: parseMetadata(raw.metadata),
    timestamp: raw.timestamp,
    reverted: raw.reverted,
  };
}

function parseAccount(raw: unknown, address: string): FormanceAccount {
  if (!isRecord(raw) || raw.address !== address) throw new P09AdapterFailure('invalid');
  const source = raw.effectiveVolumes ?? raw.volumes;
  if (!isRecord(source)) throw new P09AdapterFailure('invalid');
  const volumes: Record<string, FormanceVolume> = {};
  for (const [asset, value] of Object.entries(source)) {
    if (!isRecord(value)) throw new P09AdapterFailure('invalid');
    const input = parseIntAmount(value.input);
    const output = parseIntAmount(value.output);
    if (input === null || output === null) throw new P09AdapterFailure('invalid');
    const balance = typeof value.balance === 'number' && Number.isInteger(value.balance)
      ? value.balance : input - output;
    volumes[asset] = { input, output, balance };
  }
  return { address, volumes };
}

export class FormanceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly ledgerName: string;

  constructor(config: { base_url: string; token: string; ledger: string }) {
    this.baseUrl = config.base_url.replace(/\/+$/, '');
    this.token = config.token;
    this.ledgerName = config.ledger;
  }

  private path(suffix: string): string {
    return `${this.baseUrl}/api/ledger/v2/${encodeURIComponent(this.ledgerName)}${suffix}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async send(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch {
      throw new P09AdapterFailure('unknown');
    }
  }

  private static failure(status: number): P09AdapterFailure {
    if (status === 401 || status === 403) return new P09AdapterFailure('denied', status);
    if (status === 404) return new P09AdapterFailure('not_found', status);
    if (status === 408 || status === 429 || status >= 500) return new P09AdapterFailure('unknown', status);
    // 400/409 cover validation, idempotency hash conflict and reference uniqueness conflict.
    return new P09AdapterFailure('rejected', status);
  }

  private async discard(response: Response, status: number): Promise<never> {
    await response.body?.cancel().catch(() => undefined);
    throw FormanceClient.failure(status);
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new P09AdapterFailure('invalid', response.status);
    }
  }

  async createTransaction(
    request: { idempotencyKey: string; body: FormancePostTransactionBody },
  ): Promise<{ transaction: FormanceTransaction; idempotencyHit: boolean }> {
    const response = await this.send(this.path('/transactions'), {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/json',
        'Idempotency-Key': request.idempotencyKey,
      }),
      body: JSON.stringify(request.body),
    });
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed)) throw new P09AdapterFailure('invalid', response.status);
    return {
      transaction: parseTransaction(parsed.data),
      idempotencyHit: response.headers.get('idempotency-hit') === 'true',
    };
  }

  async getTransaction(id: string | number): Promise<FormanceTransaction> {
    const response = await this.send(this.path(`/transactions/${encodeURIComponent(String(id))}`), {
      method: 'GET', headers: this.headers(),
    });
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed)) throw new P09AdapterFailure('invalid', response.status);
    return parseTransaction(parsed.data);
  }

  async listTransactionsByReference(reference: string): Promise<FormanceTransaction[]> {
    const query = encodeURIComponent(JSON.stringify({ $match: { reference } }));
    const response = await this.send(this.path(`/transactions?query=${query}&pageSize=100`), {
      method: 'GET', headers: this.headers(),
    });
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed) || !isRecord(parsed.cursor) || !Array.isArray(parsed.cursor.data))
      throw new P09AdapterFailure('invalid', response.status);
    return parsed.cursor.data.map(parseTransaction);
  }

  async getAccount(address: string): Promise<FormanceAccount | null> {
    const response = await this.send(this.path(`/accounts/${encodeURIComponent(address)}?expand=effectiveVolumes`), {
      method: 'GET', headers: this.headers(),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!isRecord(parsed)) throw new P09AdapterFailure('invalid', response.status);
    return parseAccount(parsed.data, address);
  }
}
