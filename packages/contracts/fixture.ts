import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import { isUtc, ObservePacket, TurnDocument, type Observation, type CaseSnapshot } from './v1.js';

export function samplePacket(lab: string, observation: Observation, cases: CaseSnapshot[] = []): ObservePacket {
  return {
    v: '1.0', lab_id: lab, turn_id: 'fixture-turn-1', created_at: observation.received_at,
    kind: 'observe', commander_id: 'example-defender', context_id: 'fixture-context',
    authority_revision: 0, cases, observations: [observation],
    batch: { batch_id: 'fixture-batch', part: 1, parts: 1, first_seq: 1, last_seq: 1, through_seq: 1 },
    inputs: [], precedents: [], grants: [], capabilities: [], gaps: [],
  };
}

// In-memory contract example; no listener, network client, inference, or case mutation.
export class ExampleDefender {
  private readonly turns = new Map<string, { packet: ObservePacket; document: TurnDocument }>();
  constructor(private readonly lab: string) {}

  handle(method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown) {
    if (lab !== this.lab) return { status: 403 };
    const entry = this.turns.get(turn);
    if (method === 'PUT') {
      if (!Value.Check(ObservePacket, body) || body.lab_id !== lab || body.turn_id !== turn)
        return { status: 422 };
      const [observation] = body.observations;
      if (![body.created_at, observation.occurred_at, observation.received_at].every(isUtc))
        return { status: 422 };
      if (body.cases.some((view) => !isDeepStrictEqual(view.scope, observation.subject) ||
        view.evidence_refs.some((ref) => ref !== observation.ref))) return { status: 422 };
      if (entry) return isDeepStrictEqual(entry.packet, body)
        ? { status: 200, body: structuredClone(entry.document) } : { status: 409 };
      const document: TurnDocument = { v: '1.0', lab_id: lab, turn_id: turn,
        updated_at: body.created_at, status: 'accepted' };
      this.turns.set(turn, { packet: structuredClone(body), document });
      return { status: 202, body: structuredClone(document) };
    }
    if (!entry) return { status: 404 };
    if (method === 'DELETE' && entry.document.status === 'accepted') {
      entry.document = { ...entry.document, status: 'cancelled' };
    }
    return { status: 200, body: structuredClone(entry.document) };
  }

  complete(turn: string) {
    const entry = this.turns.get(turn);
    if (!entry || entry.document.status !== 'accepted') return;
    const [evidence] = entry.packet.observations;
    const document: TurnDocument = { ...entry.document, status: 'completed', outputs: [{
      output_id: 'fixture-finding', type: 'finding', evidence_refs: [evidence.ref],
      subject: evidence.subject, observed_behavior: 'Invoice dispute recorded',
      severity: 'informational', why: 'The source recorded a dispute on this invoice.',
      uncertainty: 'No payment or approval outcome was observed.', contrary_evidence: [], mappings: [],
    }] };
    if (!Value.Check(TurnDocument, document)) throw new Error('Invalid fixture document');
    entry.document = document;
  }
}
