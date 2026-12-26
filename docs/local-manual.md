# Local manual invoice dispute

Run from the repository root as a non-root user. Tested with Node 24.11.1, npm 11.6.2 and PostgreSQL 16.14 on macOS. Put PostgreSQL 16's `initdb` and `pg_ctl` on your PATH. For a Homebrew installation of `postgresql@16`, use:

```sh
export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
```

You do not need to start an installed PostgreSQL service or set any environment variables for a database connection.

```sh
npm ci --ignore-scripts
npm run demo:manual
```

The terminal shows two fictional organizations with invoice number `INV-0042`. It opens a case on the first organization's evidence. Enter a reason to record a routine-dispute disposition, or press Enter to leave the case open. The final read shows the case revision, your recorded reason if entered, and the unchanged second organization's evidence. Resolving the case does not change an invoice, approve a payment or execute containment.

For the same path with a scripted reason:

```sh
npm run demo:manual -- --walkthrough
```

This uses a new scratch PostgreSQL cluster with a private local socket and no TCP listener. The API calls run inside the same process; there is no HTTP server, user login, credential, or inference. The scratch database is stopped and removed when the command finishes. The readback is from committed database records during the run, not a preserved case after exit.

## Checks and contracts

```sh
npm run typecheck
npm run build
npm test
npm run --silent contract:schemas
```

The tests use PostgreSQL and the same in-process API as the manual command. The last command prints the version 1.0 JSON Schemas. The same contract definitions supply request validation and TypeScript types. No hosted CI run is implied.

| Local surface | P01 behavior |
| --- | --- |
| `GET /api/v1/me` | Lab membership and manual mode |
| `GET /api/v1/observations/:id` | Read an immutable observation in the selected lab |
| `GET /api/v1/evidence` | Read by organization, source and native invoice ID; use `next_after` as `after` |
| `POST /api/v1/cases`, `GET /api/v1/cases/:id` | Open the one case for a stored evidence record and read case history |
| `POST /api/v1/cases/:id/changes` | Case owner records a revision-checked disposition (`kind: "resolve"`, with `disposition` one of `confirmed_incident`, `benign`, `routine_dispute` or `inconclusive`), or an operator/owner lab member attaches one exact stored observation to an open case (`kind: "attach"`); repeat the same request ID and body to read the original receipt |
| `Store.ingest` | In-process connector boundary; scope comes from its bound identity, not the payload |
| `ExampleDefender` | Read-only contract fixture for one observation; no server, action requests, case changes or live work |

`POST /api/v1/cases` creates at most one case per stored evidence record. Two simultaneous open requests for the same `evidence_ref` serialize on the lab mutation lock: one returns the new `201 CaseSnapshot` and the other returns `409 { "error": "case_exists_for_evidence", "current": <CaseSnapshot> }` without creating a case or history row. The same refusal applies to a later open for a record whose case is already resolved, and to a record already attached to a case through a `kind: "attach"` entry; `current` is that existing case snapshot including its attached refs. Repeating the same request ID and body by the same lab member returns the original `201 CaseSnapshot`; reusing that request ID with a different body returns `409 { "error": "request_conflict" }`. Existing cases and histories are not rewritten.

Attaching reuses the case revision, request ID and `case_changes` audit entry. `kind: "attach"` names an exact stored `evidence_ref` in the same lab and an optional `note`; the case owner and scope stay unchanged, the attached ref joins the snapshot's `evidence_refs` (up to 20 including the original), and the original observation record is not modified. A stale revision or resolved case returns `409 case_revision_conflict` with the current snapshot; attaching the original or an already attached observation returns `409 evidence_already_attached`. Resolving still requires the case owner.

The local defender turn, cross-case link, source-backed job chain and scoped staff question slice is documented in [local-p06.md](local-p06.md) and checked with `npm run test:p06`.

The local pinned ATT&CK/ATLAS catalog mapping and read-only fixture coverage slice with exact citation checks, persisted case/source-record linkage and the technique query returning exact case reads is documented in [local-p07.md](local-p07.md) and checked with `npm run test:p07`.

The local bounded autonomous response slice (standing-grant invoice hold, wider operator-approved action and dispatch refusal for revoked, stale or expired grants) is documented in [local-p08.md](local-p08.md) and checked with `npm run test:p08`. It uses local fake data and fake money only and does not satisfy the live ERPNext payment-path proof gate.

The P10 slice 1 intervene and handoff backend (live takeover, grant revision history, precedents, findings, private shared chat, drafts, shift handoffs, stale and sustained states) is documented in [local-p10.md](local-p10.md) and checked with `npm run test:p10`. The P10 analyst UI is a later slice.

The P11 self-host manual walkthrough runs one complete synthetic case from evidence through finding, a hold and a release that both wait for a lab owner decision, and a shift handoff. From a clean clone run `npm run walkthrough`. It starts and removes its own scratch PostgreSQL cluster and loopback ERP fixture, needs no hosted inference or account, and is described in [local-p11.md](local-p11.md).

The P01 fixture does not implement a live connector, a hosted identity adapter, a defender worker, authorization grants for business actions on a real ERP site, or the full analyst UI.

Implementation references: [Fastify request validation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/), [in-process testing](https://fastify.dev/docs/latest/Guides/Testing/), [node-postgres transactions](https://node-postgres.com/features/transactions), and [PostgreSQL 16 cluster control](https://www.postgresql.org/docs/16/app-pg-ctl.html).
