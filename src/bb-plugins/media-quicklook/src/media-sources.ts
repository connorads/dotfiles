/** Turns the paths agents write into URLs this page can load. BB serves the files. Unsafe or unknown sources give null. */

export interface ThreadPlace {
  readonly threadId: string;
  readonly projectId: string | null;
  readonly environmentId: string | null;
  /** The workspace root on the thread's machine. */
  readonly root: string | null;
}

const api = '/api/v1';
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

const extensions = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'ogv'],
  html: ['html', 'htm'],
} as const;

export function mediaKindOf(path: string): keyof typeof extensions | null {
  const extension = /\.([a-z\d]+)(?:[?#].*)?$/i.exec(path)?.[1]?.toLowerCase();
  if (extension === undefined) return null;
  for (const kind of ['image', 'video', 'html'] as const) {
    if (extensions[kind].some(known => known === extension)) return kind;
  }
  return null;
}

/** Whether a name is a file's, and not a title. */
export const isFileName = (name: string) => mediaKindOf(name) !== null;

/** The last part of a path, as written on disk. */
export const baseName = (path: string) => path.split(/[\\/]/).filter(part => part !== '').at(-1) ?? path;

/** The path a URL names: no query or fragment, and unescaped once. A stray `%` is part of the name. */
function pathOf(url: string): string {
  const path = url.replace(/[?#].*$/s, '');
  try { return decodeURIComponent(path); } catch { return path; }
}

/** The file name in a URL. */
export const fileName = (url: string) => baseName(pathOf(url));

/** A relative path without `.` and `..`, or null when it leaves its folder. */
function inside(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') { if (parts.pop() === undefined) return null; }
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

function hostFileUrl(place: ThreadPlace, path: string): string {
  return `${api}/threads/${encodeURIComponent(place.threadId)}/host-files/${encodePath(path.replace(/^\/+/, ''))}`;
}

const isLoadable = (source: string) => /^(?:https?:|blob:|data:)/i.test(source) || source.startsWith(`${api}/`);

/** A destination written in Markdown or HTML. It is a URL, so a local path in it can be escaped or carry a query. */
export function resolveLink(place: ThreadPlace, destination: string): string | null {
  return resolveMedia(place, isLoadable(destination) ? destination : pathOf(destination.replace(/^file:\/\/(?=\/)/i, '')));
}

/** A path as it is on disk, or a URL. */
export function resolveMedia(place: ThreadPlace, source: string): string | null {
  if (/^(?:https?:|blob:|data:image\/|data:video\/)/i.test(source)) return URL.canParse(source) ? source : null;
  if (source.startsWith(`${api}/`)) return source;
  let path = source;
  if (/^file:\/\/\//i.test(source)) {
    try { path = decodeURIComponent(source.slice('file://'.length)); } catch { return null; }
  } else if (/^[a-z][a-z\d+.-]*:/i.test(source) || source.startsWith('~') || source.startsWith('//')) return null;
  if (path.startsWith('/')) return hostFileUrl(place, path);
  const relative = place.root === null ? null : inside(path);
  return relative === null ? null : hostFileUrl(place, `${place.root}/${relative}`);
}

export function resolveAttachment(place: ThreadPlace, path: string): string | null {
  if (path.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(path)) return resolveMedia(place, path);
  if (place.projectId === null) return null;
  return `${api}/projects/${encodeURIComponent(place.projectId)}/attachments/content?${new URLSearchParams({ path })}`;
}

export function storageUrl(place: ThreadPlace, file: string): string | null {
  const path = file.startsWith('/') ? null : inside(file);
  return path === null ? null : `${api}/threads/${encodeURIComponent(place.threadId)}/thread-storage/files/${encodePath(path)}`;
}

/** The workspace route keeps the page's relative assets working. */
export function workspacePageUrl(place: ThreadPlace, file: string): string | null {
  const path = file.startsWith('/') ? null : inside(file);
  return path === null || place.environmentId === null ? null : `${api}/environments/${encodeURIComponent(place.environmentId)}/files/${encodePath(path)}`;
}

const fileRoute = new RegExp(`^${api}/(?:threads/[^/]+/(?:host-files|thread-storage/files)|environments/[^/]+/files)/.`);

/** The full address of a file BB serves by the routes above, or null for any other URL. */
export function fileAddress(url: string, base: string): string | null {
  if (!URL.canParse(url, base)) return null;
  const { href, origin, pathname } = new URL(url, base);
  return origin === new URL(base).origin && fileRoute.test(pathname) ? href : null;
}

/** Whether two URLs load the same file. BB and this plugin may escape one path in different ways. */
export function sameSource(a: string, b: string, base = 'http://localhost'): boolean {
  const parts = (value: string) => {
    if (!URL.canParse(value, base)) return value;
    const url = new URL(value, base);
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* Compare it as it is. */ }
    return JSON.stringify([url.origin, url.origin === 'null' ? url.href : path, [...url.searchParams]]);
  };
  return parts(a) === parts(b);
}
