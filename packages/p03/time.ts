const LocalWall = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const UtcShape = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

function validUtcParts(value: string): RegExpMatchArray | null {
  const m = UtcShape.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const stamp = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, 0);
  const check = new Date(stamp);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 ||
    check.getUTCDate() !== +d || check.getUTCHours() !== +h ||
    check.getUTCMinutes() !== +mi || check.getUTCSeconds() !== +s) return null;
  return m;
}

export function isP03Time(value: string): boolean {
  return validUtcParts(value) !== null;
}

export function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function fraction6(fraction: string | undefined): string {
  return (fraction ?? '').padEnd(6, '0').slice(0, 6);
}

export function nowUtc(): string {
  return `${new Date().toISOString().slice(0, 23)}000Z`;
}

function formatEpochWithFraction(epochMs: number, fraction: string): string {
  return `${new Date(epochMs).toISOString().slice(0, 19)}.${fraction6(fraction)}Z`;
}

// Zammad emits ISO-8601 with an explicit zone; naive input is rejected.
export function normalizeZammadTime(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!m) throw new Error('invalid_explicit_utc_timestamp');
  const [, y, mo, d, h, mi, s, frac, zone, sign, oh, om] = m;
  const base = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, 0);
  const check = new Date(base);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 ||
    check.getUTCDate() !== +d || check.getUTCHours() !== +h ||
    check.getUTCMinutes() !== +mi || check.getUTCSeconds() !== +s) {
    throw new Error('invalid_explicit_utc_timestamp');
  }
  let offsetMs = 0;
  if (zone !== 'Z') {
    const hours = +oh;
    const minutes = +om;
    if (hours > 23 || minutes > 59) throw new Error('invalid_explicit_utc_timestamp');
    offsetMs = (sign === '+' ? 1 : -1) * (hours * 60 + minutes) * 60_000;
  }
  return formatEpochWithFraction(base - offsetMs, frac ?? '0');
}

function zonedParts(timeZone: string, epochMs: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(epochMs));
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { y: read('year'), mo: read('month'), d: read('day'), h: read('hour'), mi: read('minute'), s: read('second') };
}

// Frappe serializes naive site-local wall time. Convert using the configured, runtime-verified IANA zone.
export function naiveLocalToUtc(local: string, timeZone: string): string {
  if (!validTimeZone(timeZone)) throw new Error('invalid_time_zone');
  const m = LocalWall.exec(local);
  if (!m) throw new Error('invalid_naive_timestamp');
  const [, y, mo, d, h, mi, s, frac] = m;
  const wallAsUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, 0);
  const calendar = new Date(wallAsUtc);
  if (calendar.getUTCFullYear() !== +y || calendar.getUTCMonth() !== +mo - 1 ||
    calendar.getUTCDate() !== +d || calendar.getUTCHours() !== +h ||
    calendar.getUTCMinutes() !== +mi || calendar.getUTCSeconds() !== +s) {
    throw new Error('invalid_naive_timestamp');
  }
  let guess = wallAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const seen = zonedParts(timeZone, guess);
    const seenAsUtc = Date.UTC(seen.y, seen.mo - 1, seen.d, seen.h, seen.mi, seen.s, 0);
    const offset = seenAsUtc - guess;
    const next = wallAsUtc - offset;
    if (next === guess) break;
    guess = next;
  }
  const landed = zonedParts(timeZone, guess);
  if (landed.y !== +y || landed.mo !== +mo || landed.d !== +d ||
    landed.h !== +h || landed.mi !== +mi || landed.s !== +s) {
    throw new Error('invalid_naive_timestamp');
  }
  return formatEpochWithFraction(guess, frac ?? '0');
}

// Local wall-clock calendar date and time for an explicit UTC instant in an IANA zone.
export function localWallInZone(value: string, timeZone: string): { date: string; time: string } {
  if (!isP03Time(value)) throw new Error('invalid_utc_timestamp');
  if (!validTimeZone(timeZone)) throw new Error('invalid_time_zone');
  const p = zonedParts(timeZone, Date.parse(value));
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    date: `${p.y}-${pad(p.mo)}-${pad(p.d)}`,
    time: `${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`,
  };
}
