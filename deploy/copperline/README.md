# ARES Copperline host deployment

This directory is the public, secret-free operating shape for the Copperline
persistent lab on the company VPS. It is one Docker Compose project
(`ares-copperline`) with pinned images, external state volumes, loopback-only
service ports, explicit resource ceilings, health checks and log rotation,
plus the host export, Mac backup, isolated restore rehearsal and single alert
path used to operate it.

Nothing in this directory contains real credentials, host-local volume names,
private bind paths or the private project `.env`. Those live only in the
operator project directory on the host in untracked files with mode 0600.

## Files

| Path | Purpose |
|---|---|
| `compose.yaml` | One Compose project with every Copperline service, image digest, network, volume mapping, health check, restart policy and resource limit. |
| `env.example` | Public variable-name template for the untracked project `.env`; placeholders only. |
| `daemon.json` | Docker Engine default `json-file` log rotation (10 MB, 3 files). |
| `ares-copperline.service` | Minimal systemd boot unit that runs `docker compose up -d --remove-orphans`. |
| `host/journald.conf` | Journald retention cap (1 GB, 30 days). |
| `bin/bench-start.sh` | Starts one Frappe/ERPNext bench container with the flow server and gunicorn in the foreground so Docker log rotation bounds its output. |
| `bin/ares-host-status.py` | Read-only host snapshot: disk/inodes, OOM journal lines, Compose containers and limits/health, systemd units, Hermes timer jobs, crontab, host worker processes and OpenRig port. |
| `bin/ares-backup-export.py` | Streams one consistent encrypted-ready backup tar.gz to stdout. Restarts netns dependents (`NETNS_DEPENDENTS`) after their owner restarts. |
| `bin/ares-composed-restore.py` | Host-side builder of one isolated copy of the compose world from a verified snapshot, with readbacks, isolation checks and teardown. |
| `bin/openrig-daemon-foreground.sh` | Foreground OpenRig daemon entry for systemd. Sources the private env file without printing it. |
| `systemd/` | Slice and service units for the OpenRig daemon, connector worker and settlement worker (P15). |
| `mac/ares-alert` | The single alert sink. Writes JSONL history, system log and a desktop notification. |
| `mac/ares-hostwatch.py` | Runs every 5 minutes, reads the host snapshot over SSH and evaluates the alert categories. |
| `mac/ares-backup.py` | Daily off-host encrypted backup with manifest/checksum verification, retention and failure alerts. |
| `mac/ares-restore-verify.py` | Rehearses a restore of one encrypted snapshot into isolated local Docker containers and compares restored counts. `--composed-host` builds the isolated composed world on the host and sets availability only from its receipt. |
| `mac/install-mac.py` | Installs the Mac scripts and renders/bootstraps the two `launchd` agents. |
| `mac/com.ares.copperline.hostwatch.plist.in` | Watcher launchd template (every 300 seconds). |
| `mac/com.ares.copperline.backup.plist.in` | Backup launchd template (daily 03:15 local time). |

## Host shape

The operator project directory is `/opt/ares/copperline` (public files plus
private configuration). Layout:

- `compose.yaml`, `bin/`, `config/` and this README from this directory.
- `.env` from `env.example` filled with preserved external volume names, the
  operator project directory, the private P04 PostgreSQL socket directory and
  the existing Formance database password. Mode 0600.
- `private/env/<service>.env` copied from each preserved container's exact
  environment in raw Compose env-file format. Mode 0600.
- `config/formance/Caddyfile` and `config/stalwart-config.json` copied from
  the previous host bind mounts.

Every image is referenced by registry digest with `pull_policy: never`, so a
reboot or `docker compose up -d` never pulls or rebuilds silently. All state
volumes are `external: true` named volumes, distinct per database and
application. Existing lab networks are external too, preserving static
addresses and aliases across recreated containers.

Published ports bind `127.0.0.1` only: ERPNext benches 18080/18180, Zammad
18090, Kill Bill 18181, Formance gateway 18182 and ledger 18183, and the P09
bridge database 18184. No database, mail, Keycloak or admin UI port is
published; P04 PostgreSQL uses a private Unix socket directory bind and
`network_mode: none`. No container is privileged, mounts the Docker socket or
gets a broad host-directory mount.

State that previously lived in an old container's writable layer is copied
into named volumes before the old container is replaced:

- `ares-copperline-p03-bench-state` and `ares-copperline-p09-bench-state`
  from `/home/frappe/frappe-bench/p03` and `/home/frappe/frappe-bench/p09`.
- `ares-copperline-kb-bundles`, `ares-copperline-kb-config` and
  `ares-copperline-kb-tomcat-conf` from the Kill Bill paths.
- `ares-copperline-zammad-storage` (empty on the old host) and
  `ares-copperline-zammad-redis` (old Redis data if present).

Existing named or anonymous volumes are attached by their exact old names
through the untracked project `.env`.

### Resource ceilings and CPU priority

Hard memory, CPU and PID limits are set per service. Group totals are inside
the planning envelope:

| Group | Memory ceiling | CPU ceiling | CPU shares |
|---|---:|---:|---:|
| P03 and P09 ERPNext benches, MariaDB and Redis | 6.75 GiB | 3.68 cores | 1024 DB/app, 512 Redis |
| Zammad, PostgreSQL, Redis, memcached and Elasticsearch | 9 GiB | 2.35 cores | 768 DB/app, 512 cache |
| Kill Bill, Formance and their databases | 4 GiB | 2.0 cores | 768 |
| Stalwart and Mailpit | 1.5 GiB | 1.0 core | 512, 256 |
| P09 bridge database | 0.375 GiB | 0.25 core | 512 |
| P04 PostgreSQL (agent state database) | 0.5 GiB | 0.25 core | 128 |

Zammad's Redis is capped at 0.5 core. At 0.15 core its event loop starved under
shared host load, and Zammad's Rails maintenance thread and scheduler died on
Redis read timeouts. Do not lower it to fix a memory or CPU alarm without
re-running the search and identity proofs.

Business databases and applications have higher CPU shares than P04 and the
mail sink. Host worker processes (connector, settlement worker, OpenRig daemon
and Hermes timer) run outside Compose and are not cgroup-limited by this
project; see Known limits.

Every long-running service has a working health check, `restart:
unless-stopped`, and `depends_on: condition: service_healthy` where startup
depends on a database or Redis. The one-shot Zammad init service is behind the
`init` profile and is not started by the boot unit. A health check reports
health only; persistent failures are surfaced by the alert watcher rather
than a custom supervisor.

Docker logs use `json-file` rotation at 10 MB x 3 files per container, set in
both the Compose logging default and `/etc/docker/daemon.json`. Host-owned
logs (Hermes timer and worker logs) are rotated by `/etc/logrotate.d/ares-copperline`
and journald is capped by `/etc/systemd/journald.conf.d/ares.conf`. Mailpit
is an ephemeral bounded sink with no volume; set its env file to
`MP_MAX_MESSAGES=100`, `MP_MAX_AGE=7d` and `MP_MAX_MESSAGE_SIZE=25` so captures
are never an archive. Stalwart's data store is RocksDB; its server settings
are stored inside that database, so this deployment leaves the existing
store configuration unchanged and records the image defaults (75 MB maximum
message size and 5-day queue expiry) in the gaps section below.

### Boot unit

Install `/etc/systemd/system/ares-copperline.service`, reload systemd and
enable `containerd.service`, `docker.service` and `ares-copperline.service`.
The unit runs `docker compose up -d --remove-orphans` from
`/opt/ares/copperline` after Docker starts. It does not start host workers,
OpenRig, agent seats or the Hermes crontab line; those follow the recovery
runbook.

## Single alert path

`mac/ares-hostwatch.py` runs every 5 minutes on the backup Mac. It reads one
read-only JSON snapshot from the host over SSH and evaluates:

- host availability (SSH/status failure, recovery recorded);
- root disk and inode use (warn at 70%, critical at 80%);
- kernel OOM lines (baseline per boot ID plus a recent 15-minute window);
- persistent Compose service failure (two consecutive unhealthy or missing
  checks, plus container restart-count increases);
- checkpoint lag (Hermes timer job age over 600 seconds or non-ok status,
  missing Hermes crontab line, missing connector or settlement worker, missing
  OpenRig process or port);
- backup age (no completed snapshot or newest snapshot older than 26 hours).

Each alert is delivered through `mac/ares-alert` with one of the fixed
categories: `host_availability`, `disk`, `inodes`, `oom`, `service_failure`,
`checkpoint_lag`, `backup_age`, `backup_failure`,
`restore_verification_failure`. The sink appends JSONL to
`<root>/alerts/alerts.jsonl` (mode 0600), logs through `logger` and posts a
desktop notification unless `ARES_ALERT_DISABLE_UI=1`. Repeated identical
alerts are suppressed per check for 6 to 12 hours; the watcher state is kept
in `<root>/state/hostwatch.json` and its log rotates at 1 MB.

Install on the backup Mac with:

```
python3 mac/install-mac.py --load
```

It copies the scripts into `<root>/bin`, creates the directory layout, renders
the two launchd plists with this Mac's Python and GPG paths and bootstraps
them into the current GUI session. The default root is
`~/.ares-p02-backup`; the SSH alias defaults to `copperline` and can be
overridden with `--host` or `ARES_COPPERLINE_HOST`. The backup Mac must be
able to run `ssh copperline` non-interactively.

## Daily encrypted off-host backup

The host export (`bin/ares-backup-export.py`) runs as the operator user on
Copperline. It takes a non-blocking lock, stops one application group at a
time only while capturing that owner's consistent state, then restarts and
waits for health:

- MariaDB exports: P03 ERPNext (`org_a`, `org_b`, `copperline_operator`),
  P09 ERPNext (`copperline_operator`) and Kill Bill (`killbill`, `kaui`) via
  `mariadb-dump --single-transaction --routines --triggers --events`.
  Each MariaDB container also exports its database accounts, host patterns and
  grants with `mariadb-dump --system=users` (`db/<key>.users.sql`, password
  hashes included, no table data). Without it, a restored app cannot log in to
  its own database.
- PostgreSQL exports: Zammad, Formance, P09 bridge (MVCC dump, worker not
  stopped) and P04 over its private Unix socket via `pg_dump --no-owner
  --no-privileges`.
- Persistent volume files captured while the owning app container is stopped:
  P03/P09 sites, logs and bench-state; Kill Bill bundles, config and Tomcat
  conf; Zammad storage; Stalwart data and `/etc/stalwart`.
- Host-owned state: OpenRig SQLite via the SQLite online backup API plus the
  rest of its home (excluding WAL/SHM), Hermes timer and connector state,
  host scripts and stage state excluding node_modules and large archives,
  `/opt/ares/zammad`, `/opt/ares/copperline`, Docker daemon config, systemd
  unit, logrotate/journald configs, crontab and enabled-unit lines.
- `MANIFEST.json` records app/image versions, container state, database and
  volume entries, real row/table counts and every file checksum plus symlink
  targets. `manifest.sha256` hashes `MANIFEST.json`.

The export writes progress to stderr and the gzip tar stream to stdout. No
live database directory is copied. Mailpit is an ephemeral sink and is not
backed up.

The Mac backup job (`mac/ares-backup.py`) streams that SSH stdout directly
into `gpg --encrypt` for the existing backup recipient, so plaintext never
touches local disk. It verifies the ciphertext by decrypting it in memory,
checking `manifest.sha256`, every listed file checksum/size and symlink
target, then atomically publishes `snapshots/<stamp>/backup.tar.gpg` with
`snapshot.json`. Retention keeps the newest snapshot in each of the last 7
daily, 4 weekly and 3 monthly buckets and removes stale partial snapshots
older than one day. Any failure removes the partial, logs and alerts via
`backup_failure`. The historical P02 backup files under the root are
untouched by these jobs.

### Restore rehearsal

`mac/ares-restore-verify.py` decrypts the selected (or newest) snapshot into
a private temporary directory under the backup root, re-verifies the manifest
and every file checksum, extracts regular files safely, then loads every
database dump into throwaway Docker database containers with `--network none`
using the exact pinned MariaDB and PostgreSQL images from `compose.yaml`. It
compares real restored table and row counts with `MANIFEST.json`
`state_counts`, checks the OpenRig SQLite copy with `integrity_check` and
table counts, and checks connector native-state ledgers are present. All
throwaway containers and plaintext temporary files are removed afterwards.

A passing database-only run is labelled `scope: database_restore_only` with
`environment_available: false`. Row counts, file checksums and ledgers prove
the data restores; they do not start an app, so they never make the world
available.

`environment_available: true` needs a composed-world run. With
`--composed-host copperline` the verifier streams the verified plaintext tree
to the lab host, and `bin/ares-composed-restore.py run` builds one isolated
copy of the compose world:

- every volume and network is named `ares-restore-<run>-<name>`, networks are
  `internal`, and no restored service publishes a host port;
- bind mounts are rewritten to the snapshot's own copies. A bind that would
  point at live state is refused, and the Postgres socket dir is replaced by a
  run-local one, so the live OpenRig socket is never shared;
- database dumps load into fresh database containers, and the same row counts
  are checked against `state_counts`. Database accounts load first. Their IPv4
  host patterns become `%` because the isolated network has new addresses, and
  every application account from the dump must exist afterwards;
- apps start and readbacks run (Keycloak discovery, Zammad HTTP, ERPNext ping,
  Formance ledger health, healthchecks of the rest). Elasticsearch is excluded:
  it is derived search state and is rebuilt only in the live world;
- the connector is not part of the compose project and is never started;
- teardown removes only the run's containers, volumes and networks, and moves
  the plaintext run directory into the junk drawer on the host. Nothing is
  deleted.

The verifier accepts the composed result only when every required check in
`REQUIRED_COMPOSED_CHECKS` is true for the same snapshot and manifest. The
runner also keeps its receipt as `receipt.json` in its run folder. If the ssh
stream stays open after the remote run has ended, the verifier stops that
client and reads the saved receipt before teardown.

A failure writes `state/restore-status.json` with `restore_ok: false` and
`environment_available: false`, and alerts through
`restore_verification_failure`. While that status is unavailable, the
restored world must not accept agent, connector or hosted actions; preserve
the failed receipt and ciphertext for diagnosis and retry from a known-good
snapshot into a clean destination. Never replay a payment or release.

## Reboot and recovery runbook

1. Pause new autonomous effects: stop the host connector and settlement tmux
   sessions and remove the Hermes crontab line after saving it; stop OpenRig
   (`rig down copperline --yes --json`, then `rig daemon stop`).
2. Run a fresh encrypted backup and verify its snapshot. Keep the previous
   snapshot until the new one is verified.
3. Reboot the host. On boot, Docker and `ares-copperline.service` start all
   23 persistent Compose services.
4. Verify the new boot ID, all services healthy, memory/CPU/PID limits and
   logs active, and preserved records/cursors/checkpoint/scheduler state.
5. Restore the saved Hermes crontab line and the connector and settlement
   tmux sessions. Start the OpenRig daemon with its existing start script.
6. Agent seats do not auto-resume. If a seat process is absent, report it as
   stopped and use the tested fresh-seat launch path (`rig seat launch <seat>
   --fresh ...`) rather than claiming automatic resume. Verify fresh readback
   and no duplicate business effects before resuming work.

## Tests and public checks

Run from the repository root:

```
python3 -B -m unittest discover -s tests -v
python3 -B scripts/check-public-tree.py
git diff --cached --check
```

`tests/test_copperline_deploy.py` is stdlib-only and covers Compose pins and
constraints, loopback ports, dependencies, logging, retention, manifest and
checksum verification, tamper rejection, hostwatch check thresholds and
dedupe, the alert sink, host-status parsing, export copy/filter/SQLite and
manifest helpers, restore helpers, and launchd template rendering.

## Staff identity, search and supervised host services (P15)

- **Keycloak 26.8.3** (pinned digest) with its own PostgreSQL. Realm
  `copperline-staff` and public PKCE client `zammad-staff` back Zammad's native
  OIDC sign-in. Keycloak shares the Zammad railsserver network namespace
  (`network_mode: service:ares-p03-zammad-railsserver`) so the lab issuer
  `https://127.0.0.1:18185/realms/copperline-staff` resolves inside Zammad.
  Restarting the railsserver container detaches Keycloak from the new namespace,
  so Keycloak must be restarted with it. The backup export does this itself
  (`NETNS_DEPENDENTS`).
- **Zammad search** runs on pinned Elasticsearch 9.6.0 with `zammad-scheduler`
  for background index updates. Native ticket search and global search return
  new tickets from Zammad's own API.
- **Lab TLS material** (Keycloak certificate and the Zammad CA bundle) lives in
  read-only volumes that the snapshot archives as `keycloak_tls` and `zammad_ca`.
  A restored world cannot start Keycloak without them.
- **Offboarding proof.** Keycloak logout-all and user disable revoke the
  Zammad session, and a fresh sign-in is refused while other agents keep
  signing in. The proof uses a dedicated test user, never the connector's
  account.
- **Host services under systemd.** `ares-openrig-daemon.service` runs in
  `ares-agents.slice` (6 GB, 3 cores). `ares-connector-worker.service` and
  `ares-settlement-worker.service` run in `ares-connector.slice` (512 MB,
  0.5 core). Each unit uses `Restart=always`. The daemon starts through
  `bin/openrig-daemon-foreground.sh`, which sources the private env file without
  printing it. Seats still need the fresh-seat recovery; agent sessions are not
  resumed.

## Known limits and remaining gaps

- Zammad search runs on Elasticsearch (see P15 below). Elasticsearch is derived
  state, is excluded from the composed restore, and is rebuilt in the live
  world only. Search is not claimed for the restored world.
- Nextcloud and Forgejo are not part of this lab (not required by P15).
- The connector worker, settlement worker and OpenRig daemon are host services
  under systemd units with cgroup caps (see P15 below). Their scheduled work is
  observed and alerted on; agent sessions do not auto-resume after a restart.
- Mailpit is ephemeral and not backed up by design; Stalwart's message size
  and retention settings are embedded in its RocksDB data store and are not
  modified here (image defaults: 75 MB maximum message size, 5-day queue
  expiry).
- OpenRig seats require the documented fresh-seat recovery after a host
  reboot; automatic seat resume is not claimed.
- V1-07 qualifying coverage and V1-08 authorized public test interface are
  open gates outside this host deployment work.
