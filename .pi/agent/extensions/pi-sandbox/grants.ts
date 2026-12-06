import { createHash, randomUUID } from "node:crypto";

export interface GrantKeyInput {
  readonly kind: string;
  readonly cwd: string;
  readonly command?: string;
  readonly targetPath?: string;
  readonly host?: string;
  readonly port?: number;
}

export function hashGrantKey(input: GrantKeyInput): string {
  const canonical = JSON.stringify({
    command: input.command ?? "",
    cwd: input.cwd,
    host: input.host ?? "",
    kind: input.kind,
    port: input.port ?? 0,
    targetPath: input.targetPath ?? "",
  });
  return createHash("sha256").update(canonical).digest("hex");
}

interface StoredGrant {
  readonly id: string;
  readonly hash: string;
  readonly expiresAt: number;
}

export class OneShotGrantStore {
  readonly #grants = new Map<string, StoredGrant>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(opts?: { ttlMs?: number; now?: () => number }) {
    this.#ttlMs = opts?.ttlMs ?? 60_000;
    this.#now = opts?.now ?? Date.now;
  }

  #prune(): void {
    const now = this.#now();
    for (const [id, grant] of this.#grants) {
      if (grant.expiresAt <= now) this.#grants.delete(id);
    }
  }

  issue(input: GrantKeyInput): string {
    this.#prune();
    const id = randomUUID();
    this.#grants.set(id, {
      id,
      hash: hashGrantKey(input),
      expiresAt: this.#now() + this.#ttlMs,
    });
    return id;
  }

  consume(input: GrantKeyInput, token: string): boolean {
    this.#prune();
    const grant = this.#grants.get(token);
    if (!grant) return false;
    if (grant.hash !== hashGrantKey(input)) return false;
    this.#grants.delete(token);
    return true;
  }

  get size(): number {
    this.#prune();
    return this.#grants.size;
  }
}

export class DenialCircuitBreaker {
  readonly #consecutiveLimit: number;
  readonly #rollingLimit: number;
  readonly #rollingWindow: number;
  #consecutive = 0;
  readonly #history: boolean[] = [];

  constructor(opts?: { consecutiveLimit?: number; rollingLimit?: number; rollingWindow?: number }) {
    this.#consecutiveLimit = opts?.consecutiveLimit ?? 3;
    this.#rollingLimit = opts?.rollingLimit ?? 10;
    this.#rollingWindow = opts?.rollingWindow ?? 50;
  }

  isTripped(): boolean {
    if (this.#consecutive >= this.#consecutiveLimit) return true;
    const denials = this.#history.filter(Boolean).length;
    return denials >= this.#rollingLimit;
  }

  recordAllow(): void {
    this.#consecutive = 0;
    this.#push(false);
  }

  recordDeny(): void {
    this.#consecutive += 1;
    this.#push(true);
  }

  resetTurn(): void {
    this.#consecutive = 0;
  }

  #push(denied: boolean): void {
    this.#history.push(denied);
    if (this.#history.length > this.#rollingWindow) {
      this.#history.shift();
    }
  }

  stats(): { consecutive: number; rollingDenials: number; tripped: boolean } {
    return {
      consecutive: this.#consecutive,
      rollingDenials: this.#history.filter(Boolean).length,
      tripped: this.isTripped(),
    };
  }
}
