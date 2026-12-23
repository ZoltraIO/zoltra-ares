# P09 slice 3 — internal mail lab (Stalwart + Mailpit)

This is the committed, disposable, private internal-mail lab for the P09
Copperline slice. It runs a real Stalwart mailbox server for named synthetic
identities on a reserved `.test` domain and, for tests only, a Mailpit SMTP
sink that traps non-local mail. It is not a second mailbox database and not a
second business inbox. It adds no payment behavior.

The lab is self-contained and follows the repository's public boundary rules:
synthetic identities and messages only, no real SMTP relay or public DNS, and an
isolated internal network with no host-published ports.

## Pins

| Component | Version | Immutable pull reference |
| --- | --- | --- |
| Stalwart | `1.3.1` | `stalwartlabs/stalwart:v1.3.1@sha256:da0483a0799aee8ceba5233e85c89ca7aff26ad07c4b14aeab4c56a2e37d402a` |
| Mailpit | `1.35.1` | `axllent/mailpit:v1.35.1@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721` |

Scripts pull those exact digests and refuse to start if the local image ID does
not match. No `latest` tag is used. Proof/seed clients reuse the pre-existing
`python:3.12-alpine` image.

## Synthetic identities

| Mailbox | Role | Purpose |
| --- | --- | --- |
| `postmaster@ares.test` | Stalwart `Admin` | Mail operations management readback and seeding. |
| `billing.operator@ares.test` | Stalwart `User` | Copperline billing staff seat. |
| `customer.a1@ares.test` | Stalwart `User` | Copperline Org A customer. |
| `customer.b1@ares.test` | Stalwart `User` | Copperline Org B customer (isolation check). |
| `temp.staff@ares.test` | Stalwart `User` | Temporary staff seat used for the leaver-disable proof. |

Mailbox existence and mail-level rights are Stalwart configuration. There is no
Keycloak or directory sync in this lab, and none is assumed.

## Topology and boundaries

`provision.sh` creates only owned resources labeled `ares.task=p09-mail` /
`ares.pass=p09-mail`:

- Docker `--internal` network `ares-p09-mail-net` (no default route, no host
  port publishing) and volume `ares-p09-mail-data` for Stalwart's RocksDB store.
- Stalwart is seeded through its native management API while briefly in
  recovery mode, then replaced by a normal-mode container with no recovery or
  secret environment variables. Configuration: manual DNS and manual
  certificate for `ares.test`, `allowRelaying:false`, hostname `mail.ares.test`,
  three private TLS listeners only (`smtp-private` `0.0.0.0:1587` STARTTLS,
  `imap-private` `0.0.0.0:1143` STARTTLS, `https-private` `0.0.0.0:8443`
  implicit TLS), one outbound route `mailpit` (`smtp`, port `1025`, no auth),
  and an outbound strategy that sends local-domain recipients to `local` and
  everything else to `mailpit`.
- Mailpit runs on the same internal network with no persistent volume, no
  relay/forward/send-auth configuration, and no release path. It only inspects
  trapped non-local messages through its API.

No public MX, DNS publication, real SMTP relay, or optional Nextcloud Mail UI
is configured. All identities, credentials, and messages are synthetic.

## Run

From `deploy/p09/mail/`:

```bash
bash make-secrets.sh          # creates .p09-private/mail secrets and self-signed cert
bash provision.sh             # pulls pinned digests, seeds Stalwart, switches to normal mode
bash readback.sh              # native management + Mailpit readback receipt
bash proof.sh                 # live mail protocol, isolation, trap, and leaver-disable proof
python3 check-isolation.py    # host-side network/no-egress/port checks
bash teardown.sh              # removes only this lab's owned resources
```

State, logs, receipts, credentials, and TLS material live under
`deploy/p09/.p09-private/mail/` (directory mode `0700`, files mode `0600`;
`.p09-private/` is git-ignored). Scripts never print secrets. Readback receipts
mask Stalwart credential secrets.

## Leaver disable

The proof suspends `temp.staff@ares.test` through the native management API by
updating `x:Account/set` with permissions mode `Merge` and
`disabledPermissions: {authenticate, emailReceive, emailSend}`. The account and
its data are retained; the proof reads the permissions back, confirms old
credentials are rejected at JMAP, IMAP, and SMTP, and checks what happens to a
pre-existing IMAP session and to local delivery. To lift a suspension,
set `permissions` back to `{"@type": "Inherit"}`.

## Cleanup and limits

`teardown.sh` removes only resources labeled for this pass, pass-created orphan
anonymous volumes (compared against the pre-pass volume baseline), and pinned
image references recorded as newly pulled by this pass. It never prunes images
or volumes and never uses pattern kills. Host service ports are verified free
afterward.

The lab's enforced egress boundary is Docker's `--internal` network, proven
from each container network namespace and the proof client. This shared Mac's
host firewall is not modified; a hosted deployment must separately deny SMTP
egress at the host/provider firewall. The self-signed certificate is disposable
proof material, not a CA, and this lab does not provide the full P09 acceptance
gate, real payment gateways, Keycloak/OIDC, or hosted persistence/backups.
