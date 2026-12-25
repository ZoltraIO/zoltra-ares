import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  InvoiceObservation as InvoiceObservationSchema,
  type InvoiceObservation, type P03Config,
} from '../contracts/p03.js';
import { AdapterFailure } from './errors.js';
import { naiveLocalToUtc, nowUtc } from './time.js';

const RawInvoice = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 140 }),
  company: Type.String({ minLength: 1, maxLength: 200 }),
  supplier: Type.String({ minLength: 1, maxLength: 140 }),
  bill_no: Type.Union([Type.String({ maxLength: 140 }), Type.Null()]),
  modified: Type.String({ minLength: 1, maxLength: 40 }),
  modified_by: Type.String({ minLength: 1, maxLength: 200 }),
  owner: Type.String({ minLength: 1, maxLength: 200 }),
  docstatus: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)]),
  status: Type.String({ minLength: 1, maxLength: 60 }),
  on_hold: Type.Union([Type.Literal(0), Type.Literal(1)]),
  // Frappe's resource serializer omits unset optional date/text fields instead of returning null.
  release_date: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
  hold_comment: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
  grand_total: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  outstanding_amount: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  is_return: Type.Union([Type.Literal(0), Type.Literal(1)]),
  is_paid: Type.Union([Type.Literal(0), Type.Literal(1)]),
});

const DataEnvelope = Type.Object({ data: Type.Unknown() });
const MessageEnvelope = Type.Object({ message: Type.String({ minLength: 1, maxLength: 200 }) });

function failureFromStatus(status: number): AdapterFailure {
  if (status === 401 || status === 403) return new AdapterFailure('denied', status);
  if (status === 408 || status === 429 || status >= 500) return new AdapterFailure('unknown', status);
  return new AdapterFailure('rejected', status);
}

export type InvoiceSiteContext = {
  site: P03Config['erp_site'];
  workflow: P03Config['workflow'];
};

export class FrappeClient {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private headers(credential: string): Record<string, string> {
    return { Authorization: `token ${credential}`, Accept: 'application/json' };
  }

  private async get(path: string, credential: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'GET', headers: this.headers(credential),
      });
    } catch {
      throw new AdapterFailure('unknown');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw failureFromStatus(response.status);
    }
    try {
      const json: unknown = await response.json();
      return json;
    } catch {
      throw new AdapterFailure('invalid', response.status);
    }
  }

  async loggedUser(credential: string): Promise<string> {
    const json = await this.get('/api/method/frappe.auth.get_logged_user', credential);
    if (!Value.Check(MessageEnvelope, json)) throw new AdapterFailure('invalid');
    return json.message;
  }

  async purchaseInvoice(credential: string, name: string, context: InvoiceSiteContext): Promise<InvoiceObservation> {
    const json = await this.get(`/api/resource/Purchase%20Invoice/${encodeURIComponent(name)}`, credential);
    if (!Value.Check(DataEnvelope, json) || !Value.Check(RawInvoice, json.data)) {
      throw new AdapterFailure('invalid');
    }
    const raw = json.data;
    const record = raw as unknown as Record<string, unknown>;
    if ('doctype' in record && record.doctype !== 'Purchase Invoice') throw new AdapterFailure('invalid');
    if (raw.name !== name || raw.company !== context.site.company) throw new AdapterFailure('invalid');
    const state = record[context.workflow.state_field];
    if (typeof state !== 'string' || !state || state.length > 120) throw new AdapterFailure('invalid');
    let modifiedAt: string;
    try {
      modifiedAt = naiveLocalToUtc(raw.modified, context.site.time_zone);
    } catch {
      throw new AdapterFailure('invalid');
    }
    const releaseDate = raw.release_date == null || raw.release_date === '' ? null : raw.release_date;
    const currency = record.currency;
    const outstandingCurrency = record.party_account_currency;
    const observation: InvoiceObservation = {
      site_id: context.site.site_id,
      name: raw.name,
      modified_local: raw.modified,
      time_zone: context.site.time_zone,
      modified_at: modifiedAt,
      modified_by: raw.modified_by,
      owner: raw.owner,
      docstatus: raw.docstatus,
      status: raw.status,
      workflow_state: state,
      on_hold: raw.on_hold === 1,
      release_date: releaseDate,
      hold_comment: raw.hold_comment ?? null,
      supplier: raw.supplier,
      bill_no: raw.bill_no ?? '',
      grand_total: raw.grand_total,
      outstanding_amount: raw.outstanding_amount,
      ...(typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
      ...(typeof outstandingCurrency === 'string' && /^[A-Z]{3}$/.test(outstandingCurrency)
        ? { outstanding_currency: outstandingCurrency } : {}),
      is_return: raw.is_return === 1,
      is_paid: raw.is_paid === 1,
      observed_at: nowUtc(),
    };
    if (!Value.Check(InvoiceObservationSchema, observation)) {
      throw new AdapterFailure('invalid');
    }
    return observation;
  }

  // Native workflow transition method: apply_workflow(doc, action); doc is loaded by doctype + name.
  async applyWorkflow(credential: string, invoiceName: string, action: string): Promise<void> {
    const body = new URLSearchParams({
      doc: JSON.stringify({ doctype: 'Purchase Invoice', name: invoiceName }),
      action,
    }).toString();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/method/frappe.model.workflow.apply_workflow`, {
        method: 'POST',
        headers: {
          ...this.headers(credential),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
    } catch {
      throw new AdapterFailure('unknown');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw failureFromStatus(response.status);
    }
    try {
      const json: unknown = await response.json();
      if (json === null || typeof json !== 'object' || Array.isArray(json)) {
        throw new AdapterFailure('unknown', response.status);
      }
    } catch (error) {
      if (error instanceof AdapterFailure) throw error;
      throw new AdapterFailure('unknown', response.status);
    }
  }
}
