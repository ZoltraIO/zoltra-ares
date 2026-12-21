# Local console

This is a static analyst console for one fictional invoice dispute. Open `index.html` in a browser. It needs no build step, server, account or network connection.

Opened this way, the page is not connected to the local manual API. `fixture.js` holds the case in memory and follows the version 1.0 contract shapes. The IDs that start with `fixture-`, along with the received and opened times, are made by the page.

## What you can try

1. Open the case from Shift or Queue.
2. Follow a claim to its evidence, open the invoice, then use the return control. Next to the original record, the Evidence tab lists what the record doesn't show. Your reason never appears there.
3. Under **Your finding**, nothing is chosen for you. Choose **Leave open** if the evidence isn't enough. That records nothing, and the case stays open with its owner. Or choose **Resolve as a routine dispute**, enter a reason and select **Record disposition**. The receipt is simulated. After a reload or a demo reset, both choices start blank again. A kept reason draft is shown read-only until you choose Resolve again.
4. To see a stale case, reset the demo, choose **Resolve as a routine dispute** and write a reason. Select **Simulate a change elsewhere**, then record your disposition. The page refuses it and keeps your draft.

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

## Not built yet

- Case list, shift and entity endpoints. Shift, Queue and Entity show the one loaded case
- Paging through search results
- Sign-in, or any use outside the isolated test
- Bundled fonts; the page uses matching fonts if they are installed and system fonts otherwise

The version 1.0 contract has no severity field, so the console shows "Not set". Its only case change after opening is a resolution, so a stale case here is always an already resolved one.
