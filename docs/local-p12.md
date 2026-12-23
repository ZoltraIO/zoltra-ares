# P12 local continuity harness

This is the local P12 slice. It proves two journeys on synthetic fixtures only: the invited-analyst journey and continuity of the local stack under pressure. It makes no hosted inference call, no deployment, no publish and no provider request. Gate G, hosted deploy and publish are **NOT RUN** in this local harness; every receipt lists each one with its reason. The separate hosted P11 deployment and its deployed continuity proof are described in [docs/local-p11.md](local-p11.md#hosted-p11-deployment).

Run from the repository root with Node 24.11.1 and PostgreSQL 16.14 tools on `PATH`:

```sh
npm run test:p12
```

The command builds the code and runs both test files below. The two receipts are written only when `ARES_P12_INVITATION_RECEIPT` and `ARES_P12_CONTINUITY_RECEIPT` point at file paths.

## Membership revocation

Core migration `packages/core/020-core-membership-revocation.sql`, applied by `migrate(pool)` as version 20, gives `memberships` a nullable `revoked_at` column. Core migration `packages/core/021-core-identity-bindings.sql`, applied as version 21, adds `identity_bindings` for the verified provider subject, email, principal, lab, creation time and revocation time, so hosted-identity bindings and revocations survive a restart. Core migration `packages/core/022-core-hosted-sessions.sql`, applied as version 22, adds `hosted_sessions` for server-side revocation of signed hosted sessions. `packages/core/001-manual.sql` stays unchanged so databases that already recorded versions 1 and 2 upgrade in place. Revoking a local membership stamps that row instead of deleting it, so case ownership, foreign keys and audit attribution stay intact. Every membership check in the store, P06, P07, P08, P09, P10 and the identity route ignores rows with `revoked_at` set.

`tests/p11/identity.test.ts` also upgrades a version-1 legacy schema in place, and `tests/p02/backup.test.ts` restores a pre-migration-20 backup and then runs `migrate()`; both checks confirm an existing member keeps access and revocation blocks the next write.

The P11 fixture route (`apps/api/identity-route.ts`) persists the subject binding and its revocation in `identity_bindings` (migration 21), so a restart keeps the same mapping and the same denial. It blocks the next read and write with `403 membership_required`, ends the live session with `401 no_session`, keeps the bound case owner unchanged, and refuses repeat login with `403 identity_revoked` without restoring the member or creating a second identity.

## Invitation flow

`tests/p12/invitation.test.ts` drives the P11 fixture identity provider end to end:

1. A new Zoltra signup starts at `/auth/start`, comes back through the fixture `/auth/callback` with a single-use code and returns `303` to `/shift` with an opaque `ares_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`). The state cookie is cleared.
2. The new subject is bound to one local analyst principal (`analyst-<sha256[:16]>`) with an active `operator` membership in the lab; `/api/v1/session` and `resolveActor` report the same lab, principal and role.
3. The analyst opens a case from a synthetic source record through the manual API.
4. Revoking that lab membership keeps the row for attribution and marks it revoked; active memberships drop to zero.
5. With the previously resolved analyst client, the next write on the open case, a new case open and `/api/v1/me` all return `403 membership_required`.
6. The live session returns `401 no_session`, `resolveActor` returns null, repeat login returns `403 identity_revoked` with no cookie, there is still one identity for the subject and the owned case row is unchanged.

## Continuity under pressure

`tests/p12/continuity.test.ts` runs the local stack as separate child processes against one scratch socket-only PostgreSQL cluster (no TCP listener) and a loopback fake ERP fixture. `apps/p12/` holds the three child entrypoints:

| Process | Role |
| --- | --- |
| `api-process.ts` | `Store`, `BoundedActions`, `PaymentBridge`, `Intervene`, the local connector Unix-socket listener and two fixture-only loopback listeners around `manualApi`, pinned to the operator and the owner. Each loopback URL is printed with its pid and git revision. |
| `worker-process.ts` | Owns `BoundedActions` dispatch and the periodic `runRecheckWorker` loop. Its token-gated control listener accepts dispatch, agent request, decision, recheck and health calls, and can park one request at `before_dispatch`, `write_intent` or `native_call` for a hard kill test. |
| `activity-process.ts` | Separate synthetic external activity source. On its own timer it creates a new source record for the moving case's invoice and uploads it through the real local connector Unix-socket client with a durable cursor checkpoint. It never touches the database and retries the same cursor while the API is down. |

The test proves, with every process printing and logging the exact `git rev-parse HEAD` revision and tree of the run:

- **Initial state.** The moving case is open with an unsaved-save draft open, two grants active, a case pause and a global pause recorded, and the case state is fresh and sustained while the activity source keeps delivering accepted cursors.
- **Restart and outage.** The API and worker stop cleanly and restart as new pids; the activity source keeps retrying the same cursor through the outage. During the outage the case state reads stale (`source_read_at` unchanged from the latest accepted observation) and sustained (`active_past_threshold`), with both pauses still reported. After the API returns, accepted cursors are contiguous, each accepted cursor has exactly one observation row, and the case state is fresh and sustained again.
- **Backup and restore.** P02's `backup --profile full` tool takes an encrypted backup while the activity source keeps accepting new records past the snapshot cursor. The source stack is then stopped and the backup is restored into a fresh database and fresh state directory with the full-profile restore path. The restored stack reports the same draft, pauses, grants, case owner/status/revision and fresh sustained state; the restored activity source resumes at snapshot cursor + 1 and again produces contiguous exactly-once observations.
- **Pause gates.** A hold request from the non-member agent source while the global pause is active is refused `global_paused` at `before_dispatch` with zero targets and zero native ERP apply attempts. After the owner resumes the global pause, the still-paused case refuses a hold `case_paused` at `before_dispatch` with zero native apply attempts. The owner then resumes the case.
- **Worker kill and recovery.** A worker dispatches a granted hold and parks at `native_call`, after the native ERP write succeeded and before the result was recorded. The test confirms the ERP fixture shows one apply attempt and the invoice is held, and the action row is `dispatching` with a write intent. The worker is killed with `SIGKILL`; the row stays `dispatching` and the ERP shows no new attempt. A new worker starts; recovery reads the native invoice back, confirms the hold (`executed`, `confirmed_from_readback`, `hold_intent_readback_matched`, target `held_from_readback`) with the same ERP apply attempt count. Replaying the same recovery request returns the identical response and makes no new native call. The recheck worker loop reports `due: 0` and processes nothing.
- **Nothing lost.** The draft body and revision, both active grants, the case pause being lifted and the global pause being lifted survive the restore and kill sequence; the final case state is fresh and sustained.

## Full-profile P02 backup

`apps/p02/backup.ts` keeps the original `p02` profile as the default and adds `--profile full` for the composed stack:

- `full` requires the schema migrations `[1, 2, 12, 13, 14, 15, 16, 17, 20, 21]`, counts the P02, P08, P09 and P10 state tables, and requires exactly one `connector_cursors` row.
- A backup opens one repeatable-read transaction, exports its snapshot with `pg_export_snapshot()`, reads the state and runs `pg_dump --snapshot` from that same snapshot, and derives the connector checkpoint from that snapshot's cursor and observation. The live source can keep accepting records while the backup runs; the manifest records `profile: "full"`.
- A restore reads the profile from the manifest and performs the same checks as `p02`: fresh empty target database, fresh state directory, exact file list, per-file hashes, manifest state, schema migrations, table counts, cursor row, observation and checkpoint equality before `availability.json` is marked available.

The original `p02` quiescent proof and all of its failure cases are unchanged; `npm run test:p02:backup` runs both profiles.

## Alternate defender contract check

`npm run test:p12:alternate-defender` runs `tests/p12/alternate-defender.test.ts`. It starts the standalone plain-Node process in [examples/alternate-defender/server.mjs](../examples/alternate-defender/README.md) as a separate child process with no ARES or Zoltra imports, then drives it through the real hosted app, `HttpDefenderAdapter`, `DefenderTurns`, `DefenderBatches` and `runWorkerTick` on an isolated synthetic lab (scratch socket-only PostgreSQL, fixture identity provider, loopback HTTP).

The check proves the contract exchange on a real synthetic turn: `PUT` returns `202 accepted` and the stored document is `accepted`; a direct HTTP poll before the processing delay returns `accepted` and a poll after the delay returns a completed closed-world `Finding` citing the packet observation and matching its subject; the next worker tick stores `result.state: "applied"` once, advances the source cursor and exposes the attributed result on Shift and the case observe-turn view. It also completes a read-only message turn with a closed-world `Message` and persists the reply with `can_approve: false`, and disconnects an accepted turn through `DELETE` into a `cancelled` document. Set `ARES_ALT_DEFENDER_RECEIPT` to a file path to write a JSON receipt.

The human manual path (working with no defender) is reused from the accepted clean self-host walkthrough (`npm run walkthrough`, receipt `receipts/fresh-clone-p12.json` in the hosted P11 evidence bundle) and the hosted manual-mode status evidence; it is not rerun here. This check does not contact the hosted deployment, production providers, real credentials, email or external network, and it does not prove model-driven investigation, action or tool turns, HTTPS termination, durability across a defender process restart or final V1 acceptance.

## Missing gates and limits

- **Gate G:** NOT RUN in this local harness. The scoped real-client hosted Gate G smoke ran separately on 2026-12-22 through the lab-only key service and its non-secret receipts are in the hosted P11 evidence bundle; this local harness still makes no hosted or provider call.
- **Hosted deploy:** NOT RUN by this harness. The separate hosted P11 slice is deployed at `ares.zoltra.io`; see [docs/local-p11.md](local-p11.md#hosted-p11-deployment) for the AuthKit sign-in, explorer and restore evidence.
- **Publish:** NOT RUN. Pushing the branch or publishing artifacts is not authorized in this pass.
- Everything here is synthetic and local: scratch PostgreSQL, loopback fake ERP, fixture identity provider and fake money. No real ERP or mail, no real Zoltra sign-in from this harness, no hosted inference from this harness and no final acceptance are claimed by this local proof.
