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
| `bin/ares-backup-export.py` | Streams one consistent encrypted-ready backup tar.gz to stdout. |
| `mac/ares-alert` | The single alert sink. Writes JSONL history, system log and a desktop notification. |
| `mac/ares-hostwatch.py` | Runs every 5 minutes, reads the host snapshot over SSH and evaluates the alert categories. |
| `mac/ares-backup.py` | Daily off-host encrypted backup with manifest/checksum verification, retention and failure alerts. |
| `mac/ares-restore-verify.py` | Rehearses a restore of one encrypted snapshot into isolated local Docker containers and compares restored counts. |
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
| Zammad, PostgreSQL, Redis and memcached | 9 GiB | 1.9 cores | 768 DB/app, 512 cache |
| Kill Bill, Formance and their databases | 4 GiB | 2.0 cores | 768 |
| Stalwart and Mailpit | 1.5 GiB | 1.0 core | 512, 256 |
| P09 bridge database | 0.375 GiB | 0.25 core | 512 |
| P04 PostgreSQL (agent state database) | 0.5 GiB | 0.25 core | 128 |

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

## Known limits and remaining gaps

- Zammad search (Elasticsearch) is not enabled in this deployment. The
  required search service and `vm.max_map_count` tuning remain a gap for the
  full Zammad workflow and are reported honestly rather than counted as proof.
- Keycloak and Nextcloud are not present in this Composed lab; identity is
  provided by the existing ARES/Railway path.
- Host connector, settlement worker, OpenRig daemon and Hermes timer run as
  host processes outside Compose, so they are observed and alerted on but are
  not cgroup-limited by this project and do not auto-start from the boot unit.
- Mailpit is ephemeral and not backed up by design; Stalwart's message size
  and retention settings are embedded in its RocksDB data store and are not
  modified here (image defaults: 75 MB maximum message size, 5-day queue
  expiry).
- OpenRig seats require the documented fresh-seat recovery after a host
  reboot; automatic seat resume is not claimed.
- V1-07 qualifying coverage and V1-08 authorized public test interface are
  open gates outside this host deployment work.
