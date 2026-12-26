# Third-party material

This file tracks outside material included in ARES and the terms that come with it. It will grow with the repository.

## Current status

This repository bundles a small derived index of two MITRE reference catalogs (see [Reference catalogs](#reference-catalogs)) and three web fonts for the hosted console (see [Console fonts](#console-fonts)). It does not bundle a third-party software package. Its CI configuration refers to two outside tools, listed below. Dependencies and redistributed data must be reviewed and recorded here when they are added.

The [MIT License](LICENSE) covers original ARES code. Third-party material retains its own terms.

## CI tools

These are pinned for repository checks. Neither is redistributed here, and neither is part of the planned lab.

| Tool | Upstream | Version | Upstream license |
| --- | --- | --- | --- |
| Gitleaks | [gitleaks/gitleaks](https://github.com/gitleaks/gitleaks) | 8.30.1 | MIT |
| `actions/checkout` | [actions/checkout](https://github.com/actions/checkout) | v6.0.2 | MIT |

## Console fonts

`apps/web-hosted/fonts/` holds the Latin variable font files the hosted console serves from its own origin. They are unmodified copies from the Fontsource npm packages, version 6.0.0. Each is under the SIL Open Font License 1.1. The copyright lines and full license are in [`apps/web-hosted/fonts/OFL.txt`](apps/web-hosted/fonts/OFL.txt), which ships with them.

| File | Font | Upstream | Package |
| --- | --- | --- | --- |
| `hanken-grotesk.woff2` | Hanken Grotesk | [marcologous/hanken-grotesk](https://github.com/marcologous/hanken-grotesk) | `@fontsource-variable/hanken-grotesk` |
| `inter.woff2` | Inter | [rsms/inter](https://github.com/rsms/inter) | `@fontsource-variable/inter` |
| `jetbrains-mono.woff2` | JetBrains Mono | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) | `@fontsource-variable/jetbrains-mono` |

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

## Reference catalogs

The P07 local mapping slice redistributes a small derived index of two official MITRE catalogs in `packages/p07/catalog-data.ts`, generated by `scripts/build-p07-catalog.py` from the pinned releases below. It includes only catalog release pins, tactic and technique IDs/names, source object IDs, citation links and the catalog's own technique-to-tactic relations. It does not copy catalog prose, mitigations, case studies, matrix presentation or logos. The original object IDs and versions are kept with every mapping so a later catalog update does not rename or reinterpret old evidence. The pinned license files travel with the data in `config/p07-catalog/`.

### MITRE ATT&CK Enterprise

| Item | Value |
| --- | --- |
| Upstream | [mitre-attack/attack-stix-data](https://github.com/mitre-attack/attack-stix-data) |
| Release | v20.1 (STIX 2.1, catalog spec version 3.3.0, collection `x-mitre-collection--1f5f1533-f617-4ca8-9ab4-6a02367fa019`) |
| Source file | [enterprise-attack.json](https://github.com/mitre-attack/attack-stix-data/releases/download/v20.1/enterprise-attack.json) (55,277,605 bytes, SHA-256 `539a843a7b53ed9749740b2123dddae3726b1a4831841c32aca740b011b910b5`) |
| Pin | release tag v20.1 (`fe094cfc533102f8eed3acefd89bb38a96fdf2c1`) → commit `f59b03ecf828579d5f9e93683ce25b7e2e5fd9d7` |
| Included here | 15 active tactics and 718 active techniques/sub-techniques (ID, name, STIX object ID, MITRE citation URL, technique-to-tactic phases) and the release's license text |
| License | [LICENSE.txt at pinned commit](https://github.com/mitre-attack/attack-stix-data/blob/f59b03ecf828579d5f9e93683ce25b7e2e5fd9d7/LICENSE.txt), copied to `config/p07-catalog/ATTACK-LICENSE.txt` |

Required notice, reproduced from the pinned release's license:

> © 2026 The MITRE Corporation. This work is reproduced and distributed with the permission of The MITRE Corporation.

### MITRE ATLAS

| Item | Value |
| --- | --- |
| Upstream | [mitre-atlas/atlas-data](https://github.com/mitre-atlas/atlas-data) |
| Release | v2026.11 (data format 6.2.0, collection `ATLAS-collection`, UUID `7a735cfc-0469-5d8b-b11f-d014be33394e`) |
| Source file | [ATLAS-2026.11.yaml](https://github.com/mitre-atlas/atlas-data/releases/download/v2026.11/ATLAS-2026.11.yaml) (1,277,908 bytes, SHA-256 `e35c866d6a8758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce`) |
| Pin | release tag v2026.11 (`2228ed938c09754c77a1220e3a69f6ae664e3407`) → commit `1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e` |
| Included here | 16 tactics and 235 techniques/sub-techniques (137 techniques, 98 sub-techniques; ID, name, catalog UUID, pinned source link, technique-to-tactic `achieves` relation) and the release's license text |
| License | Apache-2.0, [LICENSE at pinned commit](https://github.com/mitre-atlas/atlas-data/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/LICENSE), copied to `config/p07-catalog/ATLAS-LICENSE.txt` |

Apache-2.0 notice, reproduced from the pinned license:

> Copyright 2021-2026 MITRE
>
> Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
>
> Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

### Names and endorsement

MITRE, ATT&CK and ATLAS names are used here only to identify the reference catalogs, and MITRE names are labels only. ARES is not endorsed by or affiliated with MITRE. A mapping to a catalog label is not a claim of coverage or of full defense against that technique.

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
