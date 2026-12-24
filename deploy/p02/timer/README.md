# P02 native collector timer operator setup

One narrow operator setup connects the reviewed `apps/p02/native-collect.ts` command to the existing Hermes v0.23.4 native cron scheduler that already runs the lab's persistent timer. It adds one `--no-agent` Hermes cron job and a small shell adapter; it adds no queue service, no scheduler, no always-on inference worker, no provider or model settings and no nudge. The native sensor flow becomes an ongoing service: each fired tick reads the configured native sources through their supported interfaces, appends only records whose native id is not already in the per-source durable arrival ledger, and leaves the accepted checkpoint and ledger in the source's private state directory.

## Files

- `native-collect-cron.sh` — script Hermes cron runs. It sources `native-collect.env`, then executes `node <repo>/dist/apps/p02/native-collect.js <private config path>`. It sends no model call and adds no flags of its own.
- `native-collect.env.example` — operator config template. Hermes cron passes no script arguments, so the repo, node and private config paths live here.

The private collector config is the existing JSON config read by `loadNativeConfig` (mode `0600`, owned by the job user, outside the repository). It holds the fixed HTTPS origin, each source's scoped bearer token and connection settings. Tokens are never placed in the env file, cron output or observation facts.

## Install

From the repository root, build the compiled entrypoint first (`npm run build`). Pick the `HERMES_HOME` of the profile that owns the lab's timer job, copy both files into its `scripts/` directory and edit the env file:

```sh
export HERMES_HOME=/path/to/hermes-profile
mkdir -p "$HERMES_HOME/scripts"
cp deploy/p02/timer/native-collect-cron.sh "$HERMES_HOME/scripts/native-collect-cron.sh"
cp deploy/p02/timer/native-collect.env.example "$HERMES_HOME/scripts/native-collect.env"
chmod 700 "$HERMES_HOME/scripts/native-collect-cron.sh"
chmod 600 "$HERMES_HOME/scripts/native-collect.env"
# edit "$HERMES_HOME/scripts/native-collect.env": repo, node and private config path
```

Hermes only runs cron scripts that resolve inside `$HERMES_HOME/scripts/`, so copy the adapter there rather than symlinking it. `ARES_P02_NODE` is optional and defaults to `node` on the job's sanitized `PATH`; the template sets an absolute node path.

Register one no-agent job in that home:

```sh
hermes cron create \
  --name ares-p02-native-collect --no-agent \
  --script native-collect-cron.sh --deliver local --catch-up off \
  '* * * * *'
```

The `--no-agent` flag skips the LLM: the script is the whole job and its stdout is recorded in the profile's local cron output (`cron/output/<job-id>/`), with nothing sent to another channel. `--catch-up off` skips missed slots; the next tick still reconciles every configured source from its durable ledger. Do not add a second scheduler or a watcher loop. Inspect runs with `hermes cron list`, `hermes cron runs` and `$HERMES_HOME/cron/output/<job-id>/`.

## Tick mechanism and continuity

Each fired job runs `native-collect` over every configured source. The collector reads each source with supported pagination (ERPNext `limit_start` pages, Zammad `page` pages, JMAP `Email/query` position pages) and fails closed on a stalled or capped page instead of silently importing a truncated list. For each source:

- The first run on a state directory without a ledger seeds it from the accepted checkpoint when the snapshot prefix still matches the checkpoint observation; a mismatch fails closed.
- Known native ids with unchanged content are skipped, known ids whose content changed in place are reported as `changed_known` without replay, and new native ids or late arrivals append at the accepted cursor.
- Updated ERP snapshots upload the new revision with a continuing per-subject revision carried by the ledger, even though the ERP list exposes only the current row.
- A crash between an accepted upload and the ledger write reconciles exactly one accepted checkpoint record on the next run.
- Each run reports per-source counts including `uploaded`, `skipped`, `changed_known`, `cursor`, `total` and `acknowledged` limitation codes (current snapshot only, excluded private content, unavailable native history).

The timer compiles no new queue service and starts no new daemon. It relies on the same host cron line that ticks Hermes every minute, as described in `deploy/p04/timer/README.md`. A successful tick is sensor continuity evidence only; it is not a detection, an action or final V1 acceptance.

### Keycloak identity source

The existing identity stream can also read the lab's loopback Keycloak
service. Set the optional `sources.identity.keycloak` object with `port`,
`realm`, `client_id`, absolute owner-only `secret_file` and `ca_file` paths,
and `accounts` (explicit site-local account UUIDs with `kind`: human or
service). Use a dedicated confidential service-account client with only
`realm-management`'s `view-events` and `view-users` roles. On Keycloak
26.8, assign its built-in `kc-admin-api` client scope for the required
Admin REST audience. Enable retained user and admin events without admin
representations; do not give the collector a realm administrator credential.

The collector verifies HTTPS to loopback using the supplied CA, reads only
the configured accounts' user events, filters admin history to those
account targets, and reads current effective realm roles separately.
Unscoped actors and historical role deltas remain unknown. It does not
publish session identifiers, IP addresses, payloads or credentials.
The identity cursor remains the same; no second scheduler or source
scope is required.

Reference: [Keycloak Admin REST API](https://www.keycloak.org/docs-api/latest/rest-api/index.html)
and [Keycloak upgrade guide](https://www.keycloak.org/docs/latest/upgrading/#admin-rest-api-now-enforces-an-audience-check).
