// Hosted ARES shared constants and public app options.
import type { Pool } from 'pg';
import type { AuthKitProvider } from './identity-route.js';

export const HOSTED_LAB = 'copperline';
export const HOSTED_CONNECTOR_ID = 'hosted-lab';
export const HOSTED_NATIVE_CONNECTOR_ID = 'hosted-native';
export const HOSTED_CONTROLLED_CONNECTOR_ID = 'controlled-synthetic';
// Server-owned native lab source scopes. Each deployed native collector token
// is bound to one of these fixed (org, source) pairs; request input never picks
// or mints a scope. Durable cursors stay separate per row.
export const HOSTED_NATIVE_SCOPES = [
  { org_id: 'org-a', source: 'erp' },
  { org_id: 'org-a', source: 'identity' },
  { org_id: 'org-a', source: 'ticketing' },
  { org_id: 'org-a', source: 'ai-agent' },
  { org_id: 'org-a', source: 'settlement' },
  { org_id: 'org-a', source: 'mail' },
] as const;
// Explicit server-owned synthetic lab scope. Controlled ingest never mints a
// connector scope from operator input; these pairs are seeded with the lab.
export const HOSTED_CONTROLLED_SCOPES = [
  { org_id: 'org-a', source: 'billing' },
  { org_id: 'org-a', source: 'support' },
  { org_id: 'org-a', source: 'erp' },
  { org_id: 'org-b', source: 'billing' },
  { org_id: 'org-b', source: 'support' },
  { org_id: 'org-b', source: 'erp' },
] as const;

export const HOSTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; font-src 'self'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'self'; base-uri 'none'";

export type HostedAppOptions = {
  pool: Pool;
  provider: AuthKitProvider;
  sessionSecret: string;
  labId?: string;
  redirectUri: string;
  nowMs?: () => number;
  providerLogoutUrl?: (sessionId: string | null) => string;
  signOutReturnTo?: string;
  seed?: boolean;
  migrations?: boolean;
  // Server-side deployment configuration only. The browser never receives the
  // defender origin/token or the connector ingest token.
  defender?: { origin: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch };
  connectorToken?: string;
  // Server-side deployment configuration for native lab sensor ingress: each
  // bearer token is bound to one fixed server-owned scope in HOSTED_NATIVE_SCOPES.
  // Native credentials may upload observations only; connector work stays on
  // the hosted-lab connector token.
  nativeConnectors?: Array<{ token: string; orgId: string; source: string }>;
  // Verified P03/P08 site configuration used for approval checks and
  // connector-delivered hold effects. No native ERP/Zammad call is made from
  // the hosted service; the Copperline connector executes typed work.
  p03Config?: unknown;
};
