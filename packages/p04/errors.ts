export class P04Error extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}
