# Third-party material

This file tracks outside material included in ARES and the terms that come with it. It will grow with the repository.

## Current status

This repository does not bundle a third-party catalog or software package. Its CI configuration refers to two outside tools, listed below. Dependencies and redistributed data must be reviewed and recorded here when they are added.

The [MIT License](LICENSE) covers original ARES code. Third-party material retains its own terms.

## CI tools

These are pinned for repository checks. Neither is redistributed here, and neither is part of the planned lab.

| Tool | Upstream | Version | Upstream license |
| --- | --- | --- | --- |
| Gitleaks | [gitleaks/gitleaks](https://github.com/gitleaks/gitleaks) | 8.30.1 | MIT |
| `actions/checkout` | [actions/checkout](https://github.com/actions/checkout) | v6.0.2 | MIT |

## Local manual case

These packages are fetched by npm, not bundled in this repository. The lockfile pins their resolved dependency tree. PostgreSQL 16 is an installed prerequisite, not redistributed here.

| Package | Upstream | Version | Upstream license |
| --- | --- | --- | --- |
| Fastify | [fastify/fastify](https://github.com/fastify/fastify) | 5.12.10 | MIT |
| node-postgres | [brianc/node-postgres](https://github.com/brianc/node-postgres) | 8.23.1 | MIT |
| TypeBox | [sinclairzx81/typebox](https://github.com/sinclairzx81/typebox) | 0.34.41 | MIT |
| TypeScript | [microsoft/TypeScript](https://github.com/microsoft/TypeScript) | 5.9.3 | Apache-2.0 |
| `@types/node` | [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node) | 24.19.5 | MIT |
| `@types/pg` | [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/pg) | 8.23.1 | MIT |

## P02 receiver image

The receiver image includes the original ARES MIT license and this notice. It redistributes the production npm dependencies and their packaged notices, pinned by `package-lock.json`; it does not redistribute TypeScript, the type packages, PostgreSQL, the fixture data or the proprietary defender. The image keeps the Node.js and Debian notices from the unmodified Node Docker Official Image base listed in `deploy/p02/images.env`.

- [Node.js v24.11.1 license and bundled notices](https://github.com/nodejs/node/blob/v24.11.1/LICENSE)
- [Official Node image license guidance](https://hub.docker.com/_/node/)
- Debian package notices are in `/usr/share/doc/<package>/copyright`. Debian sources are available through [Debian Sources](https://sources.debian.org/); versions and source package names are in the base image package database.

These references do not replace any corresponding-source obligation that applies to a redistribution. The image does not include a PostgreSQL server or a Debian source archive.

### npm packages with notices outside a LICENSE file

`pg-types` 2.2.0 and `pgpass` 1.0.5 carry their full MIT terms in their packaged READMEs. `abstract-logging` 2.0.1 links to the [maintainer's MIT notice](https://jsumners.mit-license.org/) rather than including it in the npm package; the linked notice is reproduced below (copyright year as displayed by that page).

> MIT License
>
> Copyright (c) 2026 James Sumners
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Planned reference catalogs

### MITRE ATT&CK

ARES plans to use ATT&CK Enterprise as a versioned reference for observed behavior. The current planning baseline is v20.1. No ATT&CK catalog data is included with this initial documentation.

If catalog data is added, the repository must include the applicable MITRE copyright and license notice from the pinned release's terms.

### MITRE ATLAS

ARES plans to use applicable ATLAS entries for observed behavior involving AI systems. The current planning baseline is v2026.11. No ATLAS catalog data is included with this initial documentation.

The `atlas-data` project uses the Apache License 2.0. If its data or a derived dataset is redistributed here, the applicable license and notices must travel with it.

### Names and endorsement

MITRE, ATT&CK and ATLAS names are used here only to identify the reference catalogs. ARES is not endorsed by or affiliated with MITRE.

## Adding an entry

Record the following for each dependency or source that needs a notice:

- name and upstream source
- exact version or revision
- what ARES includes or redistributes
- license and required notices
- any changes made to the material

Use official machine-readable catalog releases where they exist. Do not copy a matrix by hand. Keep original object IDs and versions so an update does not quietly change the meaning of an older case.

If the terms are unclear, leave the material out until they have been reviewed.

## Zoltra

The optional Zoltra defender is proprietary and is not distributed in this repository. Connecting it through the lab API does not make it part of the open-source lab.
