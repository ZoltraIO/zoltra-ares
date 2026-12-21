import { Value } from '@sinclair/typebox/value';
import { P03Config, type StaffConfig, type StaffKey } from '../contracts/p03.js';
import { P03Error } from './errors.js';
import { isP03Time, validTimeZone } from './time.js';

export const PINNED_PINS = {
  zammad: '7.3.1',
  erpnext: 'v16.64.0',
  frappe: 'v16.66.0',
} as const;

export function staffKeyId(staff: StaffKey): string {
  return `${staff.issuer}\u0000${staff.subject}`;
}

export function sameStaff(a: StaffKey, b: StaffKey): boolean {
  return a.issuer === b.issuer && a.subject === b.subject;
}

function validBaseUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== '/' && url.pathname !== '') return false;
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return false;
  }
  return true;
}

function invalid(): never {
  throw new P03Error(422, 'invalid_config');
}

// Runtime-only native facts must arrive as an explicit, verified configuration.
export function parseConfig(input: unknown): P03Config {
  if (!Value.Check(P03Config, input)) invalid();
  const config = input as P03Config;
  if (!isP03Time(config.runtime_verification.verified_at) || !config.runtime_verification.evidence_ref) invalid();
  if (!validBaseUrl(config.zammad.base_url) || !validBaseUrl(config.erp_site.base_url)) invalid();
  if (!validTimeZone(config.erp_site.time_zone)) invalid();
  if (config.workflow.site_id !== config.erp_site.site_id) invalid();
  if (config.workflow.eligible_state === config.workflow.held_state) invalid();
  if (config.workflow.release_action === config.workflow.action) invalid();
  if (new Set(config.workflow.payable_statuses).size !== config.workflow.payable_statuses.length) invalid();
  if (config.pins.zammad !== PINNED_PINS.zammad ||
    config.pins.erpnext !== PINNED_PINS.erpnext ||
    config.pins.frappe !== PINNED_PINS.frappe) invalid();

  const roles = new Map<string, StaffConfig>();
  const staffKeys = new Set<string>();
  const zammadIds = new Set<number>();
  const zammadLogins = new Set<string>();
  const erpIds = new Set<string>();
  for (const entry of config.staff) {
    if (staffKeys.has(staffKeyId(entry.staff))) invalid();
    staffKeys.add(staffKeyId(entry.staff));
    if (roles.has(entry.role)) invalid();
    roles.set(entry.role, entry);
    if (entry.zammad_user_id !== undefined) {
      if (zammadIds.has(entry.zammad_user_id)) invalid();
      zammadIds.add(entry.zammad_user_id);
    }
    if (entry.zammad_login !== undefined) {
      if (zammadLogins.has(entry.zammad_login)) invalid();
      zammadLogins.add(entry.zammad_login);
    }
    if ((entry.zammad_user_id === undefined) !== (entry.zammad_login === undefined)) invalid();
    if (entry.erp_account) {
      if (entry.erp_account.site_id !== config.erp_site.site_id) invalid();
      if (erpIds.has(entry.erp_account.erp_user_id)) invalid();
      erpIds.add(entry.erp_account.erp_user_id);
    }
  }
  const support = roles.get('support');
  const finance = roles.get('finance');
  const billing = roles.get('billing');
  if (!support || !finance || !billing) invalid();
  if (support.zammad_user_id === undefined || support.zammad_login === undefined) invalid();
  if (support.erp_account) invalid();
  if (!finance.erp_account || !billing.erp_account) invalid();
  return config;
}

export function configStaff(config: P03Config, role: StaffConfig['role']): StaffConfig {
  const entry = config.staff.find((candidate) => candidate.role === role);
  if (!entry) throw new P03Error(422, 'invalid_config');
  return entry;
}
