# P06 local read-only defender turn slice

This is the first isolated P06 contract slice on the existing synthetic loopback lab. It wires one locally and manually triggered read-only `observe` turn through the existing `packages/contracts/v1.ts` turn contract and `ExampleDefender` fixture adapter. It does not contact a hosted defender, run Hermes inference, require Zoltra, grant action authority or change a case or business record from a defender output.

From the repository root, with the locked dependencies installed and Node 24.11.1 plus PostgreSQL 16.14 tools (`initdb`, `pg_ctl`) on `PATH`, run `npm run test:p06`. It compiles TypeScript, starts a disposable socket-only PostgreSQL cluster, applies the core P01/P02 migrations and the P06 migrations `006-p06-defender-turn.sql` and `007-p06-defender-turn-requests.sql`, and runs the local turn contract against the in-process manual API and the fixture adapter. The scratch cluster is stopped and removed when the command finishes.

## Local surface

`manualApi(store, actor, defenderTurns?)` adds these routes when a local `DefenderTurns` service is supplied. Each response reports `live: false`: this fixture is for conformance and recorded examples, never a live investigation.

| Method and path | Behavior |
| --- | --- |
| `GET /api/v1/defender/status` | Read membership role and the lab's last connection check: `mode` is `manual` or `fixture`, and `connection` is `connected`, `disconnected` or `unknown`. Without a defender adapter it reports `manual`/`disconnected`; manual case routes still work. |
| `POST /api/v1/defender/turns` | Body `{ "v": "1.0", "request_id": "<stable caller request ID>", "evidence_ref": "<observation ref>" }`. Requires operator or owner role. Generates an opaque turn ID, builds one `ObservePacket` for that observation and its current open case snapshots, and persists the immutable request receipt, identity and packet atomically **before** calling the adapter. A retry with the same `request_id` (scoped to lab and caller) and same body returns `202` with the original stored turn without another adapter call, even after a lost response or database reopen; changed input under the same `request_id` returns `409 request_conflict`. |
| `GET /api/v1/defender/turns/:id` | Read membership role and the stored turn. A viewer receives the stored turn with no adapter call and no writes. An operator or owner polls the adapter by ID, updates the stored document, and applies a completed terminal result once. If no document has ever been confirmed and the adapter says the turn is unknown (`404`), the operator or owner recovery path reads by ID before resubmitting the same persisted packet once. |

Without a configured defender service, the status route still reports `manual`/`disconnected` and manual case work stays available; the two turn routes return `503 defender_unavailable`.

## Persistence and results

`migrateP06(pool)` applies the P06 migrations once under the schema advisory lock. `p06_defender_turns` keeps the immutable packet beside the last turn document and result; `p06_defender_turn_requests` maps each caller's `request_id` to its original turn and input. A database trigger rejects changes to a turn's `lab_id`, `turn_id` or `packet` and rejects deleting a turn row; another rejects updating or deleting request receipts.

The adapter boundary is `DefenderAdapter.handle(method, lab, turn, body)`, matching `ExampleDefender`'s existing `handle` method; no listener, network client or second queue is added. ARES validates every adapter reply as a closed-world `TurnDocument` whose envelope matches the requested lab and turn. A completed turn's `finding` output must cite evidence in the supplied packet and match its subject; extra executable fields or out-of-scope references are rejected as an irreconcilable response.

An eligible completed result is recorded once with `result.state: "applied"` on the turn view. If the packet's observation or case snapshot no longer matches the durable record when the completed result arrives (for example, the analyst resolved the case), it is retained as attributed evidence with `result.state: "stale"` and never changes the case or launches an action. This slice grants no write effects: case revisions, case history and `outstanding_action_ids` stay unchanged, and nothing auto-closes.

## Failure behavior and limits

- Transport failure from the adapter records connection `disconnected`; a malformed or irreconcilable response records `unknown`. In both cases the persisted turn, packet and last valid document remain readable, and no response or success is invented. Manual case read, open and resolve routes do not depend on the defender adapter.
- This proves the local synthetic turn boundary only. It does not prove a private defender origin, hosted inference, Gate G, business actions, grants, case updates by a defender, cancellation wiring, a scheduler, takeover/revocation/split handling beyond changed case/observation snapshots, or final P06 acceptance. The fixture adapter is not a live investigation.
