# R3 P02 observation-only packages

Two Linux/amd64 images from the locked npm tree, plus a private PostgreSQL service. This is not the full ARES app, defender or Copperline business stack. No public listener is configured by these files. Default app settings remain loopback-only; the R3 mode needs explicit operator files.

## Local build and evidence

From the repository root, with an existing local Docker engine:

```sh
docker build --platform linux/amd64 --target receiver -t ares-p02-r3-receiver:local -f deploy/p02/Dockerfile .
docker build --platform linux/amd64 --target connector -t ares-p02-r3-connector:local -f deploy/p02/Dockerfile .
```

The Dockerfile pins the Node 24.11.1/npm 11.6.2 base; `images.env` records the exact amd64 Docker Official Image manifests for Node and PostgreSQL 16.14. The build includes runtime modules and SQL migrations where needed, not test workers, private files or build tools in the final image. A `:local` tag is not a remote pin. Retain the reviewed source tree, build output manifest digest and image/config identity; verify the same digest after any separately authorized publication or import. Do not approve an image based on the mutable tag.

The Compose files and service unit are configuration templates only. They require separately supplied operator settings and do not deploy or publish anything on their own. See the [local P02 guide](../../docs/local-p02.md) for the synthetic loopback test.
