# P02 local encrypted backup and clean-restore rehearsal

This is local synthetic proof only. It uses disposable PostgreSQL clusters, a disposable GnuPG passphrase and a synthetic observation/case for one connector stream. It configures no provider, schedules no jobs, selects no destination and performs no off-host transfer. It does not accept P02 or open P03.

## What the rehearsal runs

With the locked dependencies installed and Node 24.11.1, PostgreSQL 16.14 tools (`initdb`, `pg_ctl`, `pg_dump`, `pg_restore`) and GnuPG (`gpg`, `gpgconf`) on PATH, run from the repository root:

```sh
npm run test:p02:backup
```

The test builds the package and uses the existing local logical restore seam (`pg_dump --format=custom`, `pg_restore --exit-on-error --single-transaction`) with private Unix sockets and no TCP listener. It:

1. Starts a disposable source cluster and creates one synthetic observation through the actual P02 receiver/connector Unix socket entrypoints, which persists `accepted.json`. It then opens and resolves a synthetic case through the manual API routes and store, and closes the receiver/connector writers before export. The source is prepared before the backup; the tool's before/after source checks during export are drift checks for this synthetic source, not a live multi-state snapshot guarantee.
2. Runs `apps/p02/backup.js backup` against that source. The tool checks that the source observation and cursor row match the persistent checkpoint, exports the database with `pg_dump`, rechecks that the source snapshot did not change during export, and bundles the dump with `checkpoint/accepted.json` and `manifest.json`.
3. Encrypts the bundle with GnuPG symmetric AES-256 (SHA-512 S2K) using a disposable random passphrase file with mode 0600. Output is written with mode 0600 and is not overwritten. Temporary plaintext staging is removed. The manifest stays inside the ciphertext; it records app pins and SHA-256/byte hashes for the dump and checkpoint, while the receipt records the encrypted file's SHA-256.
4. Restores into a freshly initialized isolated target cluster (separate `initdb` directory, private socket, no TCP) and a fresh state directory. Before `pg_restore`, the target database must match a pristine supported baseline: only the system schemas plus an empty `public` schema, no extra schemas, no relations (including tables, views, indexes and sequences), routines, types, operators, collations, conversions, text-search objects, operator classes or families, or extended statistics in user schemas, only the default `plpgsql` extension, and no large objects, publications, event triggers or default privileges. A target with existing records in another schema or a preexisting public view is rejected before restore. `apps/p02/backup.js restore` validates the encrypted bundle, exact file list, manifest schema, per-file hashes and checkpoint/manifest state before `pg_restore`. After `pg_restore`, the tool verifies schema migrations, table counts, cursor row and observation record against the manifest and checkpoint, writes the checkpoint into the fresh state directory, reads it back through the normal checkpoint reader, and only then writes `availability.json` with `available: true`. Exact synthetic case readback equality is checked test-side through the store and manual API, not by the restore tool.
5. On failure against a fresh state directory, the restore attempt records `availability.json` with `available: false` and a reason and never an available marker; a rejected non-fresh state directory is left untouched. Failures before the checkpoint write leave no checkpoint. Failures after database restore or after checkpoint creation may leave a quarantined partial target (restored tables or a checkpoint file) for diagnosis; it must not be reused or accept actions, and a retry needs a fresh pristine target database and fresh state directory from a known-good copy.

The test also proves that wrong passphrase, a corrupted ciphertext byte, a truncated backup, a tampered checkpoint inside a re-encrypted bundle (manifest hash mismatch), an incomplete bundle, non-fresh target state, a preexisting public table, a populated non-public schema and a preexisting public view cannot produce an available restore or restore objects into the target. The non-public schema regression verifies the original row is unchanged and no public objects or checkpoint are created. A post-`pg_restore` verification failure (tampered manifest counts) leaves the target marked unavailable with no checkpoint while the restored partial database is preserved; a fresh-state-dir retry into that non-pristine target is rejected as `target_not_fresh`.

The protected manifest records the application name and version, contract version, schema migrations `[1, 2, 20, 21]`, Node version, PostgreSQL server version, `pg_dump` and GnuPG versions, the pinned image lines from `deploy/p02/images.env` with their SHA-256, and the SHA-256 of `package-lock.json`.

A backup taken before core migration 20 records the legacy `p02` migration set `[1, 2]`, and a backup taken between migrations 20 and 21 records `[1, 2, 20]`; both restore into a pristine target without modification. Neither migration is folded into `001-manual.sql`, so an already-migrated database skips nothing. The test restores the older legacy backup, confirms `memberships.revoked_at` is still absent, runs `migrate(pool)` to apply versions 20 and 21 in place, and confirms existing members keep access while a revoked member is refused the next write.

## Full-stack profile

`backup --profile full` and the matching `restore` are the companion path used by the local P12 continuity harness (`docs/local-p12.md`). The default profile stays `p02` and behaves exactly as described above. The `full` profile requires migrations `[1, 2, 12, 13, 14, 15, 16, 17, 20, 21]`, counts the P02, P08, P09 and P10 state tables in addition to the base tables, and requires exactly one `connector_cursors` row. A full backup reads its manifest state inside one repeatable-read transaction, exports that snapshot with `pg_export_snapshot()` and passes it to `pg_dump --snapshot`, so an active source can keep accepting records while the dump runs. The connector checkpoint in the bundle is derived from the same snapshot cursor and observation. Restore reads the profile from the manifest and runs the same validation chain as the default profile before writing an available marker. This is still a local synthetic rehearsal, not an off-host or whole-system backup.

## Retention policy (documented, not automated)

The intended policy is **7 daily and 4 weekly** copies, plus **3 monthly** copies only if affordable. No retention job, pruning, delivery, scheduling or provider configuration is implemented or configured by this change.

## OPEN items

- Actual state owners beyond the synthetic receiver database and the connector `accepted.json` checkpoint.
- A named encrypted destination outside the VPS and provider account, its access controls, credentials and key custody.
- Delivery, scheduling, backup-age alerting and retention/pruning automation.
- Actual recovery checks: off-host clean restore from a real backup, composed reboot preserving the record and connector checkpoint without duplicate effects, and a rehearsed whole-system restore before a major update.
- Production passphrase/key management. The rehearsal uses disposable test credentials only.
