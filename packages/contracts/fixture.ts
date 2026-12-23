import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import {
  isUtc, MessagePacket, ObservePacket, TurnDocument,
  type DefenderPacket, type Observation, type CaseSnapshot,
} from './v1.js';
import { ToolTurnDocument, ToolTurnPacket } from './p08.js';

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
  private readonly turns = new Map<string, {
    packet: DefenderPacket | ToolTurnPacket;
    document: TurnDocument | ToolTurnDocument;
  }>();
  constructor(private readonly lab: string) {}

  handle(method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown) {
    if (lab !== this.lab) return { status: 403 };
    const entry = this.turns.get(turn);
    if (method === 'PUT') {
      const observe = Value.Check(ObservePacket, body);
      const message = !observe && Value.Check(MessagePacket, body);
      const tool = !observe && !message && Value.Check(ToolTurnPacket, body);
      if ((!observe && !message && !tool) || !body || typeof body !== 'object' ||
          (body as { lab_id?: unknown }).lab_id !== lab ||
          (body as { turn_id?: unknown }).turn_id !== turn)
        return { status: 422 };
      const packet = body as DefenderPacket | ToolTurnPacket;
      const observations = packet.kind === 'tool' ? [packet.observation] : packet.observations;
      if (![packet.created_at, ...observations.flatMap((observation) =>
        [observation.occurred_at, observation.received_at])].every(isUtc)) return { status: 422 };
      if (packet.kind === 'observe' && (packet.batch.part > packet.batch.parts ||
        packet.batch.first_seq > packet.batch.last_seq ||
        packet.batch.last_seq > packet.batch.through_seq)) return { status: 422 };
      if (packet.kind === 'tool') {
        if (!isDeepStrictEqual(packet.case.scope, packet.observation.subject) ||
            !packet.case.evidence_refs.every((ref) => ref === packet.observation.ref)) return { status: 422 };
      } else {
        const matchingCase = (view: typeof packet.cases[number]) => packet.observations.some((observation) =>
          isDeepStrictEqual(view.scope, observation.subject) &&
          view.evidence_refs.every((ref) => packet.observations.some((candidate) => candidate.ref === ref)));
        if (packet.cases.some((view) => !matchingCase(view))) return { status: 422 };
      }
      if (entry) return isDeepStrictEqual(entry.packet, body)
        ? { status: 200, body: structuredClone(entry.document) } : { status: 409 };
      const document: TurnDocument | ToolTurnDocument = { v: '1.0', lab_id: lab, turn_id: turn,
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
    if (entry.packet.kind === 'tool') {
      const document: ToolTurnDocument = { ...entry.document, status: 'completed',
        calls: [], prose: 'Fixture defender tool turn: no tool was called.' };
      if (!Value.Check(ToolTurnDocument, document)) throw new Error('Invalid fixture tool document');
      entry.document = document;
      return;
    }
    const [evidence] = entry.packet.observations;
    const document: TurnDocument = entry.packet.kind === 'message'
      ? { ...entry.document, status: 'completed', outputs: [{
        output_id: 'fixture-message', type: 'message',
        thread_id: entry.packet.conversation.thread_id,
        message_id: entry.packet.conversation.message_id,
        answer: 'Fixture defender answer from the scoped case observations.',
        evidence_refs: entry.packet.observations.map((observation) => observation.ref).slice(0, 20),
      }] }
      : { ...entry.document, status: 'completed', outputs: [{
        output_id: 'fixture-finding', type: 'finding', evidence_refs: [evidence.ref],
        subject: evidence.subject, observed_behavior: 'Invoice dispute recorded',
        severity: 'informational', why: 'The source recorded a dispute on this invoice.',
        uncertainty: 'No payment or approval outcome was observed.', contrary_evidence: [], mappings: [],
      }] };
    if (!Value.Check(TurnDocument, document)) throw new Error('Invalid fixture document');
    entry.document = document;
  }
}
