# Anonymous frozen explorer

This is the separate, read-only explorer of one completed, redacted case. The committed snapshot is the approved frozen delegated export described below. It serves that frozen export and nothing else: no live API, no account, no cookies, no writes and no model calls.

| Path | What it serves |
| --- | --- |
| `GET /explore` | The explorer page. It also opens at `/`. |
| `GET /showcase` | The same frozen case bundle as JSON. No live query, arbitrary ID, raw private evidence or model calls. |
| `GET /styles.css`, `/app.js`, `/snapshot.js` | The page's own static files. |

Only those paths exist. `GET /explore/` redirects to `/explore` with 308 and the same headers, with no cookie. Every other path returns 404, a malformed request target returns 400, and every method other than `GET` or `HEAD` returns 405, including on `/explore/`. The page loads only its own script and stylesheet files and sends no requests of its own. Its Content-Security-Policy defaults to same-origin, allowing only its own script and stylesheet, and blocks connections, forms, frames, images, fonts, media and workers. There is no form and no write control.

## Frozen, redacted export

The committed `snapshot.json` and `snapshot.js` are the approved frozen delegated export for the exact approved candidate artifact; see [Approved delegated export](#approved-delegated-export-approval-gated-public-path). Its approval record, provenance hashes and eight limits are inside the bundle. Its facts come from reviewed records and its live identifiers were replaced before the candidate was built.

A local synthetic human example is still available from `npm run explorer:export`: it runs one synthetic case through the real local API in manual mode and writes over `snapshot.json` and `snapshot.js` here. Use it only for local fixture work; do not commit that replacement while this checkout holds the approved export. That bundle is built from an explicit allowlist of fields. Before writing, every live identifier (case, evidence, finding, action and handoff UUIDs, principals, lab, organization, source actor, approval record and billing references) is replaced with a stable explorer-only alias such as `operator-1`, `owner-1`, `ref-001` and `approval-record-1`. Free-text fields, including action request text, decision text, invoice names and bill numbers, supplier, and handoff notes, are passed through the same alias replacement. The exporter re-reads its own output and fails if a UUID, a live principal, a grant identifier, a `bpr-` reference, a `ticket-`/`approval-PI-` style live token, an email address, a URL or a hostname remains, using case-insensitive matching.

The banner shows the export date in UTC, the approval record and the bundle's own limits, that Zoltra took no action, and that a script played the roles. The bundle also carries the export timestamp and a `read_only` marker. Each synthetic export stamps its time when it runs; re-running it updates that date and overwrites the committed files.

## Run

```sh
npm run build
node dist/apps/explorer/serve.js --port <free-loopback-port>
```

Open `http://127.0.0.1:<port>/explore`. The server binds `127.0.0.1` only, refuses reserved live-proof ports 3101 and 3102, and logs each request. Stop it with Ctrl+C. The files also work from any plain static file server that serves this directory, because the page reads `snapshot.js` with a script tag and nothing else.

## Sections

The committed approved delegated export links `#summary`, `#holds`, `#who`, `#approval`, `#release`, `#authority`, `#gaps` and `#source`: the held invoice and its authority, the two holds kept apart, who did what, the approval record, the hold, check and later Finance release, the standing grant, what is missing, and the source hashes and limits. A synthetic human example built with `npm run explorer:export` uses `#/explore`, `#/evidence`, `#/finding`, `#/actions` and `#/handoff`, opening with the approved frozen, redacted case, visibly dated, then observed behavior, why the record relates, what changed, business impact and the human decision.

All text is inserted as DOM text nodes, never as markup. Long identifiers wrap instead of hiding behind an ellipsis. No score appears anywhere.

## Unapproved frozen export candidate (local page only)

`bundle.ts` and `delegated-candidate-validation.ts` also have an offline builder and validator for a separate, unapproved frozen export candidate (`unapproved_frozen_export_candidate`). No candidate file is included in this repository. The public explorer page, `snapshot.json`, `snapshot.js`, the public server and the hosted service do not show or serve one, and the hosted image leaves out the candidate page and its script. Its header stays `approval_status: 'not_approved'`, `publication_allowed: false`, `read_only: true` and `gate_status: 'OPEN'`; the builder refuses approval, publication or other gate claims, and a candidate file must rebuild identically from its own facts. The public snapshot changed only after publication approval named the exact candidate artifact.

`candidate-serve.ts` shows one candidate file on this computer only:

```sh
npm run build
node dist/apps/explorer/candidate-serve.js --bundle <file outside this repository> --port <free-loopback-port>
```

Open `http://127.0.0.1:<port>/candidate`. No sign-in is needed. The server rebuilds the file with the builder's own rules and won't start if anything differs, if the file is another kind such as the public example or an approved export, if it is inside this repository, or if the port is 3101 or 3102. The page checks the kind again before drawing anything. It is read only and sends no requests of its own.

The page keeps the agent's hold apart from any earlier hold on the case: who allowed each, what the billing reader checked, how each ended, and what isn't recorded. It also lists every limit and source hash in the file. `app.js` draws these facts for this page and for an approved export on the public page. Here it only supplies that renderer; the public page's own part doesn't run.

## Approved delegated export (approval-gated public path)

`delegated-public-export.ts` turns one exact, unapproved candidate artifact plus one recorded publication approval into a public-shape approved delegated export (`approved_frozen_delegated_export`). It is offline and writes nothing until every check passes. The approval record names the SHA-256 of the exact redacted candidate artifact bytes:

```json
{
  "kind": "delegated_export_publication_approval",
  "decision": "approved",
  "candidate_sha256": "<64 lowercase hex characters of the exact candidate artifact bytes>",
  "approved_at": "<UTC time YYYY-MM-DDTHH:MM:SS[.sss]Z not before the candidate export>",
  "approved_by": "<non-empty label>"
}
```

The approved bundle keeps every candidate fact section and limits 2–8 unchanged. Only the header (`kind: 'approved_frozen_delegated_export'`, `label: 'Approved frozen, redacted delegated case'`, `approval_status: 'approved'`, `publication_allowed: true`, `read_only: true`, `gate_status: 'APPROVED_FOR_PUBLICATION'`), `provenance` (`source_candidate_sha256`, `builder: 'delegated-approved-export-v1'`, `publication_approval: 'approved'`), a top-level `approval` record and limit 1 change. The serializer writes `snapshot.json` and `snapshot.js` with the same `window.ARES_EXPLORER_SNAPSHOT` global as the public example.

Run it only after publication approval exists:

```sh
npm run build
node dist/apps/explorer/export.js --approved --candidate <file outside this repository> --approval <file outside this repository> [--out <directory>] [--live-tokens <file outside this repository>]
```

A missing approval record, a decision other than `approved`, a different `candidate_sha256`, an `approved_at` that is not a real UTC timestamp or predates the candidate export, a reformatted or non-canonical candidate, a candidate that does not rebuild from its own facts, or a candidate, approval or live-token list inside this repository stops the export before either snapshot file is written. Refusals name a generic reason and never echo a matched private token. The optional live-token file has one private token per line and is checked the same way as the candidate's live-token list. The repository's committed `snapshot.json` and `snapshot.js` are the approved delegated export produced for the approved candidate SHA-256 recorded in the file; the candidate artifact, approval input file and provenance map stay outside the repository and are not included here.

The public page can draw an approved export, on one page with links to each section. It first checks the header, the approval record and its time. Then it puts the candidate's original header text back, hashes the result and compares it with the approved SHA-256. A changed, missing or added fact, an unapproved candidate or an approval for another file shows "This case did not load" and nothing from the file. The check needs a browser with Web Crypto, which means HTTPS or a loopback address. It shows that the file matches its approval record. It can't show who wrote that record, so the review before publishing still matters. `/showcase` returns `snapshot.json` as it is, without this check.

## Limits

The committed snapshot is the approved, redacted delegated export; it is the approved example only and makes no claim about any other case. The hosted ARES service serves the same routes at `https://ares.zoltra.io/explore` and `https://ares.zoltra.io/showcase`, with the same no-cookie, no-live-ID, method and Content-Security-Policy rules described above. No live lab, write route, account or model call is part of this explorer, and no released case is claimed.
