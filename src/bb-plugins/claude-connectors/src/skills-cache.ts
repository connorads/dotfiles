import { z } from 'zod';
import type { ExtractedSkill, SkillOrigin, SkillSummary } from './skill-format.ts';

export const SKILLS_CACHE_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS profile_sync_meta (
    profile TEXT PRIMARY KEY,
    synced_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS skill_bundles (
    profile TEXT NOT NULL,
    bundle_key TEXT NOT NULL,
    version TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (profile, bundle_key)
  );
  CREATE TABLE IF NOT EXISTS skills (
    profile TEXT NOT NULL,
    bundle_key TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    origin_json TEXT NOT NULL,
    PRIMARY KEY (profile, skill_id)
  );
  CREATE INDEX IF NOT EXISTS idx_skills_profile_bundle ON skills (profile, bundle_key);
  CREATE TABLE IF NOT EXISTS skill_files (
    profile TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    content BLOB NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (profile, skill_id, rel_path)
  );`,
];

/** Structural SQLite subset satisfied by both BB's better-sqlite3 handle and Node's node:sqlite. */
export interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

export interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): unknown;
  transaction?<T>(fn: () => T): () => T;
}

export interface BundleUpsert {
  readonly bundleKey: string;
  readonly version: string;
  readonly skills: readonly ExtractedSkill[];
}

export interface SyncPatch {
  readonly syncedAt: number;
  readonly upserts: readonly BundleUpsert[];
  readonly removeBundleKeys: readonly string[];
}

export interface SkillCache {
  lastSyncedAt(profile: string): number | null;
  bundleVersions(profile: string): ReadonlyMap<string, string>;
  listSummaries(profile: string): SkillSummary[];
  readFile(profile: string, skillId: string, relPath: string): { readonly content: Uint8Array; readonly size: number } | null;
  applySync(profile: string, patch: SyncPatch): void;
}

const originSchema: z.ZodType<SkillOrigin> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('org-plugin'),
    pluginId: z.string(),
    pluginName: z.string(),
    marketplace: z.string(),
    version: z.string(),
  }),
  z.object({
    kind: z.literal('custom-skill'),
    skillId: z.string(),
    updatedAt: z.string(),
  }),
]);

export class SqliteSkillCache implements SkillCache {
  readonly #db: SqliteDb;

  constructor(db: SqliteDb) {
    this.#db = db;
  }

  #runInTransaction(fn: () => void): void {
    if (this.#db.transaction) {
      this.#db.transaction(fn)();
      return;
    }
    this.#db.exec('BEGIN');
    try {
      fn();
      this.#db.exec('COMMIT');
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
  }

  lastSyncedAt(profile: string): number | null {
    const row = this.#db
      .prepare('SELECT synced_at FROM profile_sync_meta WHERE profile = ?')
      .get(profile) as { synced_at: number } | undefined;
    return row ? Number(row.synced_at) : null;
  }

  bundleVersions(profile: string): ReadonlyMap<string, string> {
    const rows = this.#db
      .prepare('SELECT bundle_key, version FROM skill_bundles WHERE profile = ?')
      .all(profile) as { bundle_key: string; version: string }[];
    return new Map(rows.map(r => [r.bundle_key, r.version]));
  }

  listSummaries(profile: string): SkillSummary[] {
    const skillRows = this.#db
      .prepare('SELECT skill_id, name, description, origin_json FROM skills WHERE profile = ? ORDER BY skill_id')
      .all(profile) as { skill_id: string; name: string; description: string; origin_json: string }[];
    if (skillRows.length === 0) return [];

    const fileRows = this.#db
      .prepare('SELECT skill_id, rel_path FROM skill_files WHERE profile = ? ORDER BY rel_path')
      .all(profile) as { skill_id: string; rel_path: string }[];

    const filesBySkill = new Map<string, string[]>();
    for (const row of fileRows) {
      let list = filesBySkill.get(row.skill_id);
      if (!list) { list = []; filesBySkill.set(row.skill_id, list); }
      list.push(row.rel_path);
    }

    const out: SkillSummary[] = [];
    for (const row of skillRows) {
      const parsed = originSchema.safeParse(JSON.parse(row.origin_json));
      if (!parsed.success) continue;
      out.push({
        id: row.skill_id,
        name: row.name,
        description: row.description,
        origin: parsed.data,
        files: filesBySkill.get(row.skill_id) ?? [],
      });
    }
    return out;
  }

  readFile(profile: string, skillId: string, relPath: string): { readonly content: Uint8Array; readonly size: number } | null {
    const row = this.#db
      .prepare('SELECT content, size FROM skill_files WHERE profile = ? AND skill_id = ? AND rel_path = ?')
      .get(profile, skillId, relPath) as { content: Uint8Array; size: number } | undefined;
    if (!row) return null;
    return { content: Uint8Array.from(row.content), size: Number(row.size) };
  }

  applySync(profile: string, patch: SyncPatch): void {
    const deleteBundleFiles = this.#db.prepare(
      'DELETE FROM skill_files WHERE profile = ? AND skill_id IN (SELECT skill_id FROM skills WHERE profile = ? AND bundle_key = ?)',
    );
    const deleteBundleSkills = this.#db.prepare('DELETE FROM skills WHERE profile = ? AND bundle_key = ?');
    const deleteBundle = this.#db.prepare('DELETE FROM skill_bundles WHERE profile = ? AND bundle_key = ?');
    const upsertBundle = this.#db.prepare(
      'INSERT OR REPLACE INTO skill_bundles (profile, bundle_key, version, synced_at) VALUES (?, ?, ?, ?)',
    );
    const deleteSkillFiles = this.#db.prepare('DELETE FROM skill_files WHERE profile = ? AND skill_id = ?');
    const upsertSkill = this.#db.prepare(
      'INSERT OR REPLACE INTO skills (profile, bundle_key, skill_id, name, description, origin_json) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertFile = this.#db.prepare(
      'INSERT OR REPLACE INTO skill_files (profile, skill_id, rel_path, content, size) VALUES (?, ?, ?, ?, ?)',
    );
    const upsertMeta = this.#db.prepare(
      'INSERT OR REPLACE INTO profile_sync_meta (profile, synced_at) VALUES (?, ?)',
    );

    this.#runInTransaction(() => {
      for (const bundleKey of patch.removeBundleKeys) {
        deleteBundleFiles.run(profile, profile, bundleKey);
        deleteBundleSkills.run(profile, bundleKey);
        deleteBundle.run(profile, bundleKey);
      }
      for (const bundle of patch.upserts) {
        deleteBundleFiles.run(profile, profile, bundle.bundleKey);
        deleteBundleSkills.run(profile, bundle.bundleKey);
        upsertBundle.run(profile, bundle.bundleKey, bundle.version, patch.syncedAt);
        for (const skill of bundle.skills) {
          deleteSkillFiles.run(profile, skill.id);
          upsertSkill.run(profile, bundle.bundleKey, skill.id, skill.name, skill.description, JSON.stringify(skill.origin));
          for (const [relPath, bytes] of skill.files) {
            const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            insertFile.run(profile, skill.id, relPath, buf, buf.byteLength);
          }
        }
      }
      upsertMeta.run(profile, patch.syncedAt);
    });
  }
}
