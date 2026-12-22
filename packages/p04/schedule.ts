import type { ResponsibilityObligation, ResponsibilityRecurrence } from '../contracts/p04.js';
import { isP03Time, localWallInZone, naiveLocalToUtc, validTimeZone } from '../p03/time.js';

function addDaysToDate(date: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error('invalid_local_date');
  const stamp = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * 86_400_000;
  return new Date(stamp).toISOString().slice(0, 10);
}

function shiftLocalTime(localTime: string, seconds: number): string | null {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(localTime);
  if (!m) return null;
  const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + seconds;
  if (total < 0 || total >= 86_400) return null;
  const hour = Math.floor(total / 3600);
  const minute = Math.floor((total % 3600) / 60);
  const second = total % 60;
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

function localEpochDay(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error('invalid_local_date');
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

function localSlotUtc(
  localDate: string, recurrence: ResponsibilityRecurrence, timeZone: string,
): string {
  for (const shift of [0, 900, 1800, 3600]) {
    const localTime = shiftLocalTime(recurrence.local_time, shift);
    if (localTime === null) continue;
    try {
      return naiveLocalToUtc(`${localDate} ${localTime}`, timeZone);
    } catch {
      // The local wall time does not exist that day; try a later one.
    }
  }
  throw new Error('invalid_local_occurrence');
}

// Next occurrence by local calendar day in the owner's time zone, returned as UTC audit time.
// A local wall time that does not exist that day (daylight-saving jump) moves forward to the
// first later valid local time on the same date.
export function nextLocalOccurrence(
  occurrenceAt: string,
  recurrence: ResponsibilityRecurrence,
  timeZone: string,
): string {
  if (!isP03Time(occurrenceAt)) throw new Error('invalid_utc_timestamp');
  if (!validTimeZone(timeZone)) throw new Error('invalid_time_zone');
  const localDate = addDaysToDate(
    localWallInZone(occurrenceAt, timeZone).date, recurrence.every_days,
  );
  return localSlotUtc(localDate, recurrence, timeZone);
}

// First recurrence slot strictly after `afterUtc`, starting from the persisted next slot and
// skipping every local-calendar slot absorbed by one open obligation.
export function firstOccurrenceAfter(
  nextDueAt: string,
  recurrence: ResponsibilityRecurrence,
  timeZone: string,
  afterUtc: string,
): string {
  if (!isP03Time(nextDueAt) || !isP03Time(afterUtc)) {
    throw new Error('invalid_utc_timestamp');
  }
  if (!validTimeZone(timeZone)) throw new Error('invalid_time_zone');
  const afterMs = Date.parse(afterUtc);
  if (Date.parse(nextDueAt) > afterMs) return nextDueAt;
  const startDate = localWallInZone(nextDueAt, timeZone).date;
  const afterDate = localWallInZone(afterUtc, timeZone).date;
  const dayDiff = localEpochDay(afterDate) - localEpochDay(startDate);
  const jumpSteps = Math.max(0, Math.floor(dayDiff / recurrence.every_days) - 1);
  let cursor = jumpSteps > 0
    ? localSlotUtc(
      addDaysToDate(startDate, jumpSteps * recurrence.every_days), recurrence, timeZone,
    )
    : nextDueAt;
  while (Date.parse(cursor) <= afterMs) {
    cursor = nextLocalOccurrence(cursor, recurrence, timeZone);
  }
  return cursor;
}

export function addSecondsUtc(time: string, seconds: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/.exec(time);
  if (!m || !isP03Time(time)) throw new Error('invalid_utc_timestamp');
  const baseSeconds = Date.UTC(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]),
  ) / 1000;
  const totalMicros = (baseSeconds + seconds) * 1_000_000 + Number(m[7]);
  const wholeSeconds = Math.floor(totalMicros / 1_000_000);
  const micros = totalMicros - wholeSeconds * 1_000_000;
  return `${new Date(wholeSeconds * 1000).toISOString().slice(0, 19)}.${String(micros).padStart(6, '0')}Z`;
}

export function localOccurrenceMatches(
  instant: string, recurrence: ResponsibilityRecurrence, timeZone: string,
): boolean {
  try {
    const localDate = localWallInZone(instant, timeZone).date;
    return naiveLocalToUtc(`${localDate} ${recurrence.local_time}`, timeZone) === instant;
  } catch {
    return false;
  }
}

export type ResponsibilityWakeItem = {
  qitem_id: string;
  summary: string;
  body: string;
  tags: string[];
};

// Deterministic native-queue item for one obligation. The queue create retry identity is
// qitem_id, so repeated startup or delivery targets the same row instead of creating another.
export function responsibilityWakeItem(obligation: ResponsibilityObligation): ResponsibilityWakeItem {
  const body = [
    'Scheduled Copperline responsibility',
    '',
    `Title: ${obligation.title}`,
    `Source: ${obligation.source.kind} ${obligation.source.ref}`,
    `Owner: ${obligation.owner_participant_id}`,
    `Organization: ${obligation.org_id}`,
    `Occurrence due (UTC): ${obligation.occurrence_due_at}`,
    `Deadline (UTC): ${obligation.deadline}`,
    `Obligation: ${obligation.obligation_id}`,
    `Responsibility: ${obligation.responsibility_id}`,
    `Queue item: ${obligation.queue_item_id}`,
    '',
    'Read the durable P04 record before acting. Resolve the occurrence through the P04 coordinator when the obligation is met; closing this queue item alone does not complete it.',
  ].join('\n');
  return {
    qitem_id: obligation.queue_item_id,
    summary: obligation.title,
    body,
    tags: ['p04', 'scheduled-responsibility'],
  };
}
