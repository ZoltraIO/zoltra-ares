# Zoltra ARES

**Autonomous Response Evaluation System**

ARES is a defensive security operations lab for protecting a working fictional business at machine speed, with a human in command.

The lab source is open and designed to work by hand or with a defender you bring yourself. Zoltra is an optional proprietary defender. It lives outside this repository and will connect through the same lab API as any other defender.

> **Status: hosted shift at `ares.zoltra.io`, hosted and local frozen explorer, and local manual case available.** The hosted worker and private lab defender are deployed; full V1-01 through V1-08 acceptance remains open (V1-01 through V1-06 accepted, V1-07 qualifying coverage 0 detected tactics, V1-08 parked). See [docs/local-p11.md](docs/local-p11.md) for the hosted P11 slice and its limits.

## The company you will be defending

Copperline is a fictional company that is supposed to stay busy. People there will have work to finish, and a careless containment decision should get in their way. Locking an account might stop an intruder. It might also stop payroll.

All Copperline people, messages and records will be synthetic. The consequences inside the lab are meant to be real: if an action breaks a business process, the process stays broken until someone fixes it.

An analyst working one hard case should be able to come back to one clear exception, with their draft intact and the investigation where they left it. We would rather reduce the decisions and cleanup around an incident than add another queue to watch.

## How it is meant to fit together

```text
enterprise evidence
        |
        v
    Operations  <---- lab API ---->  defender
        |                            (manual, your own, or Zoltra)
        v
  allowed action
        |
        v
  observed effects
```

Operations is the planned workspace where people review evidence, set authority and make decisions. A defender can investigate and request actions. The lab decides whether an action is permitted, then records what happened.

The request, authorization, execution, effect, business impact and later recheck are separate facts. If the result is unknown, ARES should say unknown. It should not call that a success.

## Three ways in

| Path | What it is for | Status |
| --- | --- | --- |
| Anonymous frozen explorer | Look through one completed, redacted case without an account | Available hosted at `https://ares.zoltra.io/explore` (JSON at `/showcase`) and locally. Read-only frozen snapshot; no cookies, live lab, writes or model calls. |
| Hosted shift | Work a shift at `https://ares.zoltra.io/shift` after a Zoltra signup or sign-in, with no invite, allowlist or workspace setup | Hosted sign-in, first-entry operator access, case claim, peer-visible display names, durable worker and private lab defender are live. V1-01 through V1-06 are accepted in the live lab evidence; V1-07 qualifying coverage remains open at 0 detected tactics; V1-08 is parked. |
| Self-hosted lab | Investigate manually today, or connect your own defender | Manual case available now. The publisher-neutral defender contract is implemented by an example alternate defender process in [examples/alternate-defender/](examples/alternate-defender/README.md) and checked on an isolated synthetic lab with `npm run test:p12:alternate-defender`. The hosted private defender remains live. |

The frozen explorer runs locally after the quick start below. Its committed snapshot is the approved, redacted delegated export; no export step is needed to serve it:

```sh
npm run build
node dist/apps/explorer/serve.js --port 4317
```

Open `http://127.0.0.1:4317/explore`, or the hosted snapshot at `https://ares.zoltra.io/explore` (bundle JSON at `https://ares.zoltra.io/showcase`). The page serves only its own static files and cannot read the live lab, write data or call a model. The files, route names and the separate local synthetic fixture exporter are described in [apps/explorer/README.md](apps/explorer/README.md). The hosted shift starts at `https://ares.zoltra.io/shift`.

## Quick start

Run from a clean clone of this repository as a non-root user. The manual case and the local console tests have been run with Node 24.11.1, npm 11.6.2 and PostgreSQL 16.14 on macOS. The repository tooling checks also use Python 3.9.6, Git 2.51.1 and Gitleaks 8.30.1. The manual case needs Node, npm and PostgreSQL 16 with `initdb` and `pg_ctl` on your `PATH`. For a Homebrew installation of `postgresql@16`:

```sh
export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
```

You do not need a running PostgreSQL service, an environment variable for a database connection, a Zoltra key, a private registry, a hosted account or a model subscription.

**Storage and cost.** `npm ci` installs the locked npm dependencies. Each command starts a private scratch PostgreSQL cluster in a temporary directory and stops and removes it when the command finishes. That temporary cluster takes a small amount of local disk while the command runs. Nothing is billed and no model call is made. The full living workforce is planned and will require a configured inference path; that inference path and its cost are not part of the manual case.

**Config names.** The manual case and explorer need no config file or environment variable. The checked-in local configs live in `config/`: `p04-seats.json`, `p06-staff-questions.json`, `p10-freshness.json`, `p07-catalog/` and `gitleaks.toml`. Do not put secrets in the repository.

```sh
cd zoltra-ares
npm ci --ignore-scripts
npm run walkthrough
```

The walkthrough builds the code, starts a scratch database and runs one complete synthetic case. Each step prints as it happens, followed by a readback of the native invoice state, the peer invoice, the write count, the standing grant count and the handoff. The last line is `Walkthrough complete.` The command is manual mode with fixture data: it opens no HTTP server, performs no login, makes no inference call and contacts no real ERP.

**Stop.** The walkthrough and the explorer server are the only things that run, and neither keeps a background service. Press Ctrl+C to stop the explorer server. The walkthrough runs to completion on its own; Ctrl+C stops it and its cleanup stops the scratch database. No case survives exit because there is no persistent local database yet, so there is no stop step that could lose one.

**Backup and restore.** A local encrypted backup and clean-restore rehearsal for one synthetic receiver stream is documented in [docs/local-p02-backup.md](docs/local-p02-backup.md) and run with `npm run test:p02:backup`. It uses disposable credentials and scratch clusters. It is not a hosted backup or a whole-lab restore.

**Reset boundary.** The scratch PostgreSQL cluster is the only database these commands touch, and each command removes its own scratch cluster on exit. The hosted deployment uses its own separate ARES-only Railway project and database. Never run a delete, drop or reset command against a database you did not create for this lab.

The shorter invoice-dispute command is in the [local manual quickstart](docs/local-manual.md). For repository tooling checks, see [CONTRIBUTING.md](CONTRIBUTING.md#repository-checks).

## A complete case

Two different examples live in this repository. The terminal walkthrough is a synthetic case with fixture data and fake money. The committed frozen explorer snapshot is the approved, redacted delegated hold built offline from reviewed records. Neither contacts Zoltra or a real ERP.

**Committed explorer example (approved delegated export).** A customer dispute is recorded on supplier invoice `ACC-PINV-2026-00002` (`P11-SYN-TARGET-0001`, $240), where an approval on file names a different payee from the invoice record. An operator opens case `ref-001`. An owner-enabled standing grant (`authority-1`, revision 1) lets the defender agent's `bill.hold` run without a per-action decision; the connector applies the hold under `erp-finance-actor`, and a separate read under `erp-billing-actor` checks the invoice afterwards. A prior human hold (`prior-action-1`) and a refused request (`refused-action-1`) stay separate from the agent's hold (`delegated-action-1`). Later Finance (`finance-reviewer-1`) releases the hold under its own account with no payee confirmation recorded. Peer invoice `ACC-PINV-2026-00003` ($410) stays unpaid and payable, untouched. Five unknowns and the missing finding and handoff records are shown as gaps, not filled. The explorer shows this at `/explore`, `/showcase`, `#summary`, `#holds`, `#who`, `#approval`, `#release`, `#authority`, `#gaps` and `#source`.

**Terminal walkthrough example.** `npm run walkthrough` runs one synthetic case:

- **What was observed.** A billing clerk recorded a dispute on supplier invoice `PI-WIDE-0001`, with an approval on file that names a different payee from the current invoice record.
- **Why it relates.** The billed amount and invoice number match the same invoice record under the same organization.
- **What changed.** The operator opened a case from the evidence, recorded a finding citing that evidence, and requested a hold on the invoice. The request waited because no standing grant covered it. A lab owner approved it, and the bounded native hold ran and was read back from the invoice record.
- **Downstream proof.** After review, the operator requested a release of the hold this system placed. That also waited. The lab owner approved it, and the release was confirmed from native readback: the invoice is no longer on hold, its outstanding amount is unchanged, and the peer invoice `PI-LEGIT-0001` is untouched. Two native writes ran and no standing grant was used.
- **Business impact.** One invoice was paused before a payment run without moving money or changing any other invoice, then returned to its prior payable workflow state after review.
- **Human decision.** A lab owner approved one narrow hold and later the release. The operator recorded a shift handoff to the owner, the owner acknowledged it, and the case stays open for a fresh supplier confirmation.

A locally exported synthetic human example from `npm run explorer:export` shows the terminal walkthrough's facts at `#/explore`, `#/evidence`, `#/finding`, `#/actions` and `#/handoff`. The version 1.0 request and response contract is printed as JSON Schema by `npm run --silent contract:schemas` and described in [docs/local-manual.md](docs/local-manual.md).

## Scope of evidence

ARES pins a small local index of MITRE ATT&CK Enterprise v20.1 and MITRE ATLAS v2026.11 to describe observed behavior. Each mapping keeps its catalog version and points back to the observed evidence. The pinned sources, versions and notices are listed in [THIRD_PARTY.md](THIRD_PARTY.md).

A technique label, a static simulation replay score or a fixture-only record is not proof of coverage. The hosted coverage view reports qualifying coverage only from resolved detections over normal persisted lab ingress observations linked to an investigation case; it currently shows 0 qualifying tactics and keeps declared gaps open. Normal ingress also accepts narrow redacted native lab observation records from deployed lab systems (ERP, identity, ticketing, mail envelope metadata, agent work receipts and settlement). Mail collection records envelope metadata only and excludes message subjects, bodies and content. Persisted native records can verify declared telemetry-only rows, which are shown as telemetry present with no detection and never as detections. No leaderboard or comparison is claimed.

Everything shown in this repository is synthetic. Local tests and walkthroughs use scratch PostgreSQL clusters, a loopback fake ERP and fixture identity data. The hosted deployment at `ares.zoltra.io` adds the dedicated ARES WorkOS AuthKit sign-in, a private hosted PostgreSQL database, the lab-only key service, a durable worker and a private lab defender that runs outside this repository. Hosted inference works only through that key service for the fixed model. Full V1-01 through V1-08 shift acceptance remains open: V1-01 through V1-06 are accepted in the live lab evidence, V1-07 qualifying coverage is 0 detected tactics (deployed native lab observations verify telemetry-only rows where declared; no reviewed detector matches ordinary operations, and gaps stay open), and V1-08 is parked. The hosted deployment does not bundle a real ERP or mail server; the separate persistent lab runs native source collectors whose redacted observations reach hosted ingress. Repository releases use [local checks and independent review](CONTRIBUTING.md#repository-checks), not hosted CI.

## Architecture and operating guides

- [Local manual quickstart](docs/local-manual.md) and [local manual slice notes](docs/local-p10.md), with earlier slices in [local-p02.md](docs/local-p02.md), [local-p03.md](docs/local-p03.md), [local-p04.md](docs/local-p04.md), [local-p06.md](docs/local-p06.md), [local-p07.md](docs/local-p07.md), [local-p08.md](docs/local-p08.md), [local-p09.md](docs/local-p09.md) and [local-p11.md](docs/local-p11.md).
- [Local P12 continuity harness](docs/local-p12.md): the invited-analyst journey and continuity under process restart, worker kill and PostgreSQL restore, run with `npm run test:p12`; the alternate-defender contract check is run with `npm run test:p12:alternate-defender` and documented in [examples/alternate-defender/](examples/alternate-defender/README.md).
- [Local console](apps/web/README.md) and [anonymous frozen explorer](apps/explorer/README.md).
- [Local encrypted backup and restore rehearsal](docs/local-p02-backup.md).
- Deployment files live under [deploy/](deploy/). The hosted P11 slice ([deploy/p11/](deploy/p11/)) is deployed as the separate ARES-only Railway project `ares-v1`; the earlier deployment sketches are not deployed.

Alternate defenders connect through the public lab API; [CONTRIBUTING.md](CONTRIBUTING.md) lists what fits and how to hand over a safe defensive example.

## Boundaries

- ARES is for defensive work in an isolated lab. It is not intended for production systems.
- This repository does not accept offensive tooling, exploits or attack instructions.
- Lab content must be synthetic. Do not add real personal, customer or incident data.
- Zoltra's implementation and credentials do not belong here.
- Containment should be narrow and within authority a person has explicitly granted.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Coding agents and the people running them should also read [AGENTS.md](AGENTS.md).

Please do not put vulnerability details in a public issue. [SECURITY.md](SECURITY.md) explains the current reporting status.

## License

The original ARES code is licensed under the [MIT License](LICENSE). This is in-development source, not a supported release or a hosted lab. Third-party material keeps its own terms, as described in [THIRD_PARTY.md](THIRD_PARTY.md).
