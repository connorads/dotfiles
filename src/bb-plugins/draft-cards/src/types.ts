import type { ExperimentalCodeFenceStatus } from '@get-bb/plugin-sdk/app';

export const PROSE_LANGUAGES = ['markdown', 'md'] as const;

export const DRAFT_LANGUAGES = [
  'draft.linear',
  'draft.slack',
  'draft.email',
  'draft.whatsapp',
  'draft.pr',
  'draft.linkedin',
  'draft',
] as const;

export type DraftLanguage = (typeof DRAFT_LANGUAGES)[number];

export type DraftDestination =
  | 'linear'
  | 'slack'
  | 'email'
  | 'whatsapp'
  | 'pr'
  | 'linkedin'
  | 'generic';

export type FenceStatus = ExperimentalCodeFenceStatus;

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type SafeUrl = string;

export type HeaderMap = Readonly<Partial<Record<string, string>>>;

export interface DraftHeaderEntry {
  readonly key: string;
  readonly rawKey: string;
  readonly value: string;
}

export type ParsedDraft =
  | {
      readonly phase: 'header-streaming';
      readonly headers: readonly DraftHeaderEntry[];
      readonly headerMap: HeaderMap;
      readonly body: '';
    }
  | {
      readonly phase: 'resolved';
      readonly headers: readonly DraftHeaderEntry[];
      readonly headerMap: HeaderMap;
      readonly body: string;
    };

export interface ClipboardPayload {
  readonly text: string;
  readonly html?: string;
  readonly custom?: Readonly<Record<string, string>>;
}

export type ParseMode = 'markdown' | 'slack' | 'linkedin' | 'whatsapp';

export type InlineNode =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'strong'; readonly children: readonly InlineNode[] }
  | { readonly type: 'em'; readonly children: readonly InlineNode[] }
  | { readonly type: 'strike'; readonly children: readonly InlineNode[] }
  | { readonly type: 'code'; readonly value: string }
  | { readonly type: 'link'; readonly label: readonly InlineNode[]; readonly href: SafeUrl }
  | { readonly type: 'mention'; readonly handle: string }
  | { readonly type: 'channel'; readonly name: string }
  | { readonly type: 'hashtag'; readonly tag: string }
  | { readonly type: 'break' };

export interface ListItemNode {
  readonly checked: boolean | null;
  readonly inlines: readonly InlineNode[];
}

export type BlockNode =
  | { readonly type: 'heading'; readonly level: HeadingLevel; readonly inlines: readonly InlineNode[] }
  | { readonly type: 'paragraph'; readonly inlines: readonly InlineNode[] }
  | { readonly type: 'blockquote'; readonly blocks: readonly BlockNode[] }
  | { readonly type: 'code'; readonly value: string }
  | { readonly type: 'list'; readonly ordered: false; readonly items: readonly ListItemNode[] }
  | {
      readonly type: 'list';
      readonly ordered: true;
      readonly start: number;
      readonly items: readonly ListItemNode[];
    }
  | {
      readonly type: 'table';
      readonly headers: readonly (readonly InlineNode[])[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
    }
  | { readonly type: 'hr' };

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}
