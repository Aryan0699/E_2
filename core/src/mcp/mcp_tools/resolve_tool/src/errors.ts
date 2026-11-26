export class ResolveError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "ResolveError";
    this.code = code;
  }
}
