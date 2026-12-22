# P04 native timer operator setup

One narrow operator setup connects the reviewed `apps/p04/tick-to-queue.ts` command to Hermes v0.23.4's native cron scheduler. It adds one `--no-agent` Hermes cron job and a small shell adapter; it adds no scheduler, no always-on inference worker, no provider or model settings, and no nudge. A queued row is not a seat wake or business completion.

## Files

- `tick-to-queue-cron.sh` — script Hermes cron runs. It sources `tick-to-queue.env`, then executes `node <repo>/dist/apps/p04/tick-to-queue.js` with the configured database, lab, seat and rig flags. It sends no model call and adds no flags of its own.
- `tick-to-queue.env.example` — operator config template. Hermes cron passes no script arguments, so the paths and names live here.

## Install

From the repository root, build the compiled entrypoint first (`npm run build`). Pick the `HERMES_HOME` of the profile that will own the job (a dedicated timer profile or the lab's existing profile), then copy both files into its `scripts/` directory and edit the env file:

```sh
export HERMES_HOME=/path/to/hermes-profile
mkdir -p "$HERMES_HOME/scripts"
cp deploy/p04/timer/tick-to-queue-cron.sh "$HERMES_HOME/scripts/tick-to-queue-cron.sh"
cp deploy/p04/timer/tick-to-queue.env.example "$HERMES_HOME/scripts/tick-to-queue.env"
chmod 700 "$HERMES_HOME/scripts/tick-to-queue-cron.sh"
chmod 600 "$HERMES_HOME/scripts/tick-to-queue.env"
# edit "$HERMES_HOME/scripts/tick-to-queue.env": repo, node, PostgreSQL socket/port/user/database, lab id, pinned rig CLI
```

Hermes only runs cron scripts that resolve inside `$HERMES_HOME/scripts/`, so copy the adapter there rather than symlinking it. The env file is plain `KEY='value'` shell syntax. `ARES_P04_NODE` is optional and defaults to `node` on the job's sanitized `PATH`; the template sets an absolute node path. `ARES_P04_SEATS_FILE` defaults to `config/p04-seats.json` in the repo, and `ARES_P04_QUEUE_SOURCE` defaults to the entrypoint's own `ares-p04-tick-to-queue@external`; leave the optional overrides unset unless needed.

Register one no-agent job in that home:

```sh
hermes cron create \
  --name ares-p04-tick-to-queue --no-agent \
  --script tick-to-queue-cron.sh --deliver local --catch-up off \
  '* * * * *'
```

The `--no-agent` flag skips the LLM: the script is the whole job and its stdout is recorded in the profile's local cron output (`cron/output/<job-id>/`), with nothing sent to another channel. `--catch-up off` skips missed slots; the next tick still processes every persisted outstanding obligation. Hermes reports "Scheduler is not ready" when no gateway or fresh ticker heartbeat serves the profile; that is a readiness warning, not a job error.

## Tick mechanism

Hermes's native scheduler fires due jobs on a tick. If a Hermes gateway or in-process ticker serves this `HERMES_HOME`, it ticks the store itself. Otherwise the host's existing timer calls Hermes's external-scheduler entry with the same `HOME` and `HERMES_HOME` (for example one system cron line per minute):

```sh
* * * * * HOME=/path/to/user-home HERMES_HOME=/path/to/hermes-profile /path/to/hermes cron tick
```

Do not add a second scheduler or a watcher loop. Inspect runs with `hermes cron list`, `hermes cron runs`, and `$HERMES_HOME/cron/output/<job-id>/`.

## What this proves and what it does not

Each fired job runs one `tickResponsibilities()` on the coordinator's UTC clock and delivers every persisted outstanding obligation as its stable `qitem-p04-<obligation_id>` item to the owner's seat with `--no-nudge`. A quiet tick makes no queue call; a repeat tick re-offers the same queue item id and adds no row. The obligation stays `outstanding` until its owner resolves it; no seat is nudged or started.

This setup is proven in a disposable local run with no model: a due Hermes cron tick fired the job and posted exactly one correctly addressed queue item, and a second scheduled tick left exactly one item. Timed seat wake, unattended inference, hosted deployment and Gate G remain separate and unproven here. See `docs/local-p04.md` for the entrypoint contract.
