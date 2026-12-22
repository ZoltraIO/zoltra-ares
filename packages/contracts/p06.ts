import { Type, type Static } from '@sinclair/typebox';
import { Finding, Id, ObservePacket, TurnDocument } from './v1.js';

const Closed = { additionalProperties: false };
const Version = Type.Literal('1.0');
const Time = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$' });

export const DefenderConnection = Type.Union([
  Type.Literal('connected'), Type.Literal('disconnected'), Type.Literal('unknown'),
]);
export type DefenderConnection = Static<typeof DefenderConnection>;

export const DefenderStatus = Type.Object({
  v: Version, lab_id: Id,
  mode: Type.Union([Type.Literal('manual'), Type.Literal('fixture')]),
  live: Type.Literal(false),
  connection: DefenderConnection,
  checked_at: Type.Union([Time, Type.Null()]),
}, Closed);
export type DefenderStatus = Static<typeof DefenderStatus>;

export const ObservationTurnRequest = Type.Object({
  v: Version, request_id: Id, evidence_ref: Id,
}, Closed);
export type ObservationTurnRequest = Static<typeof ObservationTurnRequest>;

export const DefenderTurnResult = Type.Object({
  state: Type.Union([Type.Literal('applied'), Type.Literal('stale')]),
  outputs: Type.Array(Finding, { minItems: 1, maxItems: 1 }),
  recorded_at: Time,
}, Closed);
export type DefenderTurnResult = Static<typeof DefenderTurnResult>;

export const DefenderTurnView = Type.Object({
  v: Version, lab_id: Id, turn_id: Id, created_at: Time,
  live: Type.Literal(false),
  connection: DefenderConnection,
  checked_at: Type.Union([Time, Type.Null()]),
  packet: ObservePacket,
  document: Type.Union([TurnDocument, Type.Null()]),
  result: Type.Union([DefenderTurnResult, Type.Null()]),
}, Closed);
export type DefenderTurnView = Static<typeof DefenderTurnView>;
