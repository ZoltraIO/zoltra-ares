# Local console

This is a static analyst console for one fictional invoice dispute. Open `index.html` in a browser. It needs no build step, server, account or network connection.

Opened this way, the page is not connected to the local manual API. `fixture.js` holds the case in memory and follows the version 1.0 contract shapes. The IDs that start with `fixture-`, along with the received and opened times, are made by the page.

## What you can try

1. Open the case from Shift or Queue.
2. Follow a claim to its evidence, open the invoice, then use the return control. Next to the original record, the Evidence tab lists what the record doesn't show. Your reason never appears there.
3. Under **Your finding**, nothing is chosen for you. Choose **Leave open** if the evidence isn't enough. That records nothing, and the case stays open with its owner. Or choose how to resolve it (confirmed incident, benign, routine dispute or inconclusive), enter a reason and select **Record disposition**. The receipt is simulated and shows the disposition you chose. After a reload or a demo reset, every choice starts blank again. A kept reason draft is shown read-only, with the disposition you had chosen, until you choose one again.
4. To see a stale case, reset the demo, choose a disposition and write a reason. Select **Simulate a change elsewhere**, then record your disposition. The page refuses it and keeps your draft and the disposition you chose.

Reloading resets the case. An unfinished draft stays in the tab's session storage until you record it, discard it or close the tab.

| Key | Action |
| --- | --- |
| `↑` `↓` | Move through the focused list |
| `Enter` | Open the focused item |
| `Esc` | Go back one layer, except while typing |
| `/` | Find evidence, except while typing |

No shortcut records a disposition. Pressing `Enter` on a choice doesn't submit it.

## Isolated browser test

The same page can read and write a real case in a scratch database, but only inside a test driver that answers for it. `manual-client.js` turns on when both of these are true:

- The page's origin is exactly `http://ares.p05b.test`. This is a virtual origin. The driver answers for it without a socket or a DNS lookup.
- The page's `<head>` has one `<meta name="ares-test-profile" content="p05b-manual">`, added by the driver to its own copy of `index.html`.

Nothing in the address can turn it on. Without both, the page is the offline fixture and makes no requests.

The driver serves `/`, `/styles.css`, `/fixture.js`, `/manual-client.js` and `/app.js`. In its copy of the page it also replaces the Content-Security-Policy meta tag, changing `connect-src 'none'` to `connect-src 'self'`. It passes API requests to `tests/p05b/stdio.ts` one at a time and blocks everything else.

In this mode there are no demo controls and no simulated results. A failed read never falls back to the fixture.

| What happened | What the page does |
| --- | --- |
| The decision was recorded | Reads the case again and shows the receipt from its timeline |
| Recorded, but the case couldn't be read again | Says it is recorded and offers to read the timeline |
| No usable reply, or the page was reloaded while sending | Says the decision is unconfirmed. You can check the case or send the same request again |
| The case had already changed | Keeps your draft and offers the latest revision |
| The API refused it | Says why, records nothing and keeps your draft |

The page never sends a decision again by itself. A request whose result is unknown is kept in session storage for that analyst and case, so it is still there after a reload. You can't edit its reason until the result is known.

## Response and authority

The case view has a **Response** tab, and the rail has **Authority**. Both work only in the isolated browser test and use only the P08/P10 routes in `apps/api/manual.ts`: `GET /api/v1/actions`, `/api/v1/authority`, `/api/v1/pauses` and `/api/v1/cases/:id/defender-turns`, plus `POST` to `/api/v1/actions/:id/decisions`, `/api/v1/actions/:id/rechecks`, `/api/v1/cases/:id/requests`, `/api/v1/cases/:id/takeover`, `/api/v1/pauses` and `/api/v1/authority/changes`. Opened as a file, both say the offline fixture has no actions or grants.

- **Decision sheet.** A 440px sheet beside the case shows an action that waits for a decision. It repeats the target and organization, then shows the exact change, who is affected, the undo step, the recheck deadline, what happens if no one responds, the current state and who asked. Nothing is chosen for you. You can approve this scope once, decline, or take over. Taking over calls the P10 takeover route: it pauses autonomous writes on this case, assigns the case to you and records who and when; it never claims to undo anything already sent. Each needs a reason, and Enter in the reason box never sends. Once an action is issued, the sheet shows its real status from the API, such as sending, done, partly done or unknown. A pause is never called undo.
- **Autonomous writes.** Four rows keep apart a pause on this case, a lab-wide pause, a defender that is down or not reached, and an action waiting on a person. Operators and owners can pause or resume this case, and pause everywhere. Only an owner can resume everywhere, so an operator sees that button disabled with `owner_required`.
- **Release and recheck.** On a hold this system placed and confirmed, an operator can request a release. It goes through `bill.release`, waits for an operator decision and never rides a standing grant. **Recheck now** reads Finance again without writing. It shows either that nothing changed since the confirmed readback, or a conflict with each changed field shown before and after.
- **Defender turns.** Each turn lists every tool call with its decision, reason and committed action status. Containment comes only from the `containment` block built from committed records. The defender's own words are shown as unverified text and never as a status.
- **Authority.** A read-only table lists each grant's action, scope, exclusions, evidence condition, validity, allowed impact, grant owner, last use and revoke. Operators can revoke with a reason. Only an owner can enable a grant again, so an operator sees the control disabled with `owner_required`. Viewers see no write controls anywhere.
- Agent requests inside a grant act without waiting. These screens add no approval step to them.

The browser test for these screens uses `tests/p08b/stdio.ts <operator|owner|viewer>`. It runs the real P08 services against a scratch database and the P03 loopback fake ERP. It seeds a dispute case whose invoice is held by a defender turn under an active grant, a second case with a waiting wider request on two other invoices (one invoice has at most one open hold action), and a revoked grant, and serves the routes above for both cases.

## Intervene, save context and hand off

These P10 screens work only in the isolated browser test. They use the P10 routes in `apps/api/manual.ts` and nothing else (see `docs/local-p10.md`). Opened as a file, each says it needs the local test API and shows nothing.

- **Takeover.** The Response tab has a **Take over and pause this case** form. A takeover assigns the case to you, pauses its autonomous writes and records who took over and when. The case header shows **Taken over by …**. Anything already in flight keeps its real status, and nothing is ever called undone.
- **Stale and sustained.** The state list has six separate rows: case pause, lab-wide pause, defender, waiting on a person, source freshness (**Stale** or **Fresh**) and incident (**Sustained**, with the reason). They never merge into one flag. The stale and sustained limits come from `config/p10-freshness.json`.
- **Saved context.** **Save context** opens from a correction or from Authority. The form asks for the instruction, organization, identities, operation, exception, start and end, and affected cases. An optional section narrows one standing grant: remove its target, lower its amount limit, start later or end earlier. **Save** appears only after a **Preview** of the exact input. The preview lists the matching cases and either says the context grants nothing or shows the exact enforced change. Each saved context has edit, history (with field changes per revision) and revoke. When a context comes up again on a case, the Response tab shows that it matches, or names the fact that changed.
- **Grants.** Each grant opens a page with its revision history (author, time and the fields that changed) and a **Revise** form. An owner can widen or narrow. An operator can only narrow, and sees **Raise the limit**, **Extend the window** and **Change the target** disabled with `owner_required`.
- **Findings.** The case has a **Findings** tab. A finding cites the case's evidence. It is never edited. **Correct this finding** records a new linked record, and the original keeps its text with a **Corrected** chip.
- **Messages.** Hold Space and press `/` outside a text field, or use **Messages** in the header, to open a 408px overlay on the right. It shows **Only you can see this thread.**, the object chip and the last messages. A plain Space still scrolls, and typing or composing text is never intercepted. **Full screen** shows the same thread and the same unsent draft. Escape closes the overlay and puts focus back where it was. The topic changes only with **Change topic**. A refresh never moves an unsent draft.
- **Drafts.** Decision reasons, findings and chat messages are saved through the drafts route as you type. If the case or action moves after you start, the form says **This changed since you started** and keeps your draft exactly. **Continue from revision N** keeps the text and clears the note.
- **Handoffs.** **Handoffs** in the rail lists recorded handoffs and lets you leave one for a named person. Each is a fixed copy of open cases, waiting decisions, pauses, active grants, open payment reconciliations and notes. Only the receiver can acknowledge it, and after that it is read-only. After the response state has been read on another screen, the Shift page also shows the latest handoff addressed to you. Shift starts no reads of its own.
- Viewers can read all of this and see no write controls.

The browser test for these screens uses `tests/p10b/stdio.ts <operator|owner|viewer>`. It runs the real P08 and P10 services against a scratch database and the P03 loopback fake ERP. It seeds three cases (two on the same invoice), a defender turn whose hold is then released through ARES, a waiting wider request on the released invoice and one other (one invoice has at most one open hold action), an active and a revoked grant, two saved contexts, one finding, one open payment reconciliation and a handoff to the analyst. Driver-only hooks move another case, move the loaded case and age the source reads. Each request frame from the test driver is limited to 4096 bytes, so very long form text is refused by the test transport.

## Coverage screen

**Coverage** in the rail shows the P07 coverage read in the isolated test only. It reads `GET /api/v1/coverage` and, for one technique, `GET /api/v1/coverage?framework=&technique=`. It sends nothing else and writes nothing. Opened as a file, the screen says the offline fixture has no coverage data.

- ATT&CK Enterprise and ATLAS are shown as two separate views with their pinned release. Each tactic has one of four states: observed and detected, telemetry with no detection, not observable in this lab, or no evidence yet. ATT&CK shows how many of its 15 tactics are observed and detected. ATLAS shows the same count and says its 13-of-16 minimum target is not met. There is no percentage and no combined score.
- Selecting a tactic lists its detections: the technique, the cited fields and values, the local fixture source record and the linked case. Unresolved proposals and mappings without a verified case are listed apart, marked **Not counted**, with the reason.
- Selecting a detection's case opens the cases behind that technique in the case header and timeline layout, read only. This console records a disposition only on the invoice dispute it loaded.
- Every coverage page says the data is controlled synthetic fixture-only lab data. Local fixture records are never called invoices, even though their subject reuses the `native_invoice_id` key. This local screen is not qualifying coverage or final V1 acceptance.
- A failed coverage read shows no coverage at all, says when it failed and offers **Read coverage again**.

The browser test for this screen uses `tests/p07b/stdio.ts` in place of `tests/p05b/stdio.ts`. It seeds the same invoice case plus the P07 local synthetic fixture records, cases and behavior fixtures, and serves only reads.

## Not built yet

- Case list, shift and entity endpoints. Shift, Queue and Entity show the one loaded case
- Paging through search results
- Sign-in, or any use outside the isolated test
- Bundled fonts; the page uses matching fonts if they are installed and system fonts otherwise

The version 1.0 contract has no severity field, so the console shows "Not set". After opening, a case can be resolved, taken over or have evidence attached. The timeline names each one, and an attached record shows its ID and any note. This page has no control for attaching. In the offline demo the only change is a resolution, so a stale case there is always an already resolved one.
