import type { P19SequenceView } from '../contracts/p19.js';
import type { P19LoadedObservation } from './signals.js';

// Printable ASCII words separated by single spaces already satisfy both
// normalization passes; everything else takes the full cleaning path.
const SIMPLE_CLIP = /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/;
export function clip(value: string, max = 400): string {
  if (SIMPLE_CLIP.test(value)) return value.length <= max ? value : value.slice(0, max);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max && !/[\uD800-\uDBFF]/.test(cleaned)) return cleaned;
  return [...cleaned].slice(0, max).join('');
}

// An observation is late when its event happened before a later event in the
// same sequence but it arrived after that later record was already received.
// Event order is non-decreasing, so one reverse pass keeps the minimum arrival
// time among strictly later event-time groups.
export function lateArrivalRefs(eventOrdered: readonly P19LoadedObservation[]): Set<string> {
  const late = new Set<string>();
  let minLaterReceived: string | null = null;
  let index = eventOrdered.length - 1;
  while (index >= 0) {
    const occurredAt = eventOrdered[index]!.record.occurred_at;
    let groupStart = index;
    while (groupStart > 0 && eventOrdered[groupStart - 1]!.record.occurred_at === occurredAt) {
      groupStart -= 1;
    }
    if (minLaterReceived !== null) {
      for (let i = groupStart; i <= index; i += 1) {
        if (minLaterReceived < eventOrdered[i]!.received_at) late.add(eventOrdered[i]!.ref);
      }
    }
    for (let i = groupStart; i <= index; i += 1) {
      const received = eventOrdered[i]!.received_at;
      if (minLaterReceived === null || received < minLaterReceived) minLaterReceived = received;
    }
    index = groupStart - 1;
  }
  return late;
}

function deepViewEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!deepViewEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    if (leftKeys.length !== Object.keys(rightRecord).length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
      if (!deepViewEqual(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
  }
  return false;
}

// Order-insensitive deep equality for persisted sequence revisions. Revision
// and pending-sync metadata are lifecycle bookkeeping; the rest of the view is
// the materialized sequence state that changes when evidence arrives or
// withdraws. Postgres jsonb reorders keys, so object key order never matters.
export function sameSequenceView(left: P19SequenceView, right: P19SequenceView): boolean {
  const { revision: _leftRevision, pending_sync: _leftPending, ...leftRest } = left;
  const { revision: _rightRevision, pending_sync: _rightPending, ...rightRest } = right;
  return deepViewEqual(leftRest, rightRest);
}
