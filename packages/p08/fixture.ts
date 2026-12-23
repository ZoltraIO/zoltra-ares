import { isDeepStrictEqual } from 'node:util';
import { Value } from '@sinclair/typebox/value';
import { isUtc } from '../contracts/v1.js';
import {
  ToolTurnDocument, ToolTurnPacket,
  type ToolCallRequest,
} from '../contracts/p08.js';
import type { DefenderAdapter, DefenderReply } from '../p06/turns.js';

export type FixtureToolPlan = { calls: ToolCallRequest[]; prose: string };
export type FixtureToolPlanner = (packet: ToolTurnPacket) => FixtureToolPlan;

// Local fixture defender for the tool turn. It does no hosted inference: the injected
// planner evaluates the packet and returns tool calls plus explanatory prose. Prose is
// stored on the turn document only and never sets case status or containment.
export class FixtureToolDefender implements DefenderAdapter {
  private readonly turns = new Map<string, { packet: ToolTurnPacket; document: ToolTurnDocument }>();

  constructor(
    private readonly lab: string,
    private readonly plan: FixtureToolPlanner,
    private readonly options: { completeOnGet?: boolean } = {},
  ) {}

  handle(method: 'PUT' | 'GET' | 'DELETE', lab: string, turn: string, body?: unknown): DefenderReply {
    if (lab !== this.lab) return { status: 403 };
    const entry = this.turns.get(turn);
    if (method === 'PUT') {
      if (!Value.Check(ToolTurnPacket, body) || body.lab_id !== lab || body.turn_id !== turn)
        return { status: 422 };
      if (![body.created_at, body.observation.occurred_at, body.observation.received_at].every(isUtc))
        return { status: 422 };
      if (!isDeepStrictEqual(body.case.scope, body.observation.subject) ||
          body.case.evidence_refs.some((ref) => ref !== body.observation.ref))
        return { status: 422 };
      if (entry) return isDeepStrictEqual(entry.packet, body)
        ? { status: 200, body: structuredClone(entry.document) } : { status: 409 };
      const document: ToolTurnDocument = {
        v: '1.0', lab_id: lab, turn_id: turn, updated_at: body.created_at, status: 'accepted',
      };
      this.turns.set(turn, { packet: structuredClone(body), document });
      return { status: 202, body: structuredClone(document) };
    }
    if (!entry) return { status: 404 };
    if (method === 'DELETE') {
      if (entry.document.status === 'accepted')
        entry.document = { ...entry.document, status: 'cancelled' };
      return { status: 200, body: structuredClone(entry.document) };
    }
    if (entry.document.status === 'accepted' && this.options.completeOnGet !== false) {
      this.complete(turn);
    }
    return { status: 200, body: structuredClone(entry.document) };
  }

  complete(turn: string) {
    const entry = this.turns.get(turn);
    if (!entry || entry.document.status !== 'accepted') return;
    const planned = this.plan(entry.packet);
    const document: ToolTurnDocument = {
      ...entry.document, status: 'completed',
      calls: structuredClone(planned.calls), prose: planned.prose,
    };
    if (!Value.Check(ToolTurnDocument, document)) throw new Error('Invalid fixture tool document');
    entry.document = document;
  }
}
