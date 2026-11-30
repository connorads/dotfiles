import type {
  ExperimentalFileLocation,
  PluginBrowserBbSdk,
  PluginFileOpenerSource,
} from '@get-bb/plugin-sdk/app';

export interface FallbackMatch {
  path: string;
  label: string;
}

export interface ParsedFileHref {
  path: string;
  location: ExperimentalFileLocation | null;
}

export type FallbackResolution =
  | { kind: 'found'; match: FallbackMatch; location: ExperimentalFileLocation | null }
  | { kind: 'choices'; matches: FallbackMatch[]; location: ExperimentalFileLocation | null }
  | { kind: 'missing' }
  | { kind: 'cancelled' }
  | { kind: 'error'; reason: 'incomplete' | 'unavailable' };

class LookupFailure extends Error {
  constructor(readonly reason: 'incomplete' | 'unavailable') {
    super(reason);
  }
}

export function normalizeAbsolutePath(input: string): string | null {
  if (!input.startsWith('/') || input.includes('\\')) return null;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return null;
  }
  const segments: string[] = [];
  for (const segment of input.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

export function parseLocalFileHref(href: string): ParsedFileHref | null {
  try {
    const url = new URL(href);
    if (url.protocol !== 'file:' || url.host || url.search) return null;
    const filePath = normalizeAbsolutePath(decodeURIComponent(url.pathname));
    if (!filePath || filePath === '/' || url.pathname.endsWith('/')) return null;
    let location: ExperimentalFileLocation | null = null;
    if (url.hash) {
      const range = /^#L([1-9]\d*)(?:-L?([1-9]\d*))?$/u.exec(url.hash);
      if (!range) return null;
      const startLine = Number(range[1]);
      const endLine = Number(range[2] ?? range[1]);
      if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) {
        return null;
      }
      location = { kind: 'range', startLine, endLine };
    }
    return { path: filePath, location };
  } catch {
    return null;
  }
}

export interface ResolveMissingLocalLinkParams {
  sdk: PluginBrowserBbSdk;
  source: PluginFileOpenerSource;
  documentRelOrAbsPath: string;
  link: ParsedFileHref;
  checkExists: (hostId: string, candidatePath: string) => Promise<boolean>;
  signal: AbortSignal;
}

function appendMatchingStorageFiles(
  matches: FallbackMatch[],
  threadTitle: string | null | undefined,
  suffix: string,
  files: { storageRootPath: string; files: Array<{ path: string }> },
): void {
  const root = normalizeAbsolutePath(files.storageRootPath);
  for (const file of files.files) {
    if (file.path !== suffix && !file.path.endsWith(`/${suffix}`)) continue;
    const abs = normalizeAbsolutePath(`${files.storageRootPath}/${file.path}`);
    if (!root || !abs || !abs.startsWith(`${root}/`)) throw new LookupFailure('unavailable');
    matches.push({
      path: abs,
      label: `${threadTitle || 'Untitled thread'} / ${file.path}`,
    });
  }
}

export async function resolveMissingLocalLink(
  params: ResolveMissingLocalLinkParams,
): Promise<{ hostId: string; resolution: FallbackResolution } | null> {
  const { sdk, source, documentRelOrAbsPath, link, checkExists, signal } = params;
  if (!source.environmentId || source.kind === 'thread-storage') return null;

  const env = await sdk.environments.get({ environmentId: source.environmentId, signal });
  let workspace = env.path ? normalizeAbsolutePath(env.path) : null;
  if (!workspace || (source.experimental_hostId && source.experimental_hostId !== env.hostId)) {
    return null;
  }
  const docAbs = normalizeAbsolutePath(
    documentRelOrAbsPath.startsWith('/') ? documentRelOrAbsPath : `${workspace}/${documentRelOrAbsPath}`,
  );
  if (!docAbs) return null;

  let projectId = env.projectId;
  for (
    let folder = docAbs.slice(0, docAbs.lastIndexOf('/'));
    folder && folder !== workspace;
    folder = folder.slice(0, folder.lastIndexOf('/'))
  ) {
    const envs = await sdk.environments.list({ hostId: env.hostId, path: folder, limit: 100, signal });
    signal.throwIfAborted();
    const owners = envs.filter((e) => e.path === folder);
    if (owners.length === 100 || new Set(owners.map((e) => e.projectId)).size > 1) return null;
    if (owners[0]) {
      workspace = folder;
      projectId = owners[0].projectId;
      break;
    }
  }

  try {
    signal.throwIfAborted();
    const folder = docAbs.slice(0, docAbs.lastIndexOf('/') + 1);
    const suffix = link.path.startsWith(folder)
      ? link.path.slice(folder.length)
      : link.path.replace(/^\/+/, '');
    const relative = normalizeAbsolutePath(`${workspace}/${suffix}`);
    const candidates = [...new Set([link.path, ...(relative ? [relative] : [])])];

    for (const candidate of candidates) {
      if (await checkExists(env.hostId, candidate)) {
        signal.throwIfAborted();
        return {
          hostId: env.hostId,
          resolution: {
            kind: 'found',
            match: { path: candidate, label: candidate },
            location: link.location,
          },
        };
      }
      signal.throwIfAborted();
    }

    const matches: FallbackMatch[] = [];
    for (let offset = 0; ; offset += 100) {
      signal.throwIfAborted();
      const threads = await sdk.threads.list({
        projectId,
        hostId: env.hostId,
        archived: false,
        includeHidden: false,
        limit: 100,
        offset,
        signal,
      });
      for (const thread of threads) {
        signal.throwIfAborted();
        const files = await sdk.threads.storageFiles({
          threadId: thread.id,
          query: suffix.split('/').at(-1),
          limit: '10000',
          signal,
        });
        if (files.truncated) throw new LookupFailure('incomplete');
        appendMatchingStorageFiles(matches, thread.title, suffix, files);
      }
      if (threads.length < 100) break;
      if (offset >= 900) throw new LookupFailure('incomplete');
    }

    const unique = [...new Map(matches.map((m) => [m.path, m])).values()];
    if (unique.length === 1 && unique[0]) {
      return {
        hostId: env.hostId,
        resolution: { kind: 'found', match: unique[0], location: link.location },
      };
    }
    return {
      hostId: env.hostId,
      resolution: unique.length
        ? { kind: 'choices', matches: unique, location: link.location }
        : { kind: 'missing' },
    };
  } catch (err) {
    if (signal.aborted) return { hostId: env.hostId, resolution: { kind: 'cancelled' } };
    return {
      hostId: env.hostId,
      resolution: {
        kind: 'error',
        reason: err instanceof LookupFailure ? err.reason : 'unavailable',
      },
    };
  }
}
