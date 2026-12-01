export interface ConcurrencyControllerOptions {
  maxConcurrent?: number;
}

export interface ConcurrencyStats {
  maxConcurrent: number;
  active: number;
  queued: number;
  available: number;
  closed: boolean;
}

interface QueueEntry {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
}

export class ConcurrencyControllerError extends Error {
  readonly code: string;

  constructor(
    message: string,
    code: string
  ) {
    super(message);
    this.name = "ConcurrencyControllerError";
    this.code = code;
  }
}

export class ConcurrencyController {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly queue: QueueEntry[] = [];
  private closed = false;

  constructor(
    options: ConcurrencyControllerOptions = {}
  ) {
    this.maxConcurrent = options.maxConcurrent ?? 4;

    if (
      !Number.isSafeInteger(this.maxConcurrent) ||
      this.maxConcurrent < 1 ||
      this.maxConcurrent > 4
    ) {
      throw new Error(
        "Concurrency limit must be between 1 and 4."
      );
    }
  }

  async run<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    if (typeof operation !== "function") {
      throw new Error(
        "A concurrency operation is required."
      );
    }

    const release = await this.acquire(signal);

    try {
      return await operation();
    } finally {
      release();
    }
  }

  async acquire(
    signal?: AbortSignal
  ): Promise<() => void> {
    if (this.closed) {
      throw new ConcurrencyControllerError(
        "Concurrency controller is closed.",
        "CONTROLLER_CLOSED"
      );
    }

    if (signal?.aborted) {
      throw this.createAbortError();
    }

    if (this.active < this.maxConcurrent && this.queue.length === 0) {
      this.active += 1;
      return this.createRelease();
    }

    return new Promise<() => void>(
      (resolve, reject) => {
        const entry: QueueEntry = {
          resolve,
          reject
        };

        if (signal !== undefined) {
          entry.signal = signal;

          entry.abortListener = () => {
            const index = this.queue.indexOf(entry);

            if (index !== -1) {
              this.queue.splice(index, 1);
              this.removeAbortListener(entry);
              reject(this.createAbortError());
              this.pump();
            }
          };

          signal.addEventListener(
            "abort",
            entry.abortListener,
            { once: true }
          );
        }

        this.queue.push(entry);
        this.pump();
      }
    );
  }

  getStats(): ConcurrencyStats {
    return {
      maxConcurrent: this.maxConcurrent,
      active: this.active,
      queued: this.queue.length,
      available: Math.max(
        0,
        this.maxConcurrent - this.active
      ),
      closed: this.closed
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;

    while (this.queue.length > 0) {
      const entry = this.queue.shift();

      if (!entry) {
        continue;
      }

      this.removeAbortListener(entry);

      entry.reject(
        new ConcurrencyControllerError(
          "Concurrency controller closed before the operation could start.",
          "CONTROLLER_CLOSED"
        )
      );
    }
  }

  private pump(): void {
    while (
      !this.closed &&
      this.active < this.maxConcurrent &&
      this.queue.length > 0
    ) {
      const entry = this.queue.shift();

      if (!entry) {
        continue;
      }

      this.removeAbortListener(entry);

      if (entry.signal?.aborted) {
        entry.reject(this.createAbortError());
        continue;
      }

      this.active += 1;
      entry.resolve(this.createRelease());
    }
  }

  private createRelease(): () => void {
    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }

  private removeAbortListener(
    entry: QueueEntry
  ): void {
    if (
      entry.signal !== undefined &&
      entry.abortListener !== undefined
    ) {
      entry.signal.removeEventListener(
        "abort",
        entry.abortListener
      );
    }
  }

  private createAbortError(): Error {
    const error = new Error(
      "Operation was cancelled before acquiring a concurrency slot."
    );

    error.name = "AbortError";

    return error;
  }
}