// Hosted member label resolution and identity display helpers.
import type { Pool } from 'pg';
import type { SessionActor, VerifiedZoltraUser } from './identity-route.js';

// WorkOS AuthKit logout ends the shared WorkOS session and returns the browser
// to the ARES frozen explorer. The matching logout URI is registered on the
// ARES AuthKit application; without it WorkOS falls back to its own default.
export function workosLogoutTarget(publicOrigin: string, sessionId: string | null): string {
  const returnTo = `${publicOrigin.replace(/\/+$/, '')}/explore`;
  if (!sessionId) return returnTo;
  const url = new URL('https://api.workos.com/user_management/sessions/logout');
  url.searchParams.set('session_id', sessionId);
  url.searchParams.set('return_to', returnTo);
  return url.toString();
}

export type ProfileRow = {
  principal_id: string;
  given_name: string | null;
  family_name: string | null;
  display_name: string | null;
};

type LabelSource = 'profile' | 'fallback';
export type ResolvedMemberLabel = { label: string; source: LabelSource };

export type HostedRole = SessionActor['role'];

function cleanProfileNamePart(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed || /@/.test(trimmed) || /^user_/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return '';
  return [...trimmed].slice(0, 60).join('');
}

export function defaultDisplayName(givenName: string | null | undefined, familyName: string | null | undefined, principalId: string): string {
  const given = cleanProfileNamePart(givenName);
  const family = cleanProfileNamePart(familyName);
  if (given && family) return `${given} ${[...family][0]!.toUpperCase()}`;
  if (given) return given;
  if (family) return family;
  const suffix = principalId.replace(/^analyst-/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase();
  return suffix ? `Analyst ${suffix}` : 'Analyst';
}

export function fallbackMemberLabel(principalId: string): string {
  if (principalId === 'admin') return 'Lab owner';
  if (principalId === 'analyst') return 'Analyst';
  if (principalId === 'viewer') return 'Viewer';
  return defaultDisplayName(null, null, principalId);
}

// Resolve the visible label and where it came from in one place, so provenance
// is never guessed by comparing label text. A label from a saved display name
// or saved given/family name is "profile"; a generated stand-in for a member
// with no usable saved name, or an id with no membership, is "fallback".
export function resolvedProfileLabel(principalId: string, row: ProfileRow | undefined): ResolvedMemberLabel {
  if (!row) return { label: fallbackMemberLabel(principalId), source: 'fallback' };
  if (row.display_name) return { label: row.display_name, source: 'profile' };
  const hasSavedName = Boolean(cleanProfileNamePart(row.given_name) || cleanProfileNamePart(row.family_name));
  return {
    label: defaultDisplayName(row.given_name, row.family_name, principalId),
    source: hasSavedName ? 'profile' : 'fallback',
  };
}

export function profileLabel(principalId: string, row: ProfileRow | undefined): string {
  return resolvedProfileLabel(principalId, row).label;
}

export function namesFromUser(user: VerifiedZoltraUser): { given: string | null; family: string | null } {
  const safe = (value: unknown) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!trimmed || /@/.test(trimmed) || /^user_/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return null;
    return [...trimmed].slice(0, 120).join('');
  };
  const direct = { given: safe(user.givenName), family: safe(user.familyName) };
  if (direct.given || direct.family) return direct;
  if (typeof user.name === 'string' && user.name.trim()) {
    const parts = user.name.trim().split(/\s+/);
    if (parts.length === 1) return { given: safe(parts[0]), family: null };
    return { given: safe(parts.slice(0, -1).join(' ')), family: safe(parts.at(-1)) };
  }
  return { given: null, family: null };
}

export function validDisplayName(value: string): boolean {
  if ([...value].length < 1 || [...value].length > 80) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (/@/.test(value)) return false; // rejects email-like values and WorkOS user IDs containing no @ too below
  if (/^user_/i.test(value)) return false;
  if (/^https?:\/\//i.test(value) || /^www\./i.test(value)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return false;
  return true;
}

export function createHostedLabels(pool: Pool): {
  profileRow: (lab: string, principalId: string) => Promise<ProfileRow | undefined>;
  resolvedLabelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, ResolvedMemberLabel>>;
  labelsFor: (lab: string, principalIds: string[]) => Promise<Record<string, string>>;
} {
  const options = { pool };

  async function profileRow(lab: string, principalId: string): Promise<ProfileRow | undefined> {
    const { rows: [row] } = await options.pool.query<ProfileRow>(`
      SELECT principal_id, given_name, family_name, display_name
      FROM hosted_profiles WHERE lab_id=$1 AND principal_id=$2`, [lab, principalId]);
    return row;
  }

  async function resolvedLabelsFor(lab: string, principalIds: string[]): Promise<Record<string, ResolvedMemberLabel>> {
    const unique = [...new Set(principalIds.filter((id) => typeof id === 'string' && id))];
    const resolved: Record<string, ResolvedMemberLabel> = {};
    if (!unique.length) return resolved;
    const { rows } = await options.pool.query<ProfileRow>(`
      SELECT m.principal_id, p.given_name, p.family_name, p.display_name
      FROM memberships m
      LEFT JOIN hosted_profiles p ON p.lab_id=m.lab_id AND p.principal_id=m.principal_id
      WHERE m.lab_id=$1 AND m.principal_id = ANY($2::text[])`, [lab, unique]);
    const byId = new Map(rows.map((row) => [row.principal_id, row]));
    for (const id of unique) resolved[id] = resolvedProfileLabel(id, byId.get(id));
    return resolved;
  }

  async function labelsFor(lab: string, principalIds: string[]): Promise<Record<string, string>> {
    const resolved = await resolvedLabelsFor(lab, principalIds);
    const labels: Record<string, string> = {};
    for (const [id, entry] of Object.entries(resolved)) labels[id] = entry.label;
    return labels;
  }

  return { profileRow, resolvedLabelsFor, labelsFor };
}
