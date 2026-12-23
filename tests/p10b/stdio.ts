import { once } from 'node:events';
import { stdin, stdout } from 'node:process';
import { withInterveneFixture } from './fixture.js';

const maximumLineBytes = 4096;
const invalidFrame = { status: 422, body: { error: 'fixture_invalid_request' } };

process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

async function write(message: unknown) {
  if (!stdout.write(JSON.stringify(message) + '\n')) await once(stdout, 'drain');
}

const role = process.argv[2];
if (role !== 'operator' && role !== 'owner' && role !== 'viewer') throw new Error('role must be operator, owner or viewer');

await withInterveneFixture(role, async ({ dispatch }) => {
  // LF is the delimiter; every byte before it counts, including CR in CRLF.
  const frame = Buffer.alloc(maximumLineBytes);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let used = 0;
  let overflow = false;
  await write({ event: 'ready' });

  for await (const chunk of stdin as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!overflow) {
        const bytes = end - start;
        if (bytes > maximumLineBytes - used) {
          overflow = true;
        } else {
          chunk.copy(frame, used, start, end);
          used += bytes;
        }
      }
      if (newline === -1) break;

      const length = used;
      const tooLarge = overflow;
      used = 0;
      overflow = false;
      start = newline + 1;
      if (tooLarge) {
        await write(invalidFrame);
      } else {
        let message: unknown;
        try {
          message = JSON.parse(utf8.decode(frame.subarray(0, length))) as unknown;
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
          await write(invalidFrame);
          continue;
        }
        await write(await dispatch(message));
      }
    }
  }
  // A nonempty tail is an invalid frame, never an implicit final line.
  if (used !== 0 || overflow) await write(invalidFrame);
});
