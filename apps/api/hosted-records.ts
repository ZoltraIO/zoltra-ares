// Hosted record projections and cursor helpers.

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && !cookies.has(name)) cookies.set(name, value);
  }
  return cookies;
}

export type ObserveJoinRow = {
  ref: string; record: Record<string, unknown>; received_at: Date;
  org_id: string; source: string; native_invoice_id: string;
};

export function observeRow(row: ObserveJoinRow) {
  return {
    ...row.record,
    ref: row.ref,
    org_id: row.org_id,
    source: row.source,
    native_invoice_id: row.native_invoice_id,
    received_at: row.received_at.toISOString(),
  };
}

// The recorded console rule (apps/web-hosted/console.js:833-841): a missing or
// unreadable source record is unknown (null), never live. Any readable record
// with record_kind simulated_episode_source is simulated; any other readable
// record is live.
export function simulatedSourceRecord(record: unknown): boolean | null {
  return record ? (record as { record_kind?: unknown }).record_kind === 'simulated_episode_source' : null;
}

export function validViewFilters(value: unknown): value is Record<string, string | number | boolean | null | string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 12) return false;
  for (const [key, item] of entries) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) return false;
    if (typeof item === 'string') {
      if ([...item].length > 120) return false;
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) return false;
    } else if (typeof item === 'boolean' || item === null) {
      // primitive filter values only
    } else if (Array.isArray(item)) {
      if (item.length > 20 || item.some((entry) => typeof entry !== 'string' || [...entry].length > 120)) return false;
    } else {
      return false;
    }
  }
  return true;
}

type ChangeCursor = { t: string; c: string; r: number };

export function encodeCursor(row: { recorded_at: Date; case_id: string; revision: number }): string {
  return Buffer.from(JSON.stringify({ t: row.recorded_at.toISOString(), c: row.case_id, r: row.revision } satisfies ChangeCursor), 'utf8')
    .toString('base64url');
}

export function decodeCursor(value: unknown): ChangeCursor | null {
  if (typeof value !== 'string' || !value || value.length > 400) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<ChangeCursor>;
    if (typeof parsed.t !== 'string' || !Number.isFinite(Date.parse(parsed.t)) || typeof parsed.c !== 'string' ||
        !Number.isInteger(parsed.r)) return null;
    return parsed as ChangeCursor;
  } catch { return null; }
}
