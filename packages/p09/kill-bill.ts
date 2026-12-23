import { P09AdapterFailure } from './errors.js';

// Loopback/private-lab client for Kill Bill 0.24.22 (profile: accounts, invoices, payments).
// API shapes relied on (see docs/local-p09.md):
//   GET  /1.0/kb/accounts?externalKey=<key>          -> 200 Account or 404
//   POST /1.0/kb/accounts                             -> 201 + Location /1.0/kb/accounts/{accountId}
//   GET  /1.0/kb/invoices/{invoiceId}?includeInvoiceComponents=true -> 200 Invoice
//   GET  /1.0/kb/accounts/{accountId}/payments?withAttempts=true&withPluginInfo=true -> 200 Payment[]
//   GET  /1.0/kb/payments/{paymentId}?withPluginInfo=true&withAttempts=true -> 200 Payment
//   POST /1.0/kb/accounts/{accountId}/payments?pluginProperty=key%3Dvalue -> 201 + Location /1.0/kb/payments/{paymentId}
// Authentication headers: X-Killbill-ApiKey, X-Killbill-ApiSecret. Writes carry X-Killbill-CreatedBy.
// A 201 response is acknowledgement only; callers must read the payment lineage back.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type KillBillAccount = {
  accountId: string;
  externalKey: string;
  currency: string;
  name?: string | null;
  paymentMethodId?: string | null;
};

export type KillBillInvoice = {
  invoiceId: string;
  accountId: string;
  invoiceNumber?: string | null;
  amount: number;
  currency: string;
  status?: string | null;
  balance?: number | null;
};

export type KillBillTransaction = {
  transactionId: string;
  transactionExternalKey?: string | null;
  paymentId: string;
  transactionType: string;
  amount: number;
  currency: string;
  status: string;
  processedAmount?: number | null;
  processedCurrency?: string | null;
  gatewayErrorCode?: string | null;
  gatewayErrorMsg?: string | null;
};

export type KillBillPayment = {
  paymentId: string;
  accountId: string;
  paymentExternalKey?: string | null;
  currency?: string | null;
  transactions: KillBillTransaction[];
};

export class KillBillClient {
  private readonly baseUrl: string;

  constructor(private readonly config: {
    base_url: string; api_key: string; api_secret: string; created_by: string;
  }) {
    this.baseUrl = config.base_url.replace(/\/+$/, '');
  }

  private headers(createdBy?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Killbill-ApiKey': this.config.api_key,
      'X-Killbill-ApiSecret': this.config.api_secret,
    };
    if (createdBy) headers['X-Killbill-CreatedBy'] = createdBy;
    return headers;
  }

  private async send(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${path}`, init);
    } catch {
      throw new P09AdapterFailure('unknown');
    }
  }

  private static failure(status: number): P09AdapterFailure {
    if (status === 401 || status === 403) return new P09AdapterFailure('denied', status);
    if (status === 404) return new P09AdapterFailure('not_found', status);
    if (status === 408 || status === 429 || status >= 500) return new P09AdapterFailure('unknown', status);
    return new P09AdapterFailure('rejected', status);
  }

  private static parseAccount(raw: unknown): KillBillAccount {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new P09AdapterFailure('invalid');
    const item = raw as Record<string, unknown>;
    if (typeof item.accountId !== 'string' || !UUID.test(item.accountId)) throw new P09AdapterFailure('invalid');
    if (typeof item.externalKey !== 'string' || item.externalKey.length === 0 || item.externalKey.length > 80)
      throw new P09AdapterFailure('invalid');
    if (typeof item.currency !== 'string' || item.currency.length !== 3) throw new P09AdapterFailure('invalid');
    return {
      accountId: item.accountId,
      externalKey: item.externalKey,
      currency: item.currency,
      name: typeof item.name === 'string' ? item.name : null,
      paymentMethodId: typeof item.paymentMethodId === 'string' || item.paymentMethodId === null
        ? item.paymentMethodId ?? null : null,
    };
  }

  private static parseInvoice(raw: unknown): KillBillInvoice {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new P09AdapterFailure('invalid');
    const item = raw as Record<string, unknown>;
    if (typeof item.invoiceId !== 'string' || !UUID.test(item.invoiceId)) throw new P09AdapterFailure('invalid');
    if (typeof item.accountId !== 'string' || !UUID.test(item.accountId)) throw new P09AdapterFailure('invalid');
    if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0)
      throw new P09AdapterFailure('invalid');
    if (typeof item.currency !== 'string' || item.currency.length !== 3) throw new P09AdapterFailure('invalid');
    return {
      invoiceId: item.invoiceId,
      accountId: item.accountId,
      invoiceNumber: typeof item.invoiceNumber === 'string' ? item.invoiceNumber : null,
      amount: item.amount,
      currency: item.currency,
      status: typeof item.status === 'string' ? item.status : null,
      balance: typeof item.balance === 'number' && Number.isFinite(item.balance) ? item.balance : null,
    };
  }

  private static parseTransaction(raw: unknown): KillBillTransaction {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new P09AdapterFailure('invalid');
    const item = raw as Record<string, unknown>;
    if (typeof item.transactionId !== 'string' || !UUID.test(item.transactionId)) throw new P09AdapterFailure('invalid');
    if (typeof item.paymentId !== 'string' || !UUID.test(item.paymentId)) throw new P09AdapterFailure('invalid');
    if (typeof item.transactionType !== 'string' || typeof item.status !== 'string') throw new P09AdapterFailure('invalid');
    if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0)
      throw new P09AdapterFailure('invalid');
    if (typeof item.currency !== 'string' || item.currency.length !== 3) throw new P09AdapterFailure('invalid');
    return {
      transactionId: item.transactionId,
      transactionExternalKey: typeof item.transactionExternalKey === 'string' ? item.transactionExternalKey : null,
      paymentId: item.paymentId,
      transactionType: item.transactionType,
      amount: item.amount,
      currency: item.currency,
      status: item.status,
      processedAmount: typeof item.processedAmount === 'number' && Number.isFinite(item.processedAmount)
        ? item.processedAmount : null,
      processedCurrency: typeof item.processedCurrency === 'string' ? item.processedCurrency : null,
      gatewayErrorCode: typeof item.gatewayErrorCode === 'string' ? item.gatewayErrorCode : null,
      gatewayErrorMsg: typeof item.gatewayErrorMsg === 'string' ? item.gatewayErrorMsg : null,
    };
  }

  private static parsePayment(raw: unknown): KillBillPayment {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new P09AdapterFailure('invalid');
    const item = raw as Record<string, unknown>;
    if (typeof item.paymentId !== 'string' || !UUID.test(item.paymentId)) throw new P09AdapterFailure('invalid');
    if (typeof item.accountId !== 'string' || !UUID.test(item.accountId)) throw new P09AdapterFailure('invalid');
    if (!Array.isArray(item.transactions)) throw new P09AdapterFailure('invalid');
    return {
      paymentId: item.paymentId,
      accountId: item.accountId,
      paymentExternalKey: typeof item.paymentExternalKey === 'string' ? item.paymentExternalKey : null,
      currency: typeof item.currency === 'string' ? item.currency : null,
      transactions: item.transactions.map(KillBillClient.parseTransaction),
    };
  }

  private async json(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new P09AdapterFailure('invalid', response.status);
    }
  }

  private async discard(response: Response, status: number): Promise<never> {
    await response.body?.cancel().catch(() => undefined);
    throw KillBillClient.failure(status);
  }

  async getAccountByExternalKey(externalKey: string): Promise<KillBillAccount | null> {
    const response = await this.send(
      `/1.0/kb/accounts?externalKey=${encodeURIComponent(externalKey)}`,
      { method: 'GET', headers: this.headers() },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    // Documented shape is one Account object; tolerate a one-element list without inventing a second account.
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return null;
      if (parsed.length > 1) throw new P09AdapterFailure('invalid', response.status);
      return KillBillClient.parseAccount(parsed[0]);
    }
    return KillBillClient.parseAccount(parsed);
  }

  async getAccount(accountId: string): Promise<KillBillAccount> {
    const response = await this.send(`/1.0/kb/accounts/${encodeURIComponent(accountId)}`, {
      method: 'GET', headers: this.headers(),
    });
    if (!response.ok) return this.discard(response, response.status);
    return KillBillClient.parseAccount(await this.json(response));
  }

  async createAccount(input: {
    name: string; externalKey: string; currency: string; timeZone?: string;
  }): Promise<{ accountId: string }> {
    const response = await this.send('/1.0/kb/accounts', {
      method: 'POST',
      headers: { ...this.headers(this.config.created_by), 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) return this.discard(response, response.status);
    await response.body?.cancel().catch(() => undefined);
    const accountId = this.locationId(response.headers.get('location'), 'accounts');
    if (!accountId) throw new P09AdapterFailure('invalid', response.status);
    return { accountId };
  }

  async getInvoice(invoiceId: string): Promise<KillBillInvoice> {
    const response = await this.send(
      `/1.0/kb/invoices/${encodeURIComponent(invoiceId)}?includeInvoiceComponents=true`,
      { method: 'GET', headers: this.headers() },
    );
    if (!response.ok) return this.discard(response, response.status);
    return KillBillClient.parseInvoice(await this.json(response));
  }

  async listAccountPayments(accountId: string): Promise<KillBillPayment[]> {
    const response = await this.send(
      `/1.0/kb/accounts/${encodeURIComponent(accountId)}/payments?withAttempts=true&withPluginInfo=true`,
      { method: 'GET', headers: this.headers() },
    );
    if (!response.ok) return this.discard(response, response.status);
    const parsed = await this.json(response);
    if (!Array.isArray(parsed)) throw new P09AdapterFailure('invalid', response.status);
    return parsed.map(KillBillClient.parsePayment);
  }

  async getPayment(paymentId: string): Promise<KillBillPayment> {
    const response = await this.send(
      `/1.0/kb/payments/${encodeURIComponent(paymentId)}?withPluginInfo=true&withAttempts=true`,
      { method: 'GET', headers: this.headers() },
    );
    if (!response.ok) return this.discard(response, response.status);
    return KillBillClient.parsePayment(await this.json(response));
  }

  async triggerPayment(
    accountId: string,
    input: {
      amount: number; currency: string; transactionType: 'PURCHASE'; transactionExternalKey: string;
    },
    pluginProperties: Array<[string, string]>,
    createdBy: string,
  ): Promise<{ paymentId: string | null }> {
    const query = new URLSearchParams();
    for (const [key, value] of pluginProperties) query.append('pluginProperty', `${key}=${value}`);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const response = await this.send(
      `/1.0/kb/accounts/${encodeURIComponent(accountId)}/payments${suffix}`,
      {
        method: 'POST',
        headers: { ...this.headers(createdBy), 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!response.ok) return this.discard(response, response.status);
    await response.body?.cancel().catch(() => undefined);
    // Location carries the paymentId. A missing/invalid Location is recovered by lineage readback.
    return { paymentId: this.locationId(response.headers.get('location'), 'payments') };
  }

  private locationId(header: string | null, segment: 'accounts' | 'payments'): string | null {
    if (!header) return null;
    let path = header;
    try {
      path = new URL(header, 'http://127.0.0.1').pathname;
    } catch {
      return null;
    }
    const parts = path.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    const marker = parts[parts.length - 2];
    if (!last || marker !== segment || !UUID.test(last)) return null;
    return last;
  }
}
