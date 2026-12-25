# P11 local release slice

This document covers the local P11 slice and the hosted P11 deployment. The local commands below add the self-host manual walkthrough, the anonymous frozen explorer, a local non-inference identity-route fixture and a local public-release audit; they are synthetic, loopback-only and make no provider call. The hosted slice at `https://ares.zoltra.io` is described under [Hosted P11 deployment](#hosted-p11-deployment); it runs the dedicated ARES AuthKit application, a private PostgreSQL database and the lab-only key service.

## Self-host manual walkthrough

From a clean clone with the locked dependencies installed and Node 24.11.1 plus PostgreSQL 16.14 tools (`initdb`, `pg_ctl`) on `PATH`:

```sh
npm run walkthrough
```

The command compiles the code, starts a disposable socket-only PostgreSQL cluster through `withP11Scenario`, and runs the real in-process manual API, `BoundedActions` and `Intervene` against a loopback fake ERP fixture. It opens no HTTP server, login, credential, hosted inference or provider API. The scratch cluster and loopback ERP stop and are removed when the command exits.

The walkthrough prints each step as it happens:

1. Prepare synthetic evidence: ingest one invoice dispute for `PI-WIDE-0001` at `org-a`.
2. Open the case from that evidence.
3. Record a finding that cites the evidence.
4. Request a hold. No standing grant covers it, so the request waits for a decision and sends no native call.
5. The lab owner approves the hold. The bounded native hold runs and is read back from the invoice record.
6. Request a release of the hold this system placed. It also waits for a decision.
7. The lab owner approves the release. Readback confirms the invoice is no longer on hold, its outstanding amount is unchanged, and the peer invoice `PI-LEGIT-0001` is untouched.
8. Record a shift handoff to the owner and acknowledge it.

The final readback prints the native invoice state, the peer invoice, the native write count (two), the standing grant count (zero) and the handoff. Any failed assertion stops the command with a nonzero exit. The walkthrough exits zero only after the full case passes.

The scenario lives in `apps/api/scenario.ts` and the CLI in `apps/api/walkthrough.ts`. The explorer exporter and its tests reuse the same scenario.

## Anonymous frozen explorer

The explorer is a separate read-only static app in `apps/explorer/`. It needs no account, cookies, live API, write route, form or model call.

```sh
npm run explorer:export
npm run build
node dist/apps/explorer/serve.js --port 4317
```

Open `http://127.0.0.1:4317/explore`. The server binds `127.0.0.1` only and refuses ports 3101 and 3102. It serves only these routes with `GET` or `HEAD`:

| Route | Content |
| --- | --- |
| `/`, `/explore` | The explorer page |
| `/explore/` | Redirects (308) to `/explore` for `GET` and `HEAD` |
| `/styles.css`, `/app.js`, `/snapshot.js` | The page's own static files |
| `/showcase` | The frozen case bundle as JSON |

Every other path returns 404, a malformed request target returns 400, other methods return 405 (including on `/explore/`), and no response sets a cookie. The Content-Security-Policy defaults to same-origin, allowing only the page's own script and stylesheet, and blocks connections, forms, frames, images, fonts, media and workers. The same committed snapshot and static files are served at `https://ares.zoltra.io/explore` and `https://ares.zoltra.io/showcase` by the hosted service; see [Hosted P11 deployment](#hosted-p11-deployment).

`npm run explorer:export` runs the synthetic case through the real local API, builds an allowlisted bundle in `apps/explorer/bundle.ts`, and writes `snapshot.json` and `snapshot.js`. Live identifiers (case, evidence, finding, action and handoff IDs, principals, lab, organization source actor, approval record and native billing references) are replaced with stable explorer aliases such as `operator-1`, `owner-1`, `ref-001` and `approval-record-1`. Free-text fields, including action request text, decision text, invoice name, bill number and supplier, and handoff notes, are aliased the same way. The exporter scans its own JSON case-insensitively for UUIDs, live principals, grant IDs, `bpr-` and live `ticket-`/`approval-` tokens, email addresses, URLs and hostnames, and fails if any remain.

The page shows a visibly dated frozen banner from the bundle (`exported_at` and `exported_date`), then hash-routed sections: `#/explore` opens with the approved frozen, redacted case, observed behavior, why the record relates, what changed, business impact and the human decision. `#/evidence`, `#/finding`, `#/actions` and `#/handoff` show the record, finding, both waiting requests and their decided outcomes with readback, and the acknowledged handoff. Text is inserted with DOM text nodes, long identifiers wrap, no score is shown, and the layout is checked at desktop and 390 px mobile widths.

Tests in `tests/p11/explorer.test.ts` check redaction from a fresh scenario, that the committed files are clean and static, and the server's route, method, header and no-cookie behavior.

## Local hosted-identity route fixture

`apps/api/identity-route.ts` and `tests/p11/identity.test.ts` model the ARES AuthKit boundary for the two Zoltra journeys on a local fixture provider. The fixture makes no provider network call and performs no live login. It checks:

- A new Zoltra signup returns straight to `/shift` with an opaque server-side session cookie and is bound to one local ARES `operator` membership. No invite, allowlist, manual enrollment or workspace setup is involved.
- A returning Zoltra sign-in reuses the same local analyst principal, does not duplicate the membership, and keeps the attribution on a case opened earlier.
- A callback with a missing or wrong state, missing cookie, provider error, expired or replayed code, unverified email or wrong redirect URI is rejected without creating a session, identity or membership.
- Session cookies are `HttpOnly`, `Secure`, `SameSite=Lax`, path `/`; sign-out and expiry end access.
- Local ARES membership and role remain authoritative. A viewer who signs in can read but gets `403 membership_required` on a write. A session is bound to one lab and cannot read a case in another lab.
- Local revocation marks the membership row revoked (the row stays for ownership and audit attribution), stamps the persisted `identity_bindings` row revoked, ends the live session, and blocks the next write, read and repeat login with `403 membership_required` or `identity_revoked`. Repeat login never restores a revoked member and never grants another lab.
- Core migration `021-core-identity-bindings.sql` stores each verified subject, email, principal, lab, creation time and revocation time in `identity_bindings`. A new subject's membership and binding are inserted in one transaction, so a new route instance on the same database keeps the same principal mapping and keeps revoked or seeded-revoked subjects blocked after a restart. `identities()` and `seedLocalIdentity()` read and write that table.
- Core migration `022-core-hosted-sessions.sql` stores each signed hosted session as a row in `hosted_sessions` keyed by a random session key, bound to the ARES lab and principal. The signed cookie names only that row, so sign-out and `/auth/logout` revoke the specific session server side and a copied pre-logout cookie stays refused after a restart while a separate session of the same member remains usable. Membership revocation stamps the member's live session rows too.

The redirect URI in the fixture (`https://ares.zoltra.io/auth/callback`) is the hosted callback now registered on the dedicated ARES AuthKit application; the local fixture provider still makes no provider network call and performs no live login. The live hosted sign-in, hosted explorer, key service and restore rehearsal are recorded under [Hosted P11 deployment](#hosted-p11-deployment).

## Local public-release audit

The release checklist, command results and waiting items were recorded during the local P11 slice. Local results on this branch:

- `python3 -B scripts/check-public-tree.py` checks the staged candidate index against `.gitignore` and Gitleaks.
- Gitleaks 8.30.1 with `config/gitleaks.toml` scans the whole branch history (`gitleaks git --log-opts=HEAD`).
- Tracked-file scans find no personal machine paths, no real credentials, no `.p0x-private` directories and no private Zoltra code. Published container paths such as `/home/frappe/frappe-bench` belong to pinned upstream Frappe images. The synthetic secret generators under `deploy/p09/` create disposable local files and commit no values.
- `LICENSE` is MIT for original ARES code. `THIRD_PARTY.md` lists the pinned ATT&CK v20.1 and ATLAS v2026.11 catalogs with required notices, the CI tools and the locked npm packages.
- Repository settings on GitHub are checked read-only. Source release verification uses [local checks and independent review](../CONTRIBUTING.md#repository-checks). The hosted deployment and hosted checks are described under [Hosted P11 deployment](#hosted-p11-deployment) below.

The local walkthrough commands make no push, publication, deployment, WorkOS mutation or paid call.

## Hosted P11 deployment

The hosted P11 slice runs as a separate ARES-only Railway project (`ares-v1`) in the EU West region with its own environment, private PostgreSQL 16.14 database and persistent volume, the hosted API and console service, and a separate lab-only key service. It does not reuse any Zoltra production or staging project, credentials, environment variables or database.

- **Console and same-origin API.** `https://ares.zoltra.io/shift` serves the hosted console and the version 1.0 JSON API from one origin. Migrations 1 through 23 apply on startup. The hosted app proxies `POST /api/v1/cases` to the manual API, so opening a case creates one case per stored record (including a record already attached through a `kind: "attach"` change); a second or simultaneous open returns `409 { "error": "case_exists_for_evidence", "current": <CaseSnapshot> }` with the existing case and its attached refs, and leaves the existing case and history untouched. Anonymous requests to the live API return 401. The browser holds only a host-only, `HttpOnly`, `SameSite=Lax` `ares_session` cookie; when a session secret is configured the cookie is HMAC-signed and survives a web redeploy, and no WorkOS access or refresh token is stored in the browser. Every request revalidates the session against the persisted binding, membership and role.
- **Case facts in obligations.** `GET /api/v1/obligations` and `GET /api/v1/shift` share one read-only obligation projection; each obligation carries `payment` and `replies` beside the existing fields. `payment` contains only recorded `p09_payments` links whose lab and `case_id` match the case: `{ "state": "linked", "reason": null, "links": [...] }` lists each link's business payment reference, organization, Kill Bill invoice ID, amount, currency, three-part payment/settlement/mirror status, workflow status, reconciliation flag and reason, settlement time and creation/update times in recording order; no linked row is `{ "state": "unlinked", "reason": null, "links": [] }`; an absent or unreadable payment store is `{ "state": "unknown", "reason": "payment_store_unavailable", "links": [] }`. A settlement-source case, matching invoice or organization, and unlinked payment rows never establish a link. `replies` lists every `ticket.reply` work item for the case in recording order with its queued `action_id`, `work_id`, `status`, `attempt_id`, `ticket_id` and `body`; native receipt fields `outcome`, `detail`, `acted_by`, `reply_article` and `finished_at` appear only when a valid receipt matches that work item's work ID, attempt ID, case ticket, case and organization, with `acted_by` shown as the public label `{ "role": "support", "label": "Support agent" }` instead of a login; a missing or mismatched receipt keeps the queued work visible and leaves those receipt fields `null` with `verified: false`. `response` keeps its existing first-reply fields and all-null unverified placeholder. The projection writes no payment, ticket or work row.
- **WorkOS AuthKit.** ARES uses a dedicated AuthKit application in a WorkOS environment shared with Zoltra, using only the shared account directory. The registered OAuth callback is `https://ares.zoltra.io/auth/callback` and the registered logout URI is `https://ares.zoltra.io/explore`. Signup and sign-in start and end on ARES. A first verified entry creates one local `operator` membership in the Copperline lab together with its `identity_bindings` row in one transaction; a returning subject reuses the same principal, and revocation stays local. Peer labels are server-resolved from the given name and surname initial or an ARES-only display-name override, never from an email address or WorkOS user identifier. `PATCH /api/v1/me` accepts only the display-name override (`null` resets to the default) and rejects role, lab and email-like changes. Only the lab owner can manage membership; an operator receives 403 `owner_required`, and a viewer cannot write.
- **Implementation reconciliation.** ARES serves its hosted console as static `apps/web-hosted/` assets from the Fastify service (`apps/api/hosted.ts`, `apps/api/hosted-serve.ts`) and uses the official WorkOS User Management OAuth endpoints (`/user_management/authorize`, `/user_management/authenticate` and `/user_management/sessions/logout`) directly instead of adding a Next.js app. The account flow, host-only session boundary and server-side lab authorization match the required behaviour without exposing a raw token to the browser.
- **Anonymous explorer.** `https://ares.zoltra.io/explore` and `https://ares.zoltra.io/showcase` serve only the committed approved synthetic frozen snapshot and its static assets: no cookies, forms, live identifiers, writes or model calls, and a Content-Security-Policy that blocks connections. `GET /explore/` redirects to `/explore`; non-GET or HEAD methods return 405.
- **Key service and Gate G.** The private key service accepts only `POST /v1/chat/completions` from authorized lab callers and uses the fixed OpenRouter model `deepseek/deepseek-v4.1-flash-1214`. It enforces reasoning effort `max` for the Zoltra runtime and `low` for every other Copperline AI; caller attempts to raise it are ignored. Anonymous, analyst-session and business-connector callers are rejected. Receipts record only model, provider, status and an opaque request ID. The scoped Gate G real-client smoke ran one pinned Hermes session per lane through the live service (`zoltra_runtime`, and `copperline_ai` while attempting to raise effort); both exited 0 with `OK`, and OpenRouter model metadata confirms support for `reasoning` and `reasoning_effort`. No shared provider key is placed in the browser or Copperline.
- **Durable worker and private lab defender.** The hosted image also runs as a separate `worker` service (`ARES_PROCESS=worker`) on the same private network. Every `ARES_WORKER_INTERVAL_MS` tick it batches unclaimed observations from the immutable arrival log, exchanges the persisted observe turn with the private lab-only defender origin over the v1.0 turn contract (`PUT`/`GET`/`DELETE`), applies the terminal document result once and advances the source cursor. The private defender runs outside this public repository and outside the hosted web service: it holds the scoped inference credential, calls the key service with the locked model, validates the closed `TurnDocument` finding against the packet observation, and returns only the closed result over the contract. The worker and defender know the private origin and token; the browser never receives either. The same loop retries nothing on a failed part, and a failed part remains a visible gap that blocks contiguous cursor advance.
- **Connector observation ingest.** `POST /api/v1/connector/observations` accepts one normalized contract record with a Copperline connector bearer token only (no session cookie accepted), stores it through the existing observation store and connector scope check, and returns `201`. A committed arrival wakes the worker on its next tick with no prompt, browser session or operator relay. Shift and the case view show persisted defender turns and results attributed to `Lab defender`, and the case view can request an observe turn or record a case takeover through the existing API paths.
- **Restore path and backup limits.** The pinned official PostgreSQL 16.14 image does not support Railway point-in-time recovery, and Railway volume backup schedules and manual backups are offered only to Pro workspaces, so this HOBBY workspace has no scheduled volume backup. The verified restore path is a live `pg_dump` over Railway SSH restored into a disposable socket-only local PostgreSQL 16 cluster: all public tables, schema migrations 1 through 23 and every table row count matched the live database (the restore rehearsal was recorded at migration 22; migration 23 adds one nullable legacy provenance column).
- **Acceptance evidence.** The hosted account gate was walked in a real browser against `https://ares.zoltra.io`: new Zoltra signup and existing-account sign-in return directly to Shift; first entry joins as an operator with no invitation, allowlist or workspace setup; a first-time operator claimed a case; a second analyst saw the owner label before and after a rename with no email disclosure and unchanged attribution; reset returned the default label; owner-only role changes and profile escalation were denied; the anonymous explorer, showcase and CSP isolation were checked; and a signed-in session survived a web redeploy and a PostgreSQL service restart. Signed hosted sessions are also revoked server-side per session through `hosted_sessions` (migration 22). The hosted worker and private defender path was proven with one synthetic connector observation that reached the defender with no prompt or browser viewer, produced a closed finding citing the observation, was applied once and reached Shift. Screenshots, receipts, the restore rehearsal, defect records and the non-secret Gate G evidence are kept in a non-public evidence bundle with a SHA-256 manifest; they are not part of this repository.

**Hosted acceptance gates.** The written hosted acceptance gates V1-01 through V1-08 are evaluated against the live lab and a non-public evidence bundle. Accepted so far: V1-01 Alive, V1-02 Aware, V1-03 Autonomous, V1-04 Honest, V1-05 Steerable and V1-06 Usable. V1-07 Grounded remains open: the hosted coverage view reads normal persisted lab ingress observations downstream through the reviewed detectors with fixture-only records and legacy static simulation replay records excluded, and the static replay route and provenance wrapper are removed; normal ingress also accepts narrow redacted native lab observation records from deployed ERP, identity, ticketing, agent-receipt and settlement collectors, which can verify declared telemetry-only rows while qualifying coverage stays 0 detected tactics with declared gaps open, and the earlier replay score is not qualifying coverage or final V1 acceptance. V1-08 is parked: the owner must separately establish the authorized public test interface before independent synthetic external activity can be claimed. Final V1 acceptance remains open. Hosted CI is not a release gate.
