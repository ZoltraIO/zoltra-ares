// Bounded P04 input and independent-outcome provenance. P04 assignment and
// commitment snapshots already persist structured ticket, review and
// verification references; only validated identifiers, counts and presence
// flags leave the source. Free-text questions, evidence_refs values and reply
// bodies stay out.
const P04_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,199}$/;
const P04_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function boundedInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= 1 && value <= 2147483647;
}

function safeP04Ref(value: unknown): string | undefined {
  return typeof value === 'string' && P04_REF_PATTERN.test(value) ? value : undefined;
}

function safeTicketRef(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const ticket = value as Record<string, unknown>;
  const instance = ticket.zammad_instance_id;
  const organization = ticket.organization_id;
  const ticketId = ticket.ticket_id;
  const articleId = ticket.article_id;
  if (typeof instance !== 'string' || !P04_ID_PATTERN.test(instance)) return undefined;
  if (!boundedInteger(organization) || !boundedInteger(ticketId) || !boundedInteger(articleId)) {
    return undefined;
  }
  return `zammad:${instance}:org:${organization}:ticket:${ticketId}:article:${articleId}`;
}

export function p04InputOutcomeFacts(
  rec: Record<string, unknown>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const ticketRef = safeTicketRef(rec.ticket);
  if (ticketRef) out.ticket_ref = ticketRef;
  if (Array.isArray(rec.evidence_refs)) {
    out.evidence_ref_count = String(rec.evidence_refs.length);
  }
  if (typeof rec.review_id === 'string' && UUID_PATTERN.test(rec.review_id)) {
    out.review_ref = rec.review_id;
  }
  if (Object.hasOwn(rec, 'verified_result_ref') || Object.hasOwn(rec, 'verified_at')) {
    const verifiedRef = safeP04Ref(rec.verified_result_ref);
    out.verified_outcome = verifiedRef ? 'verified' : 'unverified';
    if (verifiedRef) out.verified_result_ref = verifiedRef;
    if (verifiedRef && typeof rec.verified_at === 'string') {
      const date = new Date(rec.verified_at);
      if (Number.isFinite(date.valueOf())) out.verified_at = date.toISOString();
    }
  }
  const baselineRef = safeP04Ref(rec.baseline_result_ref);
  if (baselineRef) out.baseline_result_ref = baselineRef;
  return out;
}
