// Local hosted-identity route fixture (non-inference).
// Models the ARES AuthKit boundary for the P11 account journeys: a Zoltra signup
// or sign-in returns straight to Shift with no invite, allowlist, manual
// enrollment or workspace setup, and ARES binds the verified user to a local
// analyst identity and lab membership. Bindings and revocations persist in the
// core identity_bindings table (migration 21), and every signed session has a
// server-side row in hosted_sessions (migration 22), so a restart keeps the
// same mapping, sign-out revokes that specific session and copied pre-logout
// cookies stop working. Roles, revocations and attribution stay local to ARES.
// No provider network call, no hosted inference and no live login are
// performed here; the WorkOS AuthKit application and callback are BLOCKED on
// deployment credentials and authorization.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type InjectOptions } from 'fastify';
import type { Pool, PoolClient } from 'pg';

export type VerifiedZoltraUser = {
  subject: string;
  email: string;
  email_verified: boolean;
  name?: string;
  givenName?: string;
  familyName?: string;
  /** WorkOS session id, kept only inside the signed server-side cookie for sign-out. */
  sessionId?: string;
};

export type AuthKitProvider = {
  readonly name: string;
  authorize(input: { state: string; redirectUri: string }): string;
  exchange(input: { code: string; redirectUri: string }): Promise<VerifiedZoltraUser>;
};

type IssuedCode = {
  user: VerifiedZoltraUser;
  redirectUri: string;
  expiresAt: number;
  used: boolean;
};

// Local stand-in for the WorkOS AuthKit authorization-code flow. Codes are
// issued in-process; there is no socket, provider request or real credential.
export class FixtureAuthKitProvider implements AuthKitProvider {
  readonly name = 'fixture-authkit';
  private readonly codes = new Map<string, IssuedCode>();
  private readonly nowMs: () => number;

  constructor(options: { nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  issueCode(user: VerifiedZoltraUser, redirectUri: string, ttlMs = 5 * 60_000): string {
    const code = `authcode-${randomUUID()}`;
    this.codes.set(code, {
      user: structuredClone(user), redirectUri, expiresAt: this.nowMs() + ttlMs, used: false,
    });
    return code;
  }

  authorize(input: { state: string; redirectUri: string }): string {
    const query = new URLSearchParams({
      state: input.state, redirect_uri: input.redirectUri, client_id: 'ares-local-fixture',
      response_type: 'code',
    });
    return `https://auth.ares.test/authorize?${query.toString()}`;
  }

  async exchange(input: { code: string; redirectUri: string }): Promise<VerifiedZoltraUser> {
    const item = this.codes.get(input.code);
    if (!item || item.used || item.expiresAt <= this.nowMs() || item.redirectUri !== input.redirectUri) {
      throw new Error('invalid_grant');
    }
    item.used = true;
    return structuredClone(item.user);
  }
}

// Real WorkOS AuthKit authorization-code provider. The browser sees only the
// authorize redirect and then the ARES host-only session cookie; the API key
// and the provider tokens never leave the server.
export class WorkOsAuthKitProvider implements AuthKitProvider {
  readonly name = 'workos-authkit';
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly apiBase: string;

  constructor(options: { clientId: string; clientSecret: string; apiBase?: string }) {
    if (!options.clientId || !options.clientSecret) throw new Error('workos_provider_credentials_required');
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.apiBase = (options.apiBase ?? 'https://api.workos.com').replace(/\/$/, '');
  }

  authorize(input: { state: string; redirectUri: string }): string {
    const url = new URL(`${this.apiBase}/user_management/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('provider', 'authkit');
    url.searchParams.set('state', input.state);
    return url.toString();
  }

  async exchange(input: { code: string; redirectUri: string }): Promise<VerifiedZoltraUser> {
    const response = await fetch(`${this.apiBase}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'authorization_code',
        code: input.code,
      }),
    });
    if (!response.ok) throw new Error('invalid_grant');
    const data = await response.json() as {
      user?: {
        id?: string; email?: string; email_verified?: boolean;
        first_name?: string | null; last_name?: string | null;
      };
      access_token?: string;
    };
    const user = data.user;
    if (!user || typeof user.id !== 'string' || typeof user.email !== 'string') {
      throw new Error('invalid_grant');
    }
    let sessionId: string | undefined;
    if (typeof data.access_token === 'string') {
      const payload = data.access_token.split('.')[1];
      if (payload) {
        try {
          const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sid?: unknown };
          if (typeof claims.sid === 'string' && claims.sid) sessionId = claims.sid;
        } catch { /* The token is only inspected for the server-side sign-out session id. */ }
      }
    }
    const name = [user.first_name, user.last_name].filter((part) => typeof part === 'string' && part.trim())
      .join(' ').trim();
    const givenName = typeof user.first_name === 'string' ? user.first_name.trim() : '';
    const familyName = typeof user.last_name === 'string' ? user.last_name.trim() : '';
    return {
      subject: user.id,
      email: user.email,
      email_verified: user.email_verified === true,
      ...(name ? { name } : {}),
      ...(givenName ? { givenName } : {}),
      ...(familyName ? { familyName } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }
}

export type IdentityRecord = {
  subject: string;
  email: string;
  principalId: string;
  labId: string;
  createdAt: string;
  revokedAt: string | null;
};

export type SessionActor = {
  labId: string; principalId: string; role: 'viewer' | 'operator' | 'owner';
  sessionId?: string;
};

type BindingRow = {
  subject: string;
  email: string;
  principal_id: string;
  lab_id: string;
  created_at: Date;
  revoked_at: Date | null;
};

function bindingRecord(row: BindingRow): IdentityRecord {
  return {
    subject: row.subject,
    email: row.email,
    principalId: row.principal_id,
    labId: row.lab_id,
    createdAt: row.created_at.toISOString(),
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

export type IdentityRouteOptions = {
  pool: Pool;
  provider: AuthKitProvider;
  labId: string;
  redirectUri: string;
  nowMs?: () => number;
  sessionTtlSeconds?: number;
  stateTtlSeconds?: number;
  /** When set, session cookies are HMAC-signed claims that survive restarts. */
  sessionSecret?: string;
  /** Optional WorkOS sign-out URL for the browser after the local cookie is cleared. */
  providerLogoutUrl?: (sessionId: string | null) => string;
  signOutReturnTo?: string;
  /** Called after a verified callback resolves a local identity and before session issuance. */
  onIdentityResolved?: (user: VerifiedZoltraUser, identity: IdentityRecord) => Promise<void> | void;
};

type StateRecord = { returnTo: string; expiresAt: number };
type SessionRecord = { principalId: string; labId: string; expiresAt: number; sessionId?: string };
type SignedSession = { l: string; p: string; k: string; e: number; s?: string };

const STATE_COOKIE = 'ares_auth_state';
const SESSION_COOKIE = 'ares_session';

function signPayload(payload: SignedSession, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = createHmac('sha256', secret).update(`v1.${body}`).digest('base64url');
  return `v1.${body}.${mac}`;
}

function readSignedPayload(token: string, secret: string): SignedSession | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const expected = createHmac('sha256', secret).update(`v1.${parts[1]}`).digest();
  let actual: Buffer;
  try { actual = Buffer.from(parts[2]!, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as SignedSession;
    if (typeof payload.l !== 'string' || typeof payload.p !== 'string' || !Number.isInteger(payload.e)) return null;
    if (typeof payload.k !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(payload.k)) return null;
    if (payload.s !== undefined && typeof payload.s !== 'string') return null;
    return payload;
  } catch { return null; }
}

function hashSubject(subject: string): string {
  return createHash('sha256').update(subject).digest('hex').slice(0, 16);
}

function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string') return '/shift';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/shift';
  if (/[\u0000-\u001f]/.test(value)) return '/shift';
  if (value.startsWith('/auth/')) return '/shift';
  return value;
}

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

function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

const CLEAR_STATE = `${STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

export function createIdentityRoute(options: IdentityRouteOptions) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const sessionTtlSeconds = options.sessionTtlSeconds ?? 28_800;
  const stateTtlSeconds = options.stateTtlSeconds ?? 600;
  const providerName = options.provider.name;
  const sessions = new Map<string, SessionRecord>();
  const states = new Map<string, StateRecord>();
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });

  const nowIso = () => new Date(nowMs()).toISOString();

  async function transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await options.pool.connect();
    let discard = false;
    try {
      await db.query('BEGIN');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      try { await db.query('ROLLBACK'); }
      catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], 'Transaction and rollback failed');
      }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  async function localRole(principalId: string, labId: string): Promise<SessionActor['role'] | null> {
    const { rows: [row] } = await options.pool.query<{ role: SessionActor['role'] }>(
      'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
      [labId, principalId]);
    return row?.role ?? null;
  }

  async function sessionFromCookie(cookieHeader: string | undefined): Promise<{
    labId: string; principalId: string; role: SessionActor['role']; sessionId: string | null;
  } | null> {
    const token = parseCookies(cookieHeader).get(SESSION_COOKIE);
    if (!token) return null;
    let record: SessionRecord | undefined;
    if (options.sessionSecret) {
      const payload = readSignedPayload(token, options.sessionSecret);
      if (!payload) return null;
      if (payload.l !== options.labId) return null;
      if (payload.e * 1000 <= nowMs()) return null;
      // A signed cookie is only a claim: the session row must still be live in
      // this ARES lab's authority store. Revoked, expired or unknown keys fail.
      const { rows: [stored] } = await options.pool.query<{
        revoked_at: Date | null; expires_at: Date; lab_id: string; principal_id: string;
      }>(`
        SELECT revoked_at, expires_at, lab_id, principal_id FROM hosted_sessions
        WHERE session_key=$1 AND lab_id=$2 AND principal_id=$3`,
      [payload.k, options.labId, payload.p]);
      if (!stored || stored.revoked_at || stored.lab_id !== options.labId ||
          stored.principal_id !== payload.p || stored.expires_at.getTime() <= nowMs()) return null;
      record = { principalId: payload.p, labId: payload.l, expiresAt: payload.e * 1000,
        ...(payload.s ? { sessionId: payload.s } : {}) };
    } else {
      record = sessions.get(token);
      if (!record) return null;
      if (record.expiresAt <= nowMs()) {
        sessions.delete(token);
        return null;
      }
      if (record.labId !== options.labId) return null;
    }
    const { rows: [binding] } = await options.pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM identity_bindings WHERE lab_id=$1 AND principal_id=$2',
      [record.labId, record.principalId]);
    if (!binding || binding.revoked_at) return null;
    const role = await localRole(record.principalId, record.labId);
    if (!role) return null;
    return { labId: record.labId, principalId: record.principalId, role,
      sessionId: record.sessionId ?? null };
  }

  async function resolveActor(cookieHeader: string | undefined): Promise<SessionActor | null> {
    const session = await sessionFromCookie(cookieHeader);
    if (!session) return null;
    return {
      labId: session.labId, principalId: session.principalId, role: session.role,
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    };
  }

  type CallbackResult =
    | { ok: true; identity: IdentityRecord }
    | { ok: false; status: number; error: string };

  // A new membership and its binding are written in one transaction. The lab
  // row is locked so a concurrent first callback cannot create a second
  // principal or binding for the same subject.
  async function resolveCallbackIdentity(user: VerifiedZoltraUser): Promise<CallbackResult> {
    return transaction<CallbackResult>(async (db) => {
      await db.query('SELECT id FROM labs WHERE id=$1 FOR UPDATE', [options.labId]);
      const { rows: [existing] } = await db.query<BindingRow>(`
        SELECT subject,email,principal_id,lab_id,created_at,revoked_at
        FROM identity_bindings WHERE subject=$1`, [user.subject]);
      // Refuse a subject already bound to another lab before any email update or
      // session issuance. A subject never crosses labs, even with the same DB.
      if (existing && existing.lab_id !== options.labId) {
        return { ok: false, status: 403, error: 'identity_foreign_lab' };
      }
      if (existing?.revoked_at) return { ok: false, status: 403, error: 'identity_revoked' };
      if (existing) {
        // Returning user. Local ARES membership and role remain authoritative.
        const { rows: [member] } = await db.query<{ role: SessionActor['role'] }>(
          'SELECT role FROM memberships WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
          [existing.lab_id, existing.principal_id]);
        if (!member) return { ok: false, status: 403, error: 'membership_revoked' };
        const { rows: [updated] } = await db.query<BindingRow>(`
          UPDATE identity_bindings SET email=$2 WHERE subject=$1
          RETURNING subject,email,principal_id,lab_id,created_at,revoked_at`,
        [user.subject, user.email]);
        return { ok: true, identity: bindingRecord(updated!) };
      }
      const principalId = `analyst-${hashSubject(user.subject)}`;
      const { rows: [member] } = await db.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM memberships WHERE lab_id=$1 AND principal_id=$2',
        [options.labId, principalId]);
      if (member) {
        return member.revoked_at
          ? { ok: false, status: 403, error: 'identity_revoked' }
          : { ok: false, status: 409, error: 'principal_conflict' };
      }
      const { rowCount: bound } = await db.query(
        'SELECT 1 FROM identity_bindings WHERE lab_id=$1 AND principal_id=$2',
        [options.labId, principalId]);
      if (bound) return { ok: false, status: 409, error: 'principal_conflict' };
      await db.query(
        'INSERT INTO memberships (lab_id, principal_id, role) VALUES ($1,$2,$3)',
        [options.labId, principalId, 'operator']);
      const { rows: [created] } = await db.query<BindingRow>(`
        INSERT INTO identity_bindings(subject,email,principal_id,lab_id,created_at)
        VALUES ($1,$2,$3,$4,$5)
        RETURNING subject,email,principal_id,lab_id,created_at,revoked_at`,
      [user.subject, user.email, principalId, options.labId, nowIso()]);
      return { ok: true, identity: bindingRecord(created!) };
    });
  }

  function fail(reply: FastifyReply, status: number, error: string) {
    return reply.code(status).header('Set-Cookie', CLEAR_STATE).send({ error });
  }

  app.get<{ Querystring: { return_to?: string } }>('/auth/start', async (req, reply) => {
    const returnTo = safeReturnTo(req.query.return_to);
    const state = randomBytes(18).toString('base64url');
    states.set(state, { returnTo, expiresAt: nowMs() + stateTtlSeconds * 1000 });
    const target = options.provider.authorize({ state, redirectUri: options.redirectUri });
    return reply
      .code(302)
      .header('Set-Cookie', cookie(STATE_COOKIE, state, stateTtlSeconds))
      .header('Location', target)
      .header('Cache-Control', 'no-store')
      .send();
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/auth/callback', async (req, reply) => {
      const cookies = parseCookies(req.headers.cookie);
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const stateRecord = state ? states.get(state) : undefined;
      if (req.query.error || !state || !code || cookies.get(STATE_COOKIE) !== state ||
          !stateRecord || stateRecord.expiresAt <= nowMs()) {
        return fail(reply, 400, 'invalid_callback');
      }
      states.delete(state);
      let user: VerifiedZoltraUser;
      try {
        user = await options.provider.exchange({ code, redirectUri: options.redirectUri });
      } catch {
        return fail(reply, 401, 'invalid_callback');
      }
      if (typeof user.subject !== 'string' || !user.subject || typeof user.email !== 'string' || !user.email) {
        return fail(reply, 401, 'invalid_callback');
      }
      if (user.email_verified !== true) return fail(reply, 403, 'email_unverified');

      const resolved = await resolveCallbackIdentity(user);
      if (!resolved.ok) return fail(reply, resolved.status, resolved.error);
      const identity = resolved.identity;
      if (options.onIdentityResolved) {
        try {
          await options.onIdentityResolved(user, identity);
        } catch {
          return fail(reply, 500, 'identity_profile_failed');
        }
      }

      // The browser receives only an opaque host-only session cookie. The
      // provider code is consumed and no provider token or claim is exposed.
      let token: string;
      if (options.sessionSecret) {
        const expiresSec = Math.floor((nowMs() + sessionTtlSeconds * 1000) / 1000);
        const sessionKey = randomBytes(24).toString('base64url');
        try {
          await options.pool.query(`
            INSERT INTO hosted_sessions(session_key,lab_id,principal_id,provider_session_id,created_at,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6)`,
          [sessionKey, identity.labId, identity.principalId, user.sessionId ?? null,
            nowIso(), new Date(expiresSec * 1000).toISOString()]);
        } catch {
          return fail(reply, 500, 'session_store_failed');
        }
        token = signPayload({
          l: identity.labId, p: identity.principalId, k: sessionKey, e: expiresSec,
          ...(user.sessionId ? { s: user.sessionId } : {}),
        }, options.sessionSecret);
      } else {
        token = randomBytes(32).toString('base64url');
        sessions.set(token, {
          principalId: identity.principalId, labId: identity.labId,
          expiresAt: nowMs() + sessionTtlSeconds * 1000,
          ...(user.sessionId ? { sessionId: user.sessionId } : {}),
        });
      }
      return reply
        .code(303)
        .header('Set-Cookie', [
          cookie(SESSION_COOKIE, token, sessionTtlSeconds), CLEAR_STATE,
        ])
        .header('Location', stateRecord.returnTo)
        .header('Cache-Control', 'no-store')
        .send();
    });

  app.get('/api/v1/session', async (req, reply) => {
    const actor = await resolveActor(req.headers.cookie);
    if (!actor) return reply.code(401).header('Cache-Control', 'no-store').send({ error: 'no_session' });
    return reply.code(200).header('Cache-Control', 'no-store').send({
      v: '1.0', lab_id: actor.labId, principal_id: actor.principalId, role: actor.role,
    });
  });

  // Revoke only the specific session named by this cookie. A copied
  // pre-logout cookie names the same server-side row, so it stops working
  // here without affecting any other live session of the same member.
  async function revokeSessionToken(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    if (options.sessionSecret) {
      const payload = readSignedPayload(token, options.sessionSecret);
      if (!payload) return null;
      if (payload.l === options.labId) {
        await options.pool.query(`
          UPDATE hosted_sessions SET revoked_at = COALESCE(revoked_at, $4)
          WHERE session_key=$1 AND lab_id=$2 AND principal_id=$3 AND revoked_at IS NULL`,
        [payload.k, options.labId, payload.p, nowIso()]);
      }
      return payload.s ?? null;
    }
    const record = sessions.get(token);
    sessions.delete(token);
    return record?.sessionId ?? null;
  }

  app.post('/auth/sign-out', async (req, reply) => {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    await revokeSessionToken(token);
    return reply.code(303)
      .header('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`)
      .header('Location', '/explore')
      .header('Cache-Control', 'no-store')
      .send();
  });

  app.get('/auth/logout', async (req, reply) => {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    const sessionId = token ? await revokeSessionToken(token) : null;
    const target = options.providerLogoutUrl?.(sessionId) ?? options.signOutReturnTo ?? '/explore';
    return reply.code(303)
      .header('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`)
      .header('Location', target)
      .header('Cache-Control', 'no-store')
      .send();
  });

  // Local ARES revocation boundary. Revoking the local membership stamps the
  // row (keeping it for ownership and audit attribution), denies the live
  // session and blocks re-login for that identity. Every membership check
  // ignores revoked rows. Repeat login never restores a revoked member and
  // never grants another lab.
  async function revokeLocalMembership(principalId: string): Promise<void> {
    const now = nowIso();
    await transaction(async (db) => {
      await db.query(
        'UPDATE memberships SET revoked_at = COALESCE(revoked_at, $3) WHERE lab_id=$1 AND principal_id=$2',
        [options.labId, principalId, now]);
      await db.query(
        'UPDATE identity_bindings SET revoked_at = COALESCE(revoked_at, $3) WHERE lab_id=$1 AND principal_id=$2',
        [options.labId, principalId, now]);
      await db.query(
        'UPDATE hosted_sessions SET revoked_at = COALESCE(revoked_at, $3) WHERE lab_id=$1 AND principal_id=$2 AND revoked_at IS NULL',
        [options.labId, principalId, now]);
    });
  }

  // Fixture seam: pre-bind a verified subject to an existing local ARES member
  // without changing that member's local role.
  async function seedLocalIdentity(
    subject: string, email: string, principalId: string,
  ): Promise<IdentityRecord> {
    const { rows: [binding] } = await options.pool.query<BindingRow>(`
      INSERT INTO identity_bindings(subject,email,principal_id,lab_id,created_at)
      VALUES ($1,$2,$3,$4,$5)
      RETURNING subject,email,principal_id,lab_id,created_at,revoked_at`,
    [subject, email, principalId, options.labId, nowIso()]);
    return bindingRecord(binding!);
  }

  async function identities(): Promise<IdentityRecord[]> {
    const { rows } = await options.pool.query<BindingRow>(`
      SELECT subject,email,principal_id,lab_id,created_at,revoked_at
      FROM identity_bindings ORDER BY created_at, subject`);
    return rows.map(bindingRecord);
  }

  return {
    providerName,
    app,
    inject: (options: string | InjectOptions) => app.inject(options),
    resolveActor,
    revokeLocalMembership,
    seedLocalIdentity,
    identities,
    close: () => app.close(),
  };
}
