import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../../packages/core/store.js';
import { migrateP03 } from '../../packages/p03/migrate.js';
import { migrateP04 } from '../../packages/p04/migrate.js';
import type { InvoiceObservation, P03Config, StaffKey } from '../../packages/contracts/p03.js';
import type { ParticipantInput } from '../../packages/contracts/p04.js';
import { P04Coordinator, type P04SourceReader } from '../../packages/p04/coordinator.js';
import {
  ERP_TOKENS, ZAMMAD_ORGS, ZAMMAD_TOKENS, ZAMMAD_USERS,
  ErpFixture, ZammadFixture, baseConfig, credentialSource, staffConfig,
} from '../p03/fixture.js';
import { P03Coordinator } from '../../packages/p03/coordinator.js';

export const P04_LAB = 'lab-p04-copperline';
export const P04_P03_LAB_A = 'lab-p04-org-a';
export const P04_P03_LAB_B = 'lab-p04-org-b';
export const P04_ORG_A = 'org-a';
export const P04_ORG_B = 'org-b';
export const P04_P03_LABS: Record<string, string> = {
  [P04_ORG_A]: P04_P03_LAB_A,
  [P04_ORG_B]: P04_P03_LAB_B,
};
export const P04_COMPANY_A = 'Northbank Studio';
export const P04_COMPANY_B = 'Cinder Works';
export const P04_TIME_ZONE_A = 'America/New_York';
export const P04_TIME_ZONE_B = 'America/Chicago';

export const P04_PARTICIPANT = {
  maya: 'maya-brooks',
  imani: 'imani-reed',
  finch: 'finch-billing',
  northbank: 'northbank-studio',
  cinder: 'cinder-works',
} as const;

export const P04_STAFF = {
  maya: { issuer: 'fixture-idp', subject: 'maya-brooks' },
  imani: { issuer: 'fixture-idp', subject: 'imani-reed' },
  finch: { issuer: 'fixture-idp', subject: 'finch-billing' },
} as const satisfies Record<string, StaffKey>;

export function participantInputs(): ParticipantInput[] {
  return [
    {
      v: '1.0', participant_id: P04_PARTICIPANT.maya, display_name: 'Maya Brooks',
      kind: 'person', role: 'support', employer: 'Copperline Financial Technologies',
      org_id: null, supervisor_participant_id: null, financial_access: 'none',
      time_zone: 'America/Detroit', work_home_ref: 'home-maya-brooks',
    },
    {
      v: '1.0', participant_id: P04_PARTICIPANT.imani, display_name: 'Imani Reed',
      kind: 'person', role: 'finance_lead', employer: 'Copperline Financial Technologies',
      org_id: null, supervisor_participant_id: null, financial_access: 'hold_and_release',
      time_zone: 'Europe/London', work_home_ref: 'home-imani-reed',
    },
    {
      v: '1.0', participant_id: P04_PARTICIPANT.finch, display_name: 'Finch',
      kind: 'non_human_worker', role: 'billing_worker', employer: 'Copperline Financial Technologies',
      org_id: null, supervisor_participant_id: P04_PARTICIPANT.imani,
      financial_access: 'read_only', time_zone: 'Europe/London', work_home_ref: 'home-finch',
    },
    {
      v: '1.0', participant_id: P04_PARTICIPANT.northbank, display_name: 'Northbank Studio',
      kind: 'customer_agent', role: 'customer_agent', employer: 'Northbank Studio',
      org_id: P04_ORG_A, supervisor_participant_id: null, financial_access: 'none',
      time_zone: P04_TIME_ZONE_A, work_home_ref: 'home-northbank-studio',
    },
    {
      v: '1.0', participant_id: P04_PARTICIPANT.cinder, display_name: 'Cinder Works',
      kind: 'customer_agent', role: 'customer_agent', employer: 'Cinder Works',
      org_id: P04_ORG_B, supervisor_participant_id: null, financial_access: 'none',
      time_zone: P04_TIME_ZONE_B, work_home_ref: 'home-cinder-works',
    },
  ];
}

export function utcOffset(offsetMs: number): string {
  return `${new Date(Date.now() + offsetMs).toISOString().slice(0, 23)}000Z`;
}

function staffOrgA() {
  return [
    staffConfig({
      staff: P04_STAFF.maya, role: 'support',
      zammad_user_id: ZAMMAD_USERS.supportA.id, zammad_login: ZAMMAD_USERS.supportA.login,
    }),
    staffConfig({
      staff: P04_STAFF.imani, role: 'finance',
      erp_account: { site_id: P04_ORG_A, erp_user_id: 'fixture-finance' },
    }),
    staffConfig({
      staff: P04_STAFF.finch, role: 'billing',
      erp_account: { site_id: P04_ORG_A, erp_user_id: 'fixture-billing-reader' },
    }),
  ];
}

function staffOrgB() {
  return [
    staffConfig({
      staff: P04_STAFF.maya, role: 'support',
      zammad_user_id: ZAMMAD_USERS.supportB.id, zammad_login: ZAMMAD_USERS.supportB.login,
    }),
    staffConfig({
      staff: P04_STAFF.imani, role: 'finance',
      erp_account: { site_id: P04_ORG_B, erp_user_id: 'fixture-finance-org-b' },
    }),
    staffConfig({
      staff: P04_STAFF.finch, role: 'billing',
      erp_account: { site_id: P04_ORG_B, erp_user_id: 'fixture-billing-reader-org-b' },
    }),
  ];
}

export function p04Credentials(org: 'a' | 'b') {
  if (org === 'a') {
    return credentialSource(
      new Map([[`${P04_STAFF.maya.issuer}\u0000${P04_STAFF.maya.subject}`, ZAMMAD_TOKENS.supportA]]),
      new Map([
        [`${P04_STAFF.imani.issuer}\u0000${P04_STAFF.imani.subject}`, ERP_TOKENS.financeA],
        [`${P04_STAFF.finch.issuer}\u0000${P04_STAFF.finch.subject}`, ERP_TOKENS.billingA],
      ]),
    );
  }
  return credentialSource(
    new Map([[`${P04_STAFF.maya.issuer}\u0000${P04_STAFF.maya.subject}`, ZAMMAD_TOKENS.supportB]]),
    new Map([
      [`${P04_STAFF.imani.issuer}\u0000${P04_STAFF.imani.subject}`, ERP_TOKENS.financeB],
      [`${P04_STAFF.finch.issuer}\u0000${P04_STAFF.finch.subject}`, ERP_TOKENS.billingB],
    ]),
  );
}

function erpOptions(org: 'a' | 'b', timeline: string[]): ConstructorParameters<typeof ErpFixture>[0] {
  if (org === 'a') {
    return {
      siteName: P04_ORG_A, company: P04_COMPANY_A, timeZone: P04_TIME_ZONE_A,
      stateField: 'workflow_state', holdField: 'on_hold',
      eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
      action: 'Approve Hold', releaseAction: 'Release Hold',
      allowedRole: 'Accounts Manager', allowSelfApproval: false,
      financeToken: ERP_TOKENS.financeA, financeUser: 'fixture-finance',
      billingToken: ERP_TOKENS.billingA, billingUser: 'fixture-billing-reader',
      timeline,
    };
  }
  return {
    siteName: P04_ORG_B, company: P04_COMPANY_B, timeZone: P04_TIME_ZONE_B,
    stateField: 'workflow_state', holdField: 'on_hold',
    eligibleState: 'Pending Hold Review', heldState: 'Approved Hold',
    action: 'Approve Hold', releaseAction: 'Release Hold',
    allowedRole: 'Accounts Manager', allowSelfApproval: false,
    financeToken: ERP_TOKENS.financeB, financeUser: 'fixture-finance-org-b',
    billingToken: ERP_TOKENS.billingB, billingUser: 'fixture-billing-reader-org-b',
    timeline,
  };
}

function matchesInvoiceObservation(
  raw: Record<string, unknown>, expected: InvoiceObservation,
): boolean {
  const releaseDate = raw.release_date === null || raw.release_date === ''
    ? null : raw.release_date;
  return raw.name === expected.name &&
    raw.modified === expected.modified_local &&
    raw.modified_by === expected.modified_by &&
    raw.owner === expected.owner &&
    raw.docstatus === expected.docstatus &&
    raw.status === expected.status &&
    raw.workflow_state === expected.workflow_state &&
    raw.on_hold === (expected.on_hold ? 1 : 0) &&
    releaseDate === expected.release_date &&
    raw.hold_comment === expected.hold_comment &&
    raw.supplier === expected.supplier &&
    (raw.bill_no ?? '') === expected.bill_no &&
    raw.grand_total === expected.grand_total &&
    raw.outstanding_amount === expected.outstanding_amount &&
    raw.is_return === (expected.is_return ? 1 : 0) &&
    raw.is_paid === (expected.is_paid ? 1 : 0);
}

// Readback implementations against the existing loopback ERP/Zammad fixtures. They only
// observe through native app API shapes using the read-only Billing and Support credentials.
export function createP04Reader(fixtures: {
  zammad: ZammadFixture; erpA: ErpFixture; erpB: ErpFixture;
}): P04SourceReader {
  const orgs: Record<string, {
    erp: ErpFixture; billingToken: string; zammadOrgId: number;
    supportToken: string; supportUserId: number;
  }> = {
    [P04_ORG_A]: {
      erp: fixtures.erpA, billingToken: ERP_TOKENS.billingA,
      zammadOrgId: ZAMMAD_ORGS.orgA, supportToken: ZAMMAD_TOKENS.supportA,
      supportUserId: ZAMMAD_USERS.supportA.id,
    },
    [P04_ORG_B]: {
      erp: fixtures.erpB, billingToken: ERP_TOKENS.billingB,
      zammadOrgId: ZAMMAD_ORGS.orgB, supportToken: ZAMMAD_TOKENS.supportB,
      supportUserId: ZAMMAD_USERS.supportB.id,
    },
  };
  const payable = ['Unpaid', 'Overdue', 'Partly Paid'];
  return {
    async verifyInvoiceHold({ org_id, held_invoice, keep_invoice, held_after, keep_after }) {
      const source = orgs[org_id];
      if (!source) return { verified: false, detail: 'unknown_org' };
      if (held_after.site_id !== org_id || keep_after.site_id !== org_id ||
        held_after.name !== held_invoice || keep_after.name !== keep_invoice) {
        return { verified: false, detail: 'result_scope_mismatch' };
      }
      const read = async (name: string): Promise<Record<string, unknown> | null> => {
        const res = await fetch(
          `${source.erp.baseUrl}/api/resource/Purchase%20Invoice/${encodeURIComponent(name)}`,
          { headers: { Authorization: `token ${source.billingToken}` } },
        );
        if (!res.ok) return null;
        const payload = await res.json() as { data?: Record<string, unknown> };
        return payload.data ?? null;
      };
      const held = await read(held_invoice);
      const keep = await read(keep_invoice);
      if (!held || !keep) return { verified: false, detail: 'invoice_missing' };
      if (!matchesInvoiceObservation(held, held_after)) {
        return { verified: false, detail: 'held_readback_mismatch' };
      }
      if (!matchesInvoiceObservation(keep, keep_after)) {
        return { verified: false, detail: 'keep_readback_mismatch' };
      }
      const heldOk = held.workflow_state === 'Approved Hold' && held.on_hold === 1 &&
        held.docstatus === 1 && held.is_return === 0 && held.is_paid === 0 &&
        typeof held.outstanding_amount === 'number' && held.outstanding_amount > 0;
      const keepOk = keep.workflow_state !== 'Approved Hold' && keep.on_hold === 0 &&
        keep.docstatus === 1 && keep.is_return === 0 && keep.is_paid === 0 &&
        typeof keep.outstanding_amount === 'number' && keep.outstanding_amount > 0 &&
        payable.includes(String(keep.status));
      if (!heldOk || !keepOk) {
        return { verified: false, detail: 'books_not_matching_hold_result' };
      }
      return { verified: true, detail: 'readback_confirmed' };
    },
    async verifyTicketReply({
      org_id, ticket_id, article_id, created_by_id, body, staff, author_participant_id,
    }) {
      const source = orgs[org_id];
      if (!source) return { verified: false, detail: 'unknown_org' };
      if (author_participant_id !== P04_PARTICIPANT.maya) {
        return { verified: false, detail: 'unknown_author' };
      }
      if (staff.issuer !== P04_STAFF.maya.issuer || staff.subject !== P04_STAFF.maya.subject) {
        return { verified: false, detail: 'author_staff_mismatch' };
      }
      if (created_by_id !== source.supportUserId) {
        return { verified: false, detail: 'reply_actor_mismatch' };
      }
      const ticketRes = await fetch(
        `${fixtures.zammad.baseUrl}/api/v1/tickets/${ticket_id}?expand=true`,
        { headers: { Authorization: `Bearer ${source.supportToken}` } },
      );
      if (!ticketRes.ok) return { verified: false, detail: 'ticket_unavailable' };
      const ticket = await ticketRes.json() as { id?: number; organization_id?: number };
      if (ticket.organization_id !== source.zammadOrgId) {
        return { verified: false, detail: 'ticket_org_mismatch' };
      }
      if (ticket.id !== ticket_id) return { verified: false, detail: 'ticket_mismatch' };
      const articleRes = await fetch(
        `${fixtures.zammad.baseUrl}/api/v1/ticket_articles/${article_id}`,
        { headers: { Authorization: `Bearer ${source.supportToken}` } },
      );
      if (!articleRes.ok) return { verified: false, detail: 'article_unavailable' };
      const article = await articleRes.json() as Record<string, unknown>;
      if (article.id !== article_id || article.ticket_id !== ticket_id) {
        return { verified: false, detail: 'article_scope_mismatch' };
      }
      if (article.created_by_id !== created_by_id ||
        article.created_by_id !== source.supportUserId) {
        return { verified: false, detail: 'reply_actor_mismatch' };
      }
      if (article.sender !== 'Agent' || article.type !== 'note' || article.internal !== false) {
        return { verified: false, detail: 'reply_not_customer_visible_support_note' };
      }
      if (typeof article.body !== 'string' || article.body !== body) {
        return { verified: false, detail: 'reply_body_mismatch' };
      }
      return { verified: true, detail: 'reply_confirmed' };
    },
  };
}

export type P04Stack = {
  zammad: ZammadFixture;
  erpA: ErpFixture;
  erpB: ErpFixture;
  timeline: string[];
  configA: P03Config;
  configB: P03Config;
  p03A: P03Coordinator;
  p03B: P03Coordinator;
  reader: P04SourceReader;
  coordinator: P04Coordinator;
  close(): Promise<void>;
};

export async function startP04Stack(pool: pg.Pool): Promise<P04Stack> {
  const timeline: string[] = [];
  const zammad = new ZammadFixture({ timeline });
  await zammad.start();
  const erpA = new ErpFixture(erpOptions('a', timeline));
  await erpA.start();
  const erpB = new ErpFixture(erpOptions('b', timeline));
  await erpB.start();
  try {
    const configA = baseConfig({
      labId: P04_P03_LAB_A, zammadBaseUrl: zammad.baseUrl, zammadOrgId: ZAMMAD_ORGS.orgA,
      erpBaseUrl: erpA.baseUrl, siteId: P04_ORG_A, company: P04_COMPANY_A,
      timeZone: P04_TIME_ZONE_A, staff: staffOrgA(),
    });
    const configB = baseConfig({
      labId: P04_P03_LAB_B, zammadBaseUrl: zammad.baseUrl, zammadOrgId: ZAMMAD_ORGS.orgB,
      erpBaseUrl: erpB.baseUrl, siteId: P04_ORG_B, company: P04_COMPANY_B,
      timeZone: P04_TIME_ZONE_B, staff: staffOrgB(),
    });
    const p03A = new P03Coordinator({ config: configA, pool, credentials: p04Credentials('a') });
    const p03B = new P03Coordinator({ config: configB, pool, credentials: p04Credentials('b') });
    const reader = createP04Reader({ zammad, erpA, erpB });
    const coordinator = new P04Coordinator({
      pool, labId: P04_LAB, reader, p03LabIdsByOrg: P04_P03_LABS,
    });
    return {
      zammad, erpA, erpB, timeline, configA, configB, p03A, p03B, reader, coordinator,
      async close() {
        await erpB.close();
        await erpA.close();
        await zammad.close();
      },
    };
  } catch (error) {
    await erpB.close();
    await erpA.close();
    await zammad.close();
    throw error;
  }
}

export async function resetP04(pool: pg.Pool): Promise<void> {
  await pool.query(`TRUNCATE p04_work_steps, p04_responsibility_obligations,
    p04_responsibilities, p04_commitments, p04_messages, p04_assignments,
    p04_participants`);
}

export async function seedP04Participants(coordinator: P04Coordinator) {
  const results = [];
  for (const input of participantInputs()) {
    results.push(await coordinator.registerParticipant(input));
  }
  return results;
}

export async function p04Counts(pool: pg.Pool, labId: string) {
  const { rows: [row] } = await pool.query<{
    participants: number; assignments: number; messages: number;
    commitments: number; steps: number;
  }>(`SELECT
    (SELECT count(*)::int FROM p04_participants WHERE lab_id=$1) AS participants,
    (SELECT count(*)::int FROM p04_assignments WHERE lab_id=$1) AS assignments,
    (SELECT count(*)::int FROM p04_messages WHERE lab_id=$1) AS messages,
    (SELECT count(*)::int FROM p04_commitments WHERE lab_id=$1) AS commitments,
    (SELECT count(*)::int FROM p04_work_steps WHERE lab_id=$1) AS steps`, [labId]);
  return row;
}

export async function disposableP04Db<T>(run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const dir = mkdtempSync('/tmp/ares-p04-');
  const data = join(dir, 'pg');
  const pidFile = join(data, 'postmaster.pid');
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const ctl = (...args: string[]) => execFileSync('pg_ctl', ['-D', data, ...args], { env, encoding: 'utf8' });
  const clean = () => {
    if (existsSync(pidFile)) ctl('-m', 'fast', '-w', 'stop');
    if (existsSync(pidFile)) throw new Error('P04 fixture PostgreSQL is still running');
    rmSync(dir, { recursive: true, force: true });
    console.error('P04 fixture PostgreSQL stopped; private socket and scratch cluster removed.');
  };
  process.once('exit', clean);
  let pool: pg.Pool | undefined;
  try {
    execFileSync('initdb', ['-D', data, '-U', 'ares_fixture', '--auth-local=trust',
      '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env });
    ctl('-l', join(dir, 'postgres.log'), '-o', `-c listen_addresses='' -k ${dir} -p 5432`, '-w', 'start');
    const pid = readFileSync(pidFile, 'utf8').split('\n')[0];
    console.error(`P04 fixture PostgreSQL PID ${pid}, socket ${dir}/.s.PGSQL.5432 (no TCP)`);
    pool = new pg.Pool({
      host: dir, port: 5432, user: 'ares_fixture', database: 'postgres',
      password: '', ssl: false, options: '-c search_path=public -c timezone=UTC',
    });
    await migrate(pool);
    await migrateP03(pool);
    await migrateP04(pool);
    return await run(pool);
  } finally {
    try {
      await pool?.end();
    } finally {
      process.off('exit', clean);
      clean();
    }
  }
}
