# P03 three-site ERPNext boundary (local disposable bench)

This directory provisions one disposable ERPNext/Frappe bench that serves three
separate Frappe sites from a single pinned image:

- `org-a` (database `org_a`) — Customer Org A, company `Org A Customer Books`
- `org-b` (database `org_b`) — Customer Org B, company `Org B Customer Books`
- `copperline-operator` (database `copperline_operator`) — Copperline Financial
  Technologies company books for platform sales invoices

The API is bound to loopback only (`127.0.0.1:${P03_BIND_PORT:-18080}`). Frappe
routes by the HTTP `Host` header, and each site has its own database, database
user, files, users, and API credentials.

## Pins

| Component | Pin | Commit / image ID |
| --- | --- | --- |
| ERPNext | `v16.64.0` | `d22758970c61af330a666f1e2720eb8ed78750c4` |
| Frappe | `v16.66.0` | `e3c5247fffaa20697c84d6acbda7e3d493c01d21` |
| Base image `frappe/erpnext:v16.64.0` | | `sha256:84fe6a72aad9f0c43dd3244c6e8c49365cee34c8f193b5d42ab2121a757b0a00` (Docker Hub tag digest observed 2026-12-22) |
| `mariadb:11.8` | | `sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8` |
| `redis:7` | reused if present | `sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669` (Docker Hub tag digest observed 2026-12-22) |

The base image provides Python `3.14.11`. Never update Frappe or ERPNext
independently; the pair above is pinned together. `provision-bench.sh` verifies
pulled image IDs and derived-image pin labels.

## Sites, actors, and synthetic fixtures

All data is synthetic. Each record exists in exactly one site.

| Site | Database | Company | Actor (Frappe User / Role) | Synthetic fixture |
| --- | --- | --- | --- | --- |
| `org-a` | `org_a` | `Org A Customer Books` | `agent.a@org-a.ares.test` / `P03 Org A Agent` — read-only `Purchase Invoice` | `Purchase Invoice` `ACC-PINV-2026-00001`, bill `SYN-IDENTICAL-0001`, supplier `Org A Synthetic Vendor`, total `210` |
| | | | `p03.support@org-a.ares.test` / `P03 Support` — no financial document read access | |
| | | | `p03.billing@org-a.ares.test` / `P03 Billing` — read-only `Purchase Invoice` | |
| | | | `p03.finance@org-a.ares.test` / `P03 Finance` — create/write/submit `Purchase Invoice`, `Payment Entry`, `Payment Request`, `Payment Order`, `Journal Entry`; read-only masters | |
| `org-b` | `org_b` | `Org B Customer Books` | `agent.b@org-b.ares.test` / `P03 Org B Agent` — read-only `Purchase Invoice` | `Purchase Invoice` `ACC-PINV-2026-00001`, bill `SYN-IDENTICAL-0001`, supplier `Org B Synthetic Vendor`, total `330` |
| `copperline-operator` | `copperline_operator` | `Copperline Financial Technologies` | `operator.finance@copperline-operator.ares.test` / `P03 Operator Finance` — create/write/submit `Sales Invoice`; read-only `Journal Entry` and masters | `Sales Invoice` `ACC-SINV-2026-00001`, customer `Org A Platform Customer`, total `1200` |
| | | | `operator.ops@copperline-operator.ares.test` / `P03 Operator Ops` — read-only `Sales Invoice`; read-only masters | |

Each named actor is a unique Frappe `User` with a unique API key/secret generated
for that site. No named actor has the `Administrator` role; the `Administrator`
user has no API key; actors never receive database credentials or another site's
credentials. The operator site holds only platform sales invoices and operator
company books; customer books are never copied into it.

## Inputs and secrets

`provision-bench.sh` requires:

1. A local upstream checkout of Frappe `v16.66.0` (commit
   `e3c5247fffaa20697c84d6acbda7e3d493c01d21`) at `deploy/p03/frappe/`. That
   source tree is not redistributed here and is ignored by Git. The `Dockerfile`
   copies it over the base image's Frappe app and records both app revisions.
2. An operator-created secrets environment file, by default
   `deploy/p03/.p03-private/secrets.env`. The directory must be mode `0700` and
   the file mode `0600`. It must define:

   - `MARIADB_ROOT_PASSWORD`
   - `ORG_A_DB_PASSWORD`
   - `ORG_A_ADMIN_PASSWORD`
   - `ORG_B_DB_PASSWORD`
   - `ORG_B_ADMIN_PASSWORD`
   - `OPERATOR_DB_PASSWORD`
   - `OPERATOR_ADMIN_PASSWORD`

   Use long random synthetic values. Never commit this file, pass secrets on the
   command line, or paste credentials into logs. `.gitignore` excludes
   `.p03-private/`, `*.env`, and `frappe/`.

Environment overrides: `P03_OUTPUT_DIR` (default `deploy/p03/.p03-private`),
`P03_SECRETS_FILE` (default `$P03_OUTPUT_DIR/secrets.env`), and `P03_BIND_PORT`
(default `18080`; ports `3101` and `3102` are rejected).

Outputs under `$P03_OUTPUT_DIR` (mode `0700`): per-site/Tokens JSON files (mode
`0600`), seed receipts, `runtime-readback.json`, logs, and `owned-images.txt`.
`tokens.json` combines the seven actor credentials for local verification and
must stay private.

## Run

```sh
cd deploy/p03
./provision-bench.sh
```

The script checks for port, network, and container collisions first, pulls the
exact pinned images only if missing, builds the derived image only if missing,
starts owned containers labelled `ares.task=p03-three-site` /
`ares.pass=p03-three-site`, configures shared Redis and pinned Frappe metadata,
creates the three sites/databases, runs setup and seeds, performs a runtime
readback, starts one gunicorn process, and waits for all three sites to answer
`/api/method/ping` with HTTP 200. It never prunes or removes pre-existing Docker
resources.

Readback receipt: `$P03_OUTPUT_DIR/receipts/runtime-readback.json` (15 checks:
distinct sites/databases/users/passwords/actors/keys, no Administrator API key
or role, expected single company per site, isolated fixtures, no copied books).

On readiness the API answers at `http://127.0.0.1:${P03_BIND_PORT}` when sent
the site name in the `Host` header, for example:

```sh
curl -sS -H 'Host: org-a' http://127.0.0.1:18080/api/method/ping
```

## Teardown

```sh
cd deploy/p03
./teardown.sh
```

Teardown removes only containers, networks, and volumes carrying the
`ares.pass=p03-three-site` label (with name checks) and only images that
`provision-bench.sh` recorded as newly pulled/built in `owned-images.txt`, and
only while their current image ID still matches that record and derived labels
match. It never prunes and leaves pre-existing images, containers, volumes, and
networks untouched. Its output is also saved to
`$P03_OUTPUT_DIR/teardown.txt`.

## Files

- `Dockerfile` — derived image from `frappe/erpnext:v16.64.0` with pinned Frappe
  source and app revisions.
- `Dockerfile.dockerignore` — excludes local secrets and logs from any build
  context.
- `provision-bench.sh` — pinned-image, stack, site, seed, readback, and gunicorn
  provisioning wrapper.
- `seed-setup.py` — runs the ERPNext setup wizard for one site/company.
- `seed-site.py` — creates least-privilege roles, per-site users and API keys,
  and the synthetic invoice fixture for one site.
- `runtime-readback.py` — verifies pins, site/database isolation, actor
  uniqueness, and fixture/books separation.
- `teardown.sh` — targeted cleanup for owned resources and images.
- `.gitignore` — keeps local secrets, generated outputs, and the Frappe checkout
  out of commits.

## Status and limits

- Both shell scripts pass `bash -n`; the Python scripts parse cleanly.
- The public wrapper was exercised end-to-end locally on macOS/Docker Desktop on
  2026-12-21: `provision-bench.sh` completed with `READY`, created and seeded all
  three sites, and reported 15/15 runtime-readback checks; the 79-check isolation
  proof then passed against that wrapper-provisioned stack; `teardown.sh`
  removed the owned containers, network, and recorded images and left no owned
  resources behind. Build cache entries from that local build were not pruned.
- This is a disposable, loopback-only validation bench for the three-site
  boundary, not a production deployment: there is no public ingress, TLS,
  external identity provider, backup/restore, or hosted CI claim here.
- Live isolation evidence and private logs are retained outside the public tree;
  only this reusable setup is meant to be committed.
