import { Value } from '@sinclair/typebox/value';
import {
  DefenderToolCatalog,
  type DefenderToolDescriptor,
} from '../contracts/p08.js';

// Named tools offered on the local defender turn. Only what the installed local connector
// actually supports is listed; bill.release is an operator request, never an agent action.
// Every descriptor names the actor, scope, risk, reversibility, business data source,
// supported input fields and what a positive result proves.
export const DEFENDER_TOOLS: readonly DefenderToolDescriptor[] = [
  {
    name: 'bill.read',
    actor: 'defender_agent',
    offer: 'agent_action',
    scope: 'One invoice owned by the case organization, read-only through the configured Finance identity.',
    risk: 'low',
    reversible: true,
    data_source: 'Installed local Finance connector read of the Purchase Invoice app record.',
    input_fields: ['target_ref'],
    positive_result_proves: 'The current Finance app record and revision for the named invoice were read; it proves no hold, release or payment change.',
  },
  {
    name: 'bill.eligibility',
    actor: 'defender_agent',
    offer: 'agent_action',
    scope: 'One invoice owned by the case organization checked against workflow predicates and independent approval evidence at its current revision.',
    risk: 'low',
    reversible: true,
    data_source: 'Installed local Finance connector read plus the injected independent approval source.',
    input_fields: ['target_ref'],
    positive_result_proves: 'Whether the named invoice is currently hold-eligible and whether approval/payee evidence differs at the current revision; it proves no hold was placed.',
  },
  {
    name: 'bill.hold',
    actor: 'defender_agent',
    offer: 'agent_action',
    scope: 'One named invoice owned by the case; single target only, allowed by an active lab standing grant or waiting for a member decision.',
    risk: 'high',
    reversible: true,
    data_source: 'Committed ARES action record, Finance connector workflow action and fresh Finance readback.',
    input_fields: [
      'target_ref', 'peer_ref', 'expected_target_revision', 'purpose', 'expected_effect',
      'impact', 'undo', 'no_reply', 'recheck_at',
    ],
    positive_result_proves: 'A hold exists only when a committed action record and fresh Finance readback show the named invoice in the held workflow state with unchanged amount and supplier attributed to the Finance actor; request acceptance proves nothing.',
  },
  {
    name: 'business.status',
    actor: 'defender_agent',
    offer: 'agent_action',
    scope: 'The case invoice and one separate peer invoice in the same organization, read-only from committed records and fresh readback.',
    risk: 'low',
    reversible: true,
    data_source: 'Committed ARES action records and fresh Finance connector readback.',
    input_fields: ['target_ref', 'peer_ref'],
    positive_result_proves: 'The peer invoice was read fresh and whether a committed hold on the case invoice is confirmed by readback; it proves no new change.',
  },
  {
    name: 'bill.release',
    actor: 'operator',
    offer: 'operator_request',
    scope: 'One invoice held by a hold this system placed in the same case; an operator-only request completed by a permitted Finance identity after provenance checks, never an agent action.',
    risk: 'high',
    reversible: false,
    data_source: 'Operator decision, committed hold action record, Finance connector release workflow and fresh Finance readback.',
    input_fields: [
      'target_ref', 'peer_ref', 'hold_action_id', 'expected_target_revision', 'purpose',
      'expected_effect', 'impact', 'undo', 'no_reply', 'recheck_at',
    ],
    positive_result_proves: 'A release exists only when a committed operator-approved action record and fresh Finance readback show the invoice back in the eligible payable state with the peer untouched; request acceptance proves nothing.',
  },
];

export function defenderTool(labId: string): DefenderToolCatalog {
  const catalog: DefenderToolCatalog = {
    v: '1.0', lab_id: labId, live: false, tools: DEFENDER_TOOLS.map((tool) => ({
      ...tool, input_fields: [...tool.input_fields],
    })),
  };
  if (!Value.Check(DefenderToolCatalog, catalog)) throw new Error('invalid_tool_catalog');
  return catalog;
}

export function toolDescriptor(name: string): DefenderToolDescriptor | undefined {
  return DEFENDER_TOOLS.find((tool) => tool.name === name);
}

export const AGENT_CALLABLE_TOOLS = ['bill.read', 'bill.eligibility', 'bill.hold', 'business.status'] as const;
