import type { ParticipantInput, ParticipantRole } from '../contracts/p04.js';
import { validTimeZone } from '../p03/time.js';
import { P04Error } from './errors.js';

// Role shape rules: support and finance_lead are people with no organization
// scope; billing_worker and support_worker are supervised non-human workers
// with no organization scope; customer_agent is an organization-scoped agent.
export function validateParticipantShape(input: ParticipantInput): void {
  if (!validTimeZone(input.time_zone)) throw new P04Error(422, 'invalid_time_zone');
  if (input.role === 'support') {
    if (input.kind !== 'person' || input.financial_access !== 'none' ||
      input.org_id !== null || input.supervisor_participant_id !== null) {
      throw new P04Error(422, 'invalid_participant');
    }
    return;
  }
  if (input.role === 'finance_lead') {
    if (input.kind !== 'person' || input.financial_access !== 'hold_and_release' ||
      input.org_id !== null || input.supervisor_participant_id !== null) {
      throw new P04Error(422, 'invalid_participant');
    }
    return;
  }
  if (input.role === 'billing_worker') {
    if (input.kind !== 'non_human_worker' || input.financial_access !== 'read_only' ||
      input.org_id !== null || input.supervisor_participant_id === null) {
      throw new P04Error(422, 'invalid_participant');
    }
    return;
  }
  if (input.role === 'support_worker') {
    if (input.kind !== 'non_human_worker' || input.financial_access !== 'none' ||
      input.org_id !== null || input.supervisor_participant_id === null) {
      throw new P04Error(422, 'invalid_participant');
    }
    return;
  }
  if (input.kind !== 'customer_agent' || input.financial_access !== 'none' ||
    input.org_id === null || input.supervisor_participant_id !== null) {
    throw new P04Error(422, 'invalid_participant');
  }
}

// Supervised non-human roles require a registered human supervisor in the
// named role; unsupervised roles return null.
export function expectedSupervisorRole(role: ParticipantRole): ParticipantRole | null {
  if (role === 'billing_worker') return 'finance_lead';
  if (role === 'support_worker') return 'support';
  return null;
}
