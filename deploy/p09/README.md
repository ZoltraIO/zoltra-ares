# P09 live payment-path lab (local, disposable)

Bring up the real P09 finance services on pinned images pulled by immutable digest, seed
synthetic test-only data, read back native state, and exercise the settlement,
payment-gate and reconciliation checks with the real `PaymentBridge`.

Loopback-only ports (never 3101/3102):

| Port | Service |
| --- | --- |
| 127.0.0.1:18080 | operator ERPNext (gunicorn, site `copperline-operator`) |
| 127.0.0.1:18081 | Kill Bill 0.24.22 + Payment Test plugin 8.0.1 |
| 127.0.0.1:18082 | Formance gateway (Caddy) → Ledger v2 only |
| 127.0.0.1:18083 | Formance Ledger v2.4.12 direct |
| 127.0.0.1:18084 | bridge PostgreSQL (`ares_bridge`) |
| 127.0.0.1:18085 | loopback fault-injection proxy used only by the live proof driver |

## Pins (tag → digest, source)

All images are pulled by digest; the source tag is recorded only for provenance.

| Component | Pin | Image reference | Source |
| --- | --- | --- | --- |
| Kill Bill | 0.24.22 | `killbill/killbill@sha256:e135615bd14f8ff52d258a4b6a936b4cd0276e30a874a7e2c4690f7a1e28f7f1` | Docker Hub `killbill/killbill:0.24.22` digest |
| Payment Test plugin | 8.0.1 | `https://repo1.maven.org/maven2/org/kill-bill/billing/plugin/java/payment-test-plugin/8.0.1/payment-test-plugin-8.0.1.jar` (sha256 `abbe777d512eb7f7e11443bd073500ae35d4c618c841408a921f3277c8b32774`, 14,335,453 B) | Maven Central; compatibility 8.x.y for Kill Bill 0.24.z |
| Kill Bill MariaDB | image | `killbill/mariadb@sha256:ae4b7531c932b24e19bf48481865cae8af02a6cfce285bf3d10bffe8ea887d08` | Docker Hub `killbill/mariadb` digest |
| Formance Stack | v3.2.11 | release set containing Ledger v2.4.12 + gateway | GitHub `formancehq/stack` release |
| Formance Ledger | v2.4.12 | `ghcr.io/formancehq/ledger@sha256:4d72bd5cbf0a83a0cce9b37ea96a376ba33197517e40b97d16c43c36753727df` | GHCR `formancehq/ledger:v2.4.12` digest |
| Formance Gateway | v3.2.11 | `ghcr.io/formancehq/gateway@sha256:239926753312410ee9a602aa0bffe1e5c89cd340540a98a6df58694f3d6e4165` | GHCR `formancehq/gateway` digest |
| ERPNext | v16.64.0 | base `frappe/erpnext@sha256:12344f66d69c50183c6873a2cd0a20f0377b9e3945fde724e958a3ee43cb0fde` + pinned source overlay | Docker Hub `frappe/erpnext:v16.64.0` digest; commit `d22758970c61af330a666f1e2720eb8ed78750c4` |
| Frappe | v16.66.0 | source overlay from `deploy/p09/frappe/` | commit `e3c5247fffaa20697c84d6acbda7e3d493c01d21` |
| ERPNext MariaDB | image | `mariadb@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8` | Docker Hub `mariadb:11.8` digest |
| ERPNext Redis | image | `redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738` | Docker Hub `redis:7` digest |
| Bridge PostgreSQL | image | `postgres@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` | Docker Hub `postgres:16-alpine` digest |

Derived local images (labels carry the pins): `ares-p09-killbill-pinned:0.24.22-plugin-8.0.1`,
`ares-p09-erpnext-pinned:v16.64.0-f16.66.0`.

Formance is used through the **Ledger v2 API only**. The Caddy gateway exposes
`/api/ledger/*` → ledger `:3068` and answers every other `/api/*` path with `502 Bad Gateway`.

Kill Bill 0.24.22 enables Shiro HTTP Basic RBAC on `/1.0/kb/**` by default. The lab starts it
with the supported JVM switch `-Dkillbill.server.rbac=false` (via `JAVA_OPTS`) so API calls
authenticate with the tenant `X-Killbill-ApiKey`/`X-Killbill-ApiSecret` headers through
`TenantFilter` (which stays enforced), matching the bridge's closed `kill_bill` config. No JAX-RS
resource carries `@RequiresPermissions`.

Kill Bill runs with background retry/Janitor schedules set far in the future
(`org.killbill.payment.retry.days=3650,3650,3650`,
`org.killbill.payment.failure.retry.max.attempts=0`,
`org.killbill.payment.janitor.unknown.retries=3650d`,
`org.killbill.payment.janitor.pending.retries=3650d`) so no unplanned background attempt
happens inside the lab window. Kill Bill 0.24.22 also auto-pays every newly committed invoice
through its invoice-creation bus event when the account has a default payment method; the lab
accounts carry the native `AUTO_PAY_OFF` control tag so the bridge's explicit API payment, with
its per-request Payment Test plugin properties, is the single planned attempt. The plugin global
`configure` endpoint is never used.

## Prerequisites

- Docker running, `curl`, `lsof`, `unzip`, `python3`, `openssl`, Node 24, and the repo
  `node_modules` (for `pg` in the seed/readback scripts).
- `deploy/p09/plugin/payment-test-plugin-8.0.1.jar` (verified by SHA-256 at provision time).
- `deploy/p09/frappe/` (pinned Frappe v16.66.0 source overlay, git-ignored).
- Ports 18080–18085 free and no existing `ares-p09-*` network/containers.

## Secrets

Synthetic lab-only credentials, never real ones. Generate them owner-privately:

```bash
cd deploy/p09
./make-secrets.sh   # creates .p09-private/ (0700) and secrets.env (0600), random values
```

`.p09-private/` is git-ignored and must stay mode 0700 with `secrets.env` mode 0600.
Scripts source it; they never print secret values or pass them as container command-line
arguments. ERPNext bridge API tokens are copied to `.p09-private/tokens-erp.json`
(mode 0600) and also into the container at `/home/frappe/frappe-bench/p09/`. Evidence
bundles redact secrets and only contain synthetic lab data and fictional money.

## Usage

```bash
./provision.sh   # verify/pull pins, build derived images, start owned stack, create site + wizard
./seed.sh        # ERPNext P09 role/user/customer/item/accounts, bridge DB, Kill Bill, Formance ledger
./readback.sh    # independent readback receipts (stack, runtime, containers, images)
./teardown.sh    # stop/remove every owned container, network, volume, derived image, recorded image
```

All runtime output (logs, receipts, p09.env, owned-images.txt) lands in
`.p09-private/` (override with `P09_OUTPUT_DIR`). `provision.sh` is one-shot per lab:
re-run `teardown.sh` before provisioning again.

Seed details (all synthetic, test-only):
- operator ERPNext site `copperline-operator`, company `Copperline Financial Technologies`
  (`CFT`), USD, bank account `Copperline Synthetic Bank`, asset account `Processor Clearing`,
  role `P09 Operator Finance`, bridge user `p09.bridge@copperline-operator.ares.test`,
  customer `Org A Platform Customer`, item `COPPERLINE-SAAS` (UOM `Nos`).
- Kill Bill tenant with API key/secret; accounts `externalKey=org-a` and `externalKey=org-b`,
  each with a default Payment Test 8.0.1 payment method (`killbill-payment-test`); one
  `COMMITTED` `4321.00 USD` invoice on `org-b` for isolation readback.
- Bridge PostgreSQL: P01/P02 (`migrate`) + P09 (`migrateP09`) migrations, lab `copperline`,
  memberships `p09.owner`, `p09.operator`, `p09.viewer`.
- Formance Ledger v2 ledger `copperline-platform-settlement` created through the gateway,
  verified at zero transactions.

## Cleanup

```bash
./teardown.sh
```

Removes only resources labeled `ares.task=p09-live`/`ares.pass=p09-live` (containers,
network, volumes, anonymous container volumes), the derived `ares-p09-*` images, and the
recorded pinned image references in `.p09-private/owned-images.txt` **by reference in reverse
order** after checking IDs still match. Shared tags such as `redis:7` and
`postgres:16-alpine` are never deleted by image ID. The script finishes by printing any
remaining `ares-p09` containers/networks/volumes and the loopback port listeners; it does
not touch unrelated Docker resources or ports 3101/3102.
