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
| `POST /api/v1/cases`, `GET /api/v1/cases/:id` | Link scoped evidence and read case history |
| `POST /api/v1/cases/:id/changes` | Case owner records a revision-checked disposition; repeat the same request ID and body to read the original receipt |
| `Store.ingest` | In-process connector boundary; scope comes from its bound identity, not the payload |
| `ExampleDefender` | Read-only contract fixture for one observation; no server, action requests, case changes or live work |

The local defender turn, cross-case link, source-backed job chain and scoped staff question slice is documented in [local-p06.md](local-p06.md) and checked with `npm run test:p06`.

The P01 fixture does not implement a live connector, a hosted identity adapter, a defender worker, authorization grants for business actions, or the full analyst UI.

Implementation references: [Fastify request validation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/), [in-process testing](https://fastify.dev/docs/latest/Guides/Testing/), [node-postgres transactions](https://node-postgres.com/features/transactions), and [PostgreSQL 16 cluster control](https://www.postgresql.org/docs/16/app-pg-ctl.html).
