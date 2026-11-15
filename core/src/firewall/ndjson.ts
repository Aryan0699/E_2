/**
 * Incremental newline-delimited decoder with a hard per-line byte limit, so a
 * misbehaving peer cannot make the core buffer unbounded data.
 */
export class NdjsonDecoder {
  readonly #maxBytes: number;
  #chunks: Buffer[] = [];
  #size = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  /** Returns complete lines; throws RangeError if a line exceeds the limit. */
  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let start = 0;
    let newline = chunk.indexOf(0x0a, start);
    while (newline !== -1) {
      const part = chunk.subarray(start, newline);
      this.#append(part);
      lines.push(Buffer.concat(this.#chunks, this.#size).toString('utf8'));
      this.#chunks = [];
      this.#size = 0;
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.length) this.#append(chunk.subarray(start));
    return lines;
  }

  #append(part: Buffer): void {
    this.#size += part.length;
    if (this.#size > this.#maxBytes) {
      this.#chunks = [];
      this.#size = 0;
      throw new RangeError('NDJSON line exceeds the configured limit');
    }
    if (part.length) this.#chunks.push(part);
  }
}
