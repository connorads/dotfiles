export interface TypeStyle {
  label: string;
  color: string;
  softBg: string;
}

const TYPE_STYLES: Record<string, TypeStyle> = {
  synthesis: {
    label: 'Synthesis',
    color: '#8b5cf6',
    softBg: 'color-mix(in srgb, #8b5cf6 16%, transparent)',
  },
  entity: {
    label: 'Entity',
    color: '#06b6d4',
    softBg: 'color-mix(in srgb, #06b6d4 16%, transparent)',
  },
  source: {
    label: 'Source',
    color: '#10b981',
    softBg: 'color-mix(in srgb, #10b981 15%, transparent)',
  },
  book: {
    label: 'Book',
    color: '#f59e0b',
    softBg: 'color-mix(in srgb, #f59e0b 16%, transparent)',
  },
  post: {
    label: 'Post',
    color: '#ec4899',
    softBg: 'color-mix(in srgb, #ec4899 16%, transparent)',
  },
  raw: {
    label: 'Raw',
    color: '#64748b',
    softBg: 'color-mix(in srgb, #64748b 14%, transparent)',
  },
  unresolved: {
    label: 'Unresolved',
    color: '#94a3b8',
    softBg: 'color-mix(in srgb, #94a3b8 14%, transparent)',
  },
};

export function getTypeStyle(noteType: string | null | undefined): TypeStyle {
  if (!noteType) {
    return {
      label: 'Note',
      color: '#3b82f6',
      softBg: 'color-mix(in srgb, #3b82f6 14%, transparent)',
    };
  }
  const key = noteType.toLowerCase();
  return (
    TYPE_STYLES[key] ?? {
      label: noteType.charAt(0).toUpperCase() + noteType.slice(1),
      color: '#3b82f6',
      softBg: 'color-mix(in srgb, #3b82f6 14%, transparent)',
    }
  );
}

export interface CalloutVisual {
  accent: string;
  badge: string;
}

const CALLOUT_MAP: Record<string, CalloutVisual> = {
  note: { accent: '#3b82f6', badge: 'Note' },
  info: { accent: '#0ea5e9', badge: 'Info' },
  abstract: { accent: '#06b6d4', badge: 'Abstract' },
  summary: { accent: '#06b6d4', badge: 'Summary' },
  tldr: { accent: '#06b6d4', badge: 'TL;DR' },
  tip: { accent: '#10b981', badge: 'Tip' },
  hint: { accent: '#10b981', badge: 'Hint' },
  important: { accent: '#8b5cf6', badge: 'Important' },
  success: { accent: '#22c55e', badge: 'Success' },
  check: { accent: '#22c55e', badge: 'Check' },
  done: { accent: '#22c55e', badge: 'Done' },
  question: { accent: '#eab308', badge: 'Question' },
  help: { accent: '#eab308', badge: 'Help' },
  faq: { accent: '#eab308', badge: 'FAQ' },
  warning: { accent: '#f59e0b', badge: 'Warning' },
  caution: { accent: '#f97316', badge: 'Caution' },
  attention: { accent: '#f59e0b', badge: 'Attention' },
  failure: { accent: '#ef4444', badge: 'Failure' },
  fail: { accent: '#ef4444', badge: 'Fail' },
  missing: { accent: '#ef4444', badge: 'Missing' },
  danger: { accent: '#ef4444', badge: 'Danger' },
  error: { accent: '#ef4444', badge: 'Error' },
  bug: { accent: '#f43f5e', badge: 'Bug' },
  example: { accent: '#a855f7', badge: 'Example' },
  quote: { accent: '#64748b', badge: 'Quote' },
  cite: { accent: '#64748b', badge: 'Cite' },
  todo: { accent: '#3b82f6', badge: 'Todo' },
};

export function getCalloutVisual(calloutType: string): CalloutVisual {
  return CALLOUT_MAP[calloutType.toLowerCase()] ?? { accent: '#6366f1', badge: calloutType };
}

export function buildObsidianUri(absolutePath: string): string {
  return `obsidian://open?path=${encodeURIComponent(absolutePath)}`;
}

export function encodePreviewAssetUrl(previewBaseUrl: string, relPath: string): string {
  const base = previewBaseUrl.endsWith('/') ? previewBaseUrl : `${previewBaseUrl}/`;
  const encoded = relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${base}${encoded}`;
}
