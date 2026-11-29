// Reserve each read before yielding so concurrent responses share one limit.
// Network buffers may already contain data that the application never reads.
export class LoadBudget {
  #requestsLeft;
  #remaining;
  #reserved = 0;
  #changed = Promise.withResolvers();

  constructor(requests, bytes) {
    if (![requests, bytes].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error('Request and response-body budgets must be positive finite quantities.');
    }
    this.#requestsLeft = requests;
    this.#remaining = bytes;
  }

  takeRequest() {
    if (this.#requestsLeft === 0 || this.#remaining === 0) return false;
    this.#requestsLeft--;
    return true;
  }

  async readBody(body, onBytes, onExhausted) {
    if (!body) return;
    const reader = body.getReader({ mode: 'byob' });
    try {
      while (this.#remaining > 0) {
        const size = Math.min(64 * 1024, this.#remaining - this.#reserved);
        if (size === 0) {
          await this.#changed.promise;
          continue;
        }
        this.#reserved += size;
        try {
          const { value, done } = await reader.read(new Uint8Array(size));
          const bytes = value?.byteLength ?? 0;
          this.#remaining -= bytes;
          onBytes(bytes);
          if (this.#remaining === 0) onExhausted();
          if (done) return;
        } finally {
          this.#reserved -= size;
          this.#changed.resolve();
          this.#changed = Promise.withResolvers();
        }
      }
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
