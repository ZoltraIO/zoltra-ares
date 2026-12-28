import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { TSchema } from '@sinclair/typebox';
import {
  NativeObservationRecord as NativeObservationRecordSchema,
  type NativeObservationRecord,
} from '../contracts/v1.js';
import {
  P19SequenceRevisionView as P19SequenceRevisionViewSchema,
  P19SequenceView as P19SequenceViewSchema,
  P19SequencesRead as P19SequencesReadSchema,
  type P19SequenceRevisionView, type P19SequenceView, type P19SequencesRead,
} from '../contracts/p19.js';
import {
  ObservedBehaviorFixture as ObservedBehaviorFixtureSchema,
  type ObservedBehaviorFixture,
} from '../contracts/p07.js';

// Compiled validators for the hot read/ingestion schemas. TypeBox's stock
// uniqueItems check runs a BigInt FNV1A hash over every element of every
// unique array; on sequence views that is most of the validation cost. These
// validators compile the same schema with uniqueItems removed and enforce
// uniqueness with a Set over the schema's own unique array paths. Any schema
// change still flows through the contracts; only the uniqueness mechanism is
// faster and it rejects the same duplicates.

type UniquePath = Array<string>;

function collectPaths(schema: unknown, path: UniquePath, out: UniquePath[]): void {
  if (Array.isArray(schema)) return;
  if (!schema || typeof schema !== 'object') return;
  const node = schema as Record<string, unknown>;
  if (node.uniqueItems === true) out.push(path);
  if (node.properties && typeof node.properties === 'object') {
    for (const [key, child] of Object.entries(node.properties as Record<string, unknown>)) {
      collectPaths(child, [...path, key], out);
    }
  }
  if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) {
    collectPaths(node.items, [...path, '*'], out);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      for (const child of branches) collectPaths(child, path, out);
    }
  }
  if (node.additionalProperties && typeof node.additionalProperties === 'object') {
    collectPaths(node.additionalProperties, [...path, '+'], out);
  }
}

function cloneWithoutUnique(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneWithoutUnique);
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<PropertyKey, unknown>;
  const out: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(source)) {
    if (key === 'uniqueItems') continue;
    out[key] = cloneWithoutUnique(source[key]);
  }
  return out;
}

function stableKey(item: unknown): string {
  if (item === null) return 'n:null';
  const kind = typeof item;
  if (kind === 'string') return `s:${String(item)}`;
  if (kind === 'number' || kind === 'boolean' || kind === 'bigint') {
    return `${kind}:${String(item)}`;
  }
  if (Array.isArray(item)) return `a:[${item.map(stableKey).join(',')}]`;
  if (kind === 'object') {
    const source = item as Record<string, unknown>;
    return `o:{${Object.keys(source).sort().map((key) =>
      `${JSON.stringify(key)}:${stableKey(source[key])}`).join(',')}}`;
  }
  return `${kind}:${String(item)}`;
}

function uniqueAt(value: unknown, path: UniquePath): boolean {
  let nodes: unknown[] = [value];
  for (const step of path) {
    if (step === '*') {
      nodes = nodes.flatMap((node) => Array.isArray(node) ? node : []);
    } else if (step === '+') {
      nodes = nodes.flatMap((node) =>
        node && typeof node === 'object' && !Array.isArray(node)
          ? Object.values(node as Record<string, unknown>) : []);
    } else {
      nodes = nodes.map((node) =>
        node && typeof node === 'object' && !Array.isArray(node)
          ? (node as Record<string, unknown>)[step] : undefined);
    }
  }
  for (const candidate of nodes) {
    if (candidate === undefined || candidate === null) continue;
    if (!Array.isArray(candidate)) return false;
    const seen = new Set<string>();
    for (const item of candidate) {
      const key = stableKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
    }
  }
  return true;
}

function compileFast(schema: TSchema): (value: unknown) => boolean {
  const paths: UniquePath[] = [];
  collectPaths(schema, [], paths);
  const uniquePaths: UniquePath[] = [];
  const seenPaths = new Set<string>();
  for (const path of paths) {
    const key = JSON.stringify(path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    uniquePaths.push(path);
  }
  const check = TypeCompiler.Compile(cloneWithoutUnique(schema) as TSchema);
  return (value: unknown): boolean => {
    if (!check.Check(value)) return false;
    for (const path of uniquePaths) {
      if (!uniqueAt(value, path)) return false;
    }
    return true;
  };
}

const validNativeRecord = compileFast(NativeObservationRecordSchema);
const validSequenceView = compileFast(P19SequenceViewSchema);
const validSequenceRevisionView = compileFast(P19SequenceRevisionViewSchema);
const validSequencesRead = compileFast(P19SequencesReadSchema);
const validObservedBehavior = compileFast(ObservedBehaviorFixtureSchema);

export function isNativeObservationRecord(value: unknown): value is NativeObservationRecord {
  return validNativeRecord(value);
}

export function isP19SequenceView(value: unknown): value is P19SequenceView {
  return validSequenceView(value);
}

export function isP19SequenceRevisionView(value: unknown): value is P19SequenceRevisionView {
  return validSequenceRevisionView(value);
}

export function isP19SequencesRead(value: unknown): value is P19SequencesRead {
  return validSequencesRead(value);
}

export function isObservedBehaviorFixture(value: unknown): value is ObservedBehaviorFixture {
  return validObservedBehavior(value);
}
