export class P03Error extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export type AdapterFailureKind = 'denied' | 'rejected' | 'unknown' | 'invalid';

// Carries only a category and optional HTTP status; never native bodies, URLs, tokens or secrets.
export class AdapterFailure extends Error {
  constructor(readonly kind: AdapterFailureKind, readonly status?: number) {
    super(kind === 'unknown' ? 'native_unknown' : `native_${kind}`);
  }
}
