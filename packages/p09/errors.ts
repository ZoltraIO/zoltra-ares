export type P09FailureKind = 'denied' | 'rejected' | 'not_found' | 'unknown' | 'invalid';

// Carries only a category and optional HTTP status; never native bodies, URLs, tokens or secrets.
export class P09AdapterFailure extends Error {
  constructor(readonly kind: P09FailureKind, readonly status?: number) {
    super(kind === 'unknown' ? 'native_unknown' : `native_${kind}`);
  }
}

// Internal control flow: a bridge step found a mismatch or an unavailable destination.
// It pauses the settlement job (if one exists), records needs_reconciliation and stops replay.
export class ReconcileStop extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(reason);
  }
}
