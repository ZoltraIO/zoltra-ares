// The store accepts at most 20 fact keys per observation. Mappers insert keys
// in priority order; when a receipt would exceed the bound, only the trailing
// lowest-priority keys are omitted deterministically.
export const MAX_FACT_KEYS = 20;

export function boundedFacts(facts: Record<string, string>): Record<string, string> {
  const keys = Object.keys(facts);
  if (keys.length <= MAX_FACT_KEYS) return facts;
  const output = { ...facts };
  for (const key of keys.slice(MAX_FACT_KEYS)) delete output[key];
  return output;
}
