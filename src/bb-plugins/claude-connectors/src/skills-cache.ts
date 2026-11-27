import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { isProfileName } from './choice.ts';
import { isWithinDir, safeDirSegment, type ExtractedSkill, type SkillOrigin, type SkillSummary } from './skill-format.ts';

/**
 * Append-only SQLite migrations (bb.storage.migrate indexes by position).
 * Migration 0 created the original blob tables; migration 1 switches storage to
 * disk-materialised skill directories and clears old SQLite blobs so the next
 * sync populates the filesystem cache cleanly.
 */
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
  `ALTER TABLE skill_bundles ADD COLUMN bundle_dir TEXT NOT NULL DEFAULT '';
  ALTER TABLE skills ADD COLUMN skill_dir TEXT NOT NULL DEFAULT '';
  DELETE FROM skill_files;
  DELETE FROM skills;
  DELETE FROM skill_bundles;
  DELETE FROM profile_sync_meta;`,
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
  readonly kind: 'org-plugin' | 'custom-skill';
  /** Human-readable folder name (sanitised to a safe path segment). */
  readonly dirName: string;
  readonly version: string;
  readonly bundleFiles: ReadonlyMap<string, Uint8Array>;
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
  readFile(absolutePath: string, jailRoot: string): { readonly content: Uint8Array; readonly size: number } | null;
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

/** Writes a bundle's files to a sibling staging dir and swaps it into place atomically. */
function materialiseBundleDir(profileRoot: string, targetDir: string, files: ReadonlyMap<string, Uint8Array>): void {
  if (!isWithinDir(profileRoot, targetDir)) {
    throw new Error(`Refused to materialise bundle outside cache root: "${targetDir}".`);
  }
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const suffix = randomBytes(6).toString('hex');
  const staging = `${targetDir}.staging-${suffix}`;
  const backup = `${targetDir}.old-${suffix}`;

  try {
    mkdirSync(staging, { recursive: true });
    for (const [relPath, bytes] of files) {
      const dest = resolve(staging, relPath);
      if (!isWithinDir(staging, dest)) {
        throw new Error(`Refused to write archive entry outside staging dir: "${relPath}".`);
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }

    const hadExisting = existsSync(targetDir);
    if (hadExisting) renameSync(targetDir, backup);
    try {
      renameSync(staging, targetDir);
    } catch (error) {
      if (hadExisting && existsSync(backup) && !existsSync(targetDir)) {
        try { renameSync(backup, targetDir); } catch { /* ignore restore failure */ }
      }
      throw error;
    }
    if (hadExisting && existsSync(backup)) {
      rmSync(backup, { recursive: true, force: true });
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}

export class SqliteSkillCache implements SkillCache {
  readonly #db: SqliteDb;
  readonly #cacheRoot: string;

  constructor(db: SqliteDb, cacheRoot: string) {
    this.#db = db;
    this.#cacheRoot = resolve(cacheRoot);
  }

  #profileRoot(profile: string): string {
    if (!isProfileName(profile)) throw new Error(`Invalid profile name "${profile}".`);
    const dir = join(this.#cacheRoot, profile);
    if (!isWithinDir(this.#cacheRoot, dir)) throw new Error(`Profile dir escapes cache root: "${profile}".`);
    return dir;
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
    if (!row) return null;
    // If a cached bundle directory was removed from disk (e.g. ~/.cache cleared), treat as unsynced.
    const bundles = this.#db
      .prepare('SELECT bundle_dir FROM skill_bundles WHERE profile = ?')
      .all(profile) as { bundle_dir: string }[];
    if (bundles.some(b => !b.bundle_dir || !existsSync(b.bundle_dir))) return null;
    return Number(row.synced_at);
  }

  bundleVersions(profile: string): ReadonlyMap<string, string> {
    const rows = this.#db
      .prepare('SELECT bundle_key, version, bundle_dir FROM skill_bundles WHERE profile = ?')
      .all(profile) as { bundle_key: string; version: string; bundle_dir: string }[];
    const versions = new Map<string, string>();
    for (const row of rows) {
      if (row.bundle_dir && existsSync(row.bundle_dir)) {
        versions.set(row.bundle_key, row.version);
      }
    }
    return versions;
  }

  listSummaries(profile: string): SkillSummary[] {
    const skillRows = this.#db
      .prepare('SELECT skill_id, name, description, origin_json, skill_dir FROM skills WHERE profile = ? ORDER BY skill_id')
      .all(profile) as { skill_id: string; name: string; description: string; origin_json: string; skill_dir: string }[];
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
        skillDir: row.skill_dir,
        files: filesBySkill.get(row.skill_id) ?? [],
      });
    }
    return out;
  }

  readFile(absolutePath: string, jailRoot: string): { readonly content: Uint8Array; readonly size: number } | null {
    if (!existsSync(absolutePath)) return null;
    const realJail = realpathSync(jailRoot);
    const realTarget = realpathSync(absolutePath);
    if (!isWithinDir(realJail, realTarget)) return null;
    const info = statSync(realTarget);
    if (!info.isFile()) return null;
    const bytes = Uint8Array.from(readFileSync(realTarget));
    return { content: bytes, size: bytes.byteLength };
  }

  applySync(profile: string, patch: SyncPatch): void {
    const profileRoot = this.#profileRoot(profile);
    const existingDirs = new Map(
      (this.#db
        .prepare('SELECT bundle_key, bundle_dir FROM skill_bundles WHERE profile = ?')
        .all(profile) as { bundle_key: string; bundle_dir: string }[])
        .map(r => [r.bundle_key, r.bundle_dir]),
    );

    const prepared = patch.upserts.map(bundle => {
      const folder = bundle.kind === 'org-plugin' ? 'plugins' : 'skills';
      const segment = safeDirSegment(bundle.dirName, safeDirSegment(bundle.bundleKey, 'bundle'));
      const bundleDir = join(profileRoot, folder, segment);
      materialiseBundleDir(profileRoot, bundleDir, bundle.bundleFiles);
      return { bundle, bundleDir };
    });

    const dirsToRemove = new Set<string>();
    for (const key of patch.removeBundleKeys) {
      const oldDir = existingDirs.get(key);
      if (oldDir && isWithinDir(profileRoot, oldDir)) dirsToRemove.add(oldDir);
    }
    for (const { bundle, bundleDir } of prepared) {
      const oldDir = existingDirs.get(bundle.bundleKey);
      if (oldDir && oldDir !== bundleDir && isWithinDir(profileRoot, oldDir)) dirsToRemove.add(oldDir);
      dirsToRemove.delete(bundleDir);
    }

    const deleteBundleFiles = this.#db.prepare(
      'DELETE FROM skill_files WHERE profile = ? AND skill_id IN (SELECT skill_id FROM skills WHERE profile = ? AND bundle_key = ?)',
    );
    const deleteBundleSkills = this.#db.prepare('DELETE FROM skills WHERE profile = ? AND bundle_key = ?');
    const deleteBundle = this.#db.prepare('DELETE FROM skill_bundles WHERE profile = ? AND bundle_key = ?');
    const upsertBundle = this.#db.prepare(
      'INSERT OR REPLACE INTO skill_bundles (profile, bundle_key, version, synced_at, bundle_dir) VALUES (?, ?, ?, ?, ?)',
    );
    const deleteSkillFiles = this.#db.prepare('DELETE FROM skill_files WHERE profile = ? AND skill_id = ?');
    const upsertSkill = this.#db.prepare(
      'INSERT OR REPLACE INTO skills (profile, bundle_key, skill_id, name, description, origin_json, skill_dir) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insertFile = this.#db.prepare(
      'INSERT OR REPLACE INTO skill_files (profile, skill_id, rel_path, content, size) VALUES (?, ?, ?, ?, ?)',
    );
    const upsertMeta = this.#db.prepare(
      'INSERT OR REPLACE INTO profile_sync_meta (profile, synced_at) VALUES (?, ?)',
    );
    const emptyBlob = Buffer.alloc(0);

    this.#runInTransaction(() => {
      for (const bundleKey of patch.removeBundleKeys) {
        deleteBundleFiles.run(profile, profile, bundleKey);
        deleteBundleSkills.run(profile, bundleKey);
        deleteBundle.run(profile, bundleKey);
      }
      for (const { bundle, bundleDir } of prepared) {
        deleteBundleFiles.run(profile, profile, bundle.bundleKey);
        deleteBundleSkills.run(profile, bundle.bundleKey);
        upsertBundle.run(profile, bundle.bundleKey, bundle.version, patch.syncedAt, bundleDir);
        for (const skill of bundle.skills) {
          const skillDir = skill.skillRelDir === '.' ? bundleDir : join(bundleDir, skill.skillRelDir);
          deleteSkillFiles.run(profile, skill.id);
          upsertSkill.run(profile, bundle.bundleKey, skill.id, skill.name, skill.description, JSON.stringify(skill.origin), skillDir);
          for (const file of skill.files) {
            insertFile.run(profile, skill.id, file.relPath, emptyBlob, file.size);
          }
        }
      }
      upsertMeta.run(profile, patch.syncedAt);
    });

    for (const dir of dirsToRemove) {
      if (existsSync(dir) && isWithinDir(profileRoot, dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
