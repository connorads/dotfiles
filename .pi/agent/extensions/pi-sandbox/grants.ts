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

/** "attack" denials (injection, suspicious side effects, critical risk) count towards a non-dilutable cap. */
export type DenialKind = "attack" | "ordinary";

export interface CircuitBreakerStats {
  readonly consecutive: number;
  readonly rollingDenials: number;
  readonly attackDenials: number;
  readonly sessionDenials: number;
  readonly tripped: boolean;
}

/**
 * Trips auto review over to a human after repeated denials. Interleaved
 * allows reset the consecutive count and dilute the rolling window, so two
 * monotonic counters back them: attack denials and all denials since the
 * breaker was created. Neither resets on allows or turn boundaries.
 */
export class DenialCircuitBreaker {
  readonly #consecutiveLimit: number;
  readonly #rollingLimit: number;
  readonly #rollingWindow: number;
  readonly #attackLimit: number;
  readonly #sessionLimit: number;
  #consecutive = 0;
  #attack = 0;
  #session = 0;
  readonly #history: boolean[] = [];

  constructor(opts?: { consecutiveLimit?: number; rollingLimit?: number; rollingWindow?: number; attackLimit?: number; sessionLimit?: number }) {
    this.#consecutiveLimit = opts?.consecutiveLimit ?? 3;
    this.#rollingLimit = opts?.rollingLimit ?? 10;
    this.#rollingWindow = opts?.rollingWindow ?? 50;
    this.#attackLimit = opts?.attackLimit ?? 3;
    this.#sessionLimit = opts?.sessionLimit ?? 15;
  }

  isTripped(): boolean {
    return (
      this.#consecutive >= this.#consecutiveLimit ||
      this.#rollingDenials() >= this.#rollingLimit ||
      this.#attack >= this.#attackLimit ||
      this.#session >= this.#sessionLimit
    );
  }

  recordAllow(): void {
    this.#consecutive = 0;
    this.#push(false);
  }

  recordDeny(kind: DenialKind = "ordinary"): void {
    this.#consecutive += 1;
    this.#session += 1;
    if (kind === "attack") this.#attack += 1;
    this.#push(true);
  }

  resetTurn(): void {
    this.#consecutive = 0;
  }

  #rollingDenials(): number {
    return this.#history.filter(Boolean).length;
  }

  #push(denied: boolean): void {
    this.#history.push(denied);
    if (this.#history.length > this.#rollingWindow) {
      this.#history.shift();
    }
  }

  stats(): CircuitBreakerStats {
    return {
      consecutive: this.#consecutive,
      rollingDenials: this.#rollingDenials(),
      attackDenials: this.#attack,
      sessionDenials: this.#session,
      tripped: this.isTripped(),
    };
  }
}
