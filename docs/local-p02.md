# P02 local receiver and connector

This package runs one synthetic observation on IPv4 loopback. It cannot bind a hosted address, connect to a remote database, or run business work.

From the repository root, with the locked dependencies already installed and Node 24.11.1, PostgreSQL 16.14 tools (`initdb`, `pg_ctl`) and OpenSSL 4.1.0 on PATH, run `npm run test:p02:https`. It builds the package, prepares the disposable DB and TLS fixtures, runs the **actual entrypoints** in separate processes, stops and restarts the receiver, then cleans everything up.

## Entrypoints and settings

The test invokes these command forms after compilation. Replace the placeholder paths with fixture directories; there is no default configuration.

```sh
node dist/apps/p02/receiver.js /absolute/private-receiver-directory
node dist/apps/p02/connector.js /absolute/private-connector-directory
```

Use separate operator-owned directories with mode 0700 and regular input files with mode 0600. No symlink input files. Both roles read a local `token` file with the same disposable lab credential. Never put a token or private key in the JSON, arguments, logs, source, or an image.

**Receiver:** `settings.json` contains the fields below. The socket path is the existing fixture DB socket directory; it must already have migrations 001, 002, 020, 021 and 022 and the matching connector scope. This entrypoint does not create credentials, seed or upgrade a database, accept password auth, or accept a TCP DB target. Supply the leaf `tls-cert.pem` and `tls-key.pem` from the local fixture. Port `0` lets the OS select a port; use the emitted port for the connector and reuse it on restart.

```json
{
  "port": 0,
  "db": {"socket": "/absolute/private-db-socket", "port": 5432, "database": "postgres", "user": "ares_fixture"},
  "scope": {"labId": "copperline", "connectorId": "stub", "orgId": "org-a", "source": "billing"}
}
```

**Connector:** `settings.json` contains `{"port": 8443, "state": "/absolute/private-checkpoint-directory"}`; replace the example port with the receiver's port. Supply `ca.pem` (the fixture CA for the receiver's 127.0.0.1 certificate) and `observation.json` (one v1.0 `ConnectorUpload` envelope with the source cursor and a redacted invoice-dispute or native observation record). The state directory is 0700, exclusively owned by one connector stream. Keep the source cursor and record stable across a retry. Neither command reads the test driver as its entrypoint.

The receiver reports ready after schema/scope checks and a local bind; authenticated empty poll checks the working route over verified HTTPS. SIGTERM/SIGINT stop the listener, drain requests and close the DB pool. The connector exits zero only after an accepted acknowledgment and the persisted checkpoint. Bad settings, no receiver, or unconfirmed delivery exit nonzero; an old checkpoint is not proof that the new attempt worked. Nothing in this package dispatches work.

## Image requirements, not image pins

No images were built, pulled, verified or deployed. For a separately reviewed Linux/amd64 build, pin the exact reviewed ARES commit/tree and `package-lock.json`, verify compatible exact Node/npm and PostgreSQL releases (local baselines Node 24.11.1, npm 11.6.2, PostgreSQL 16.14), and record each complete registry/repository:tag@sha256 digest plus the resolved Linux/amd64 manifest digest. Record build provenance and resulting immutable service image digests against that build input. Do not infer registry tags or digests from the Mac versions. No floating tags.

Package only the required compiled entrypoint/modules, package metadata and locked runtime dependencies; include all five core SQL migrations (`001-manual.sql`, `002-connector.sql`, `020-core-membership-revocation.sql`, `021-core-identity-bindings.sql` and `022-core-hosted-sessions.sql`) for the separate, reviewed receiver DB setup. Exclude tests, stdio harness, fixture material and operator files. Review non-root UIDs and mount permissions, a dedicated checkpoint volume and dedicated DB volume, limits, log redaction, health checks and graceful stop on the exact artifacts. The loopback package is not the Railway ingress or Copperline egress configuration; those need separate authorization and proof. Real off-provider restore and composed reboot are still open.

The local encrypted backup and clean-restore rehearsal is documented in [local-p02-backup.md](local-p02-backup.md).
