/**
 * Abortable FIFO mutex. One task runs at a time; queued tasks start in
 * arrival order. A waiter whose signal aborts leaves the queue and never runs.
 */

interface Waiter {
  readonly grant: () => void;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error && /abort/i.test(reason.message) ? reason : new Error("Operation aborted");
}

export class ExclusiveRunner {
  #locked = false;
  readonly #queue: Waiter[] = [];

  /** Number of tasks waiting for the lock (excluding the running one). */
  get pending(): number {
    return this.#queue.length;
  }

  async run<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    await this.#acquire(signal);
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }

  #acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (!this.#locked) {
      this.#locked = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index >= 0) this.#queue.splice(index, 1);
        reject(signal ? abortError(signal) : new Error("Operation aborted"));
      };
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(waiter);
    });
  }

  #release(): void {
    const next = this.#queue.shift();
    if (next) next.grant();
    else this.#locked = false;
  }
}
