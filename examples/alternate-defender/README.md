# Alternate defender example

`server.mjs` is a standalone alternate defender for the ARES public defender contract v1.0. It is plain Node.js with no dependency on ARES packages, TypeScript, a model provider or Zoltra code. A separate process implements the HTTP turn contract and proves a non-Zoltra reader can complete synthetic turns on an isolated lab.

## What it implements

- `PUT /v1/labs/:lab/turns/:turn` with `Authorization: Bearer <token>`. It validates the packet envelope (`v`, matching lab and turn, `kind` `observe` or `message`, bounded observations, UTC timestamps, message conversation ids), stores the turn and returns `202` with an `accepted` `TurnDocument`. Repeating the same packet returns `200` with the stored document; a different body under the same turn id returns `409`.
- `GET /v1/labs/:lab/turns/:turn` returns the stored document. Before the configured processing delay it stays `accepted`; after the delay it returns `200` with one completed `Finding` (citing the first packet observation and matching its subject) or one completed `Message` (matching the packet thread and message ids and citing packet observation refs). Unknown turn ids return `404`.
- `DELETE /v1/labs/:lab/turns/:turn` cancels an accepted or running turn with a `cancelled` document and returns `200`. It never removes the turn and is not a rollback.
- Wrong or missing credentials return `401`; a turn outside the configured lab allowlist returns `403`; malformed packets return `422`; bodies over 256 KiB return `413`.

Turn state is held in process memory. ARES persists each turn and packet, so a restarted example process answers `404` to an old turn and ARES resubmits the same persisted packet through the recovery path. The example does not implement action or tool turns and makes no model inference.

## Run it

```sh
ARES_ALT_DEFENDER_TOKEN='replace-with-16-or-more-characters' \
ARES_ALT_DEFENDER_LAB='copperline' \
ARES_ALT_DEFENDER_PORT=8787 \
node examples/alternate-defender/server.mjs
```

| Environment variable | Meaning |
| --- | --- |
| `ARES_ALT_DEFENDER_TOKEN` | Required shared bearer token, at least 16 characters. The same value is configured on ARES as `ARES_DEFENDER_TOKEN`. |
| `ARES_ALT_DEFENDER_LAB` | Optional lab id allowlist. When unset any lab path id is accepted. |
| `ARES_ALT_DEFENDER_HOST` | Bind address, default `127.0.0.1`. |
| `ARES_ALT_DEFENDER_PORT` | Bind port, default `8787`; `0` picks a free port and prints it in the ready line. |
| `ARES_ALT_DEFENDER_DELAY_MS` | Processing delay before a poll completes an accepted turn, default `0`. |

On startup it prints one JSON ready line (`{"status":"ready","origin":"http://127.0.0.1:8787",...}`) on stdout. Each turn request logs one JSON line on stderr with method, turn, HTTP status and document status. The token is never logged.

To connect ARES to an alternate defender, configure the hosted or local worker with `ARES_DEFENDER_ORIGIN` (for example `http://127.0.0.1:8787`) and `ARES_DEFENDER_TOKEN` (the same token). The worker sends every persisted turn over the public contract; no ARES internals, provider changes or private shortcut are needed.

## Check it

```sh
npm run test:p12:alternate-defender
```

The check builds the repository, starts `server.mjs` as a separate child process, starts a disposable socket-only PostgreSQL cluster and uses the real hosted app, `HttpDefenderAdapter`, `DefenderTurns`, `DefenderBatches` and `runWorkerTick` on an isolated synthetic lab with fixture identity. It verifies:

1. A connector observation wakes the worker, which sends `PUT`; the response is `202 accepted` and the stored turn document is `accepted`.
2. A direct HTTP poll before the delay returns `accepted`; after the delay the same turn id returns a completed closed-world `Finding` citing the observation and matching its subject.
3. The next worker tick polls the turn, stores `result.state: "applied"` once, advances the source cursor, and the attributed result appears on Shift and in the case observe-turn view.
4. A chat message turn completes with a closed-world `Message` and the read-only defender reply is persisted with `can_approve: false`.
5. `DELETE` on an accepted manual turn returns a cancelled document.

Set `ARES_ALT_DEFENDER_RECEIPT` to a file path to write a JSON receipt of the run. The check uses scratch loopback processes only: no hosted deployment, production provider, real credential, email or external network is contacted. The human manual path (working without any defender) is proven separately by the clean self-host walkthrough (`npm run walkthrough`) and the hosted manual-mode evidence; this check does not repeat it.
