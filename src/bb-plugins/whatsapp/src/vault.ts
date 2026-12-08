import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  GrantIdSchema,
  GrantMetadataSchema,
  GrantTokenSchema,
  type GrantId,
  type GrantMetadata,
  type GrantToken,
} from "./types.ts";

const VaultRecordSchema = z.object({
  tokens: z.record(z.string(), GrantTokenSchema),
});

interface VaultData {
  tokens: Record<string, GrantToken>;
}

/** Rejects hand edits in BB's settings form that would corrupt the secret vault. */
export const vaultSettingSchema = z.string().refine(
  (value) => value === "" || parseVault(value) !== null,
  { message: "Managed by the WhatsApp plugin. Do not edit." },
);

export function parseVault(raw: string | undefined): VaultData | null {
  if (!raw) return { tokens: {} };
  try {
    const parsed = VaultRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { tokens: { ...parsed.data.tokens } } : null;
  } catch {
    return null;
  }
}

export interface TokenVaultPort {
  get(grantId: GrantId): Promise<GrantToken | null>;
  set(grantId: GrantId, token: GrantToken): Promise<void>;
  delete(grantId: GrantId): Promise<boolean>;
  pruneKeeping(liveGrantIds: ReadonlySet<string>): Promise<void>;
}

/**
 * Stores per-grant capability tokens (`wa_cap_...`) ONLY inside BB's `secret: true`
 * plugin setting (`vault`), never in KV or thread pluginMetadata. Every write is
 * serialized through one queue so concurrent grants/revokes cannot clobber each other.
 */
export class SecretSettingTokenVault implements TokenVaultPort {
  readonly #read: () => Promise<string | undefined>;
  readonly #write: (raw: string) => Promise<void>;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(io: {
    readonly read: () => Promise<string | undefined>;
    readonly write: (raw: string) => Promise<void>;
  }) {
    this.#read = io.read;
    this.#write = io.write;
  }

  async get(grantId: GrantId): Promise<GrantToken | null> {
    await this.#queue.catch(() => undefined);
    const vault = parseVault(await this.#read()) ?? { tokens: {} };
    return vault.tokens[grantId] ?? null;
  }

  set(grantId: GrantId, token: GrantToken): Promise<void> {
    return this.#update((vault) => {
      vault.tokens[grantId] = token;
    });
  }

  delete(grantId: GrantId): Promise<boolean> {
    return this.#update((vault) => {
      if (!(grantId in vault.tokens)) return false;
      delete vault.tokens[grantId];
      return true;
    });
  }

  pruneKeeping(liveGrantIds: ReadonlySet<string>): Promise<void> {
    return this.#update((vault) => {
      let changed = false;
      for (const id of Object.keys(vault.tokens)) {
        if (!liveGrantIds.has(id)) {
          delete vault.tokens[id];
          changed = true;
        }
      }
      return changed;
    }).then(() => undefined);
  }

  #update<T>(mutate: (vault: VaultData) => T): Promise<T> {
    const run = this.#queue.catch(() => undefined).then(async () => {
      const vault = parseVault(await this.#read()) ?? { tokens: {} };
      const result = mutate(vault);
      await this.#write(JSON.stringify(vault));
      return result;
    });
    this.#queue = run;
    return run;
  }
}

const THREAD_PREFIX = "thread:";
const LEGACY_PENDING_PREFIX = "pending:";
const PENDING_BUCKET_PREFIX = "pending-bucket:";

export const DEFAULT_PENDING_BUCKET = "__default__";

export function pendingBucketFor(projectId: string | null | undefined): string {
  const trimmed = projectId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_PENDING_BUCKET;
}

export function projectIdFromBucket(bucket: string): string | null {
  return bucket === DEFAULT_PENDING_BUCKET ? null : bucket;
}

export interface GrantMetadataStorePort {
  loadAll(): Promise<{
    readonly threads: ReadonlyMap<string, GrantMetadata>;
    readonly pendingByBucket: ReadonlyMap<string, GrantMetadata>;
  }>;
  setThread(threadId: string, grant: GrantMetadata): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  setPending(bucket: string, grant: GrantMetadata): Promise<void>;
  deletePending(bucket: string): Promise<void>;
}

/**
 * Stores non-secret grant metadata (grantId, opaque chat handles/names, tier,
 * allowMedia, windowDays, expiresAt) in `bb.storage.kv`. Never stores capability tokens.
 */
export class KvGrantMetadataStore implements GrantMetadataStorePort {
  readonly #kv: BbPluginApi["storage"]["kv"];

  constructor(kv: BbPluginApi["storage"]["kv"]) {
    this.#kv = kv;
  }

  async loadAll(): Promise<{
    readonly threads: ReadonlyMap<string, GrantMetadata>;
    readonly pendingByBucket: ReadonlyMap<string, GrantMetadata>;
  }> {
    const threads = new Map<string, GrantMetadata>();
    const pendingByBucket = new Map<string, GrantMetadata>();

    const threadKeys = await this.#kv.list(THREAD_PREFIX);
    for (const key of threadKeys) {
      const threadId = key.slice(THREAD_PREFIX.length);
      if (threadId === "") continue;
      const raw = await this.#kv.get<unknown>(key);
      const parsed = GrantMetadataSchema.safeParse(raw);
      if (parsed.success) {
        threads.set(threadId, parsed.data);
      } else {
        await this.#kv.delete(key);
      }
    }

    const bucketKeys = await this.#kv.list(PENDING_BUCKET_PREFIX);
    for (const key of bucketKeys) {
      const bucket = key.slice(PENDING_BUCKET_PREFIX.length);
      if (bucket === "") continue;
      const raw = await this.#kv.get<unknown>(key);
      const parsed = GrantMetadataSchema.safeParse(raw);
      if (parsed.success) {
        pendingByBucket.set(bucket, parsed.data);
      } else {
        await this.#kv.delete(key);
      }
    }

    // Migrate any v0.1.0 pending:<grantId> keys into the default bucket.
    const legacyKeys = await this.#kv.list(LEGACY_PENDING_PREFIX);
    for (const key of legacyKeys) {
      const rawId = key.slice(LEGACY_PENDING_PREFIX.length);
      const idParsed = GrantIdSchema.safeParse(rawId);
      const raw = await this.#kv.get<unknown>(key);
      const metaParsed = GrantMetadataSchema.safeParse(raw);
      await this.#kv.delete(key);
      if (idParsed.success && metaParsed.success && metaParsed.data.grantId === idParsed.data) {
        if (!pendingByBucket.has(DEFAULT_PENDING_BUCKET)) {
          pendingByBucket.set(DEFAULT_PENDING_BUCKET, metaParsed.data);
          await this.setPending(DEFAULT_PENDING_BUCKET, metaParsed.data);
        }
      }
    }

    return { threads, pendingByBucket };
  }

  setThread(threadId: string, grant: GrantMetadata): Promise<void> {
    return this.#kv.set(`${THREAD_PREFIX}${threadId}`, toStoredMetadata(grant));
  }

  deleteThread(threadId: string): Promise<void> {
    return this.#kv.delete(`${THREAD_PREFIX}${threadId}`);
  }

  setPending(bucket: string, grant: GrantMetadata): Promise<void> {
    return this.#kv.set(`${PENDING_BUCKET_PREFIX}${bucket}`, toStoredMetadata(grant));
  }

  deletePending(bucket: string): Promise<void> {
    return this.#kv.delete(`${PENDING_BUCKET_PREFIX}${bucket}`);
  }
}

/** Explicit projection so only non-secret fields are ever serialized to KV. */
function toStoredMetadata(grant: GrantMetadata): GrantMetadata {
  return {
    grantId: grant.grantId,
    tier: grant.tier,
    allowMedia: grant.allowMedia,
    windowDays: grant.windowDays,
    expiresAt: grant.expiresAt,
    ...(grant.label !== undefined ? { label: grant.label } : {}),
    ...(grant.createdAt !== undefined ? { createdAt: grant.createdAt } : {}),
    chats: grant.chats.map((chat) => ({
      handle: chat.handle,
      name: chat.name,
      kind: chat.kind,
      canDirectPrefill: chat.canDirectPrefill,
    })),
  };
}
