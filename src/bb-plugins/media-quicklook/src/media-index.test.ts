import { describe, expect, test } from 'vitest';
import { collapseDuplicates, indexTurns, leavesOf, quietMedia, type LeafRow } from './media-index.ts';
import type { ThreadPlace } from './media-sources.ts';

const place: ThreadPlace = { threadId: 'thr_demo', projectId: 'proj_demo', environmentId: 'env_demo', root: '/work' };
let seq = 0;
const user = (text: string, extra: Partial<Extract<LeafRow, { role: 'user' }>> = {}): LeafRow => {
  const at = ++seq;
  return { kind: 'conversation', role: 'user', id: `u${at}`, turnId: null, startedAt: at, sourceSeqStart: at, messageSeq: at, text, attachments: null, turnRequest: { kind: 'message' }, ...extra };
};
const reply = (text: string, turnId: string): LeafRow => {
  const at = ++seq;
  return { kind: 'conversation', role: 'assistant', id: `a${at}`, turnId, startedAt: at, sourceSeqStart: at, messageSeq: at, text, attachments: null };
};
const viewed = (path: string, turnId: string, workKind = 'image-view'): LeafRow => {
  const at = ++seq;
  return { kind: 'work', id: `w${at}`, turnId, startedAt: at, sourceSeqStart: at, workKind, status: 'completed', path };
};

describe('indexTurns', () => {
  test('groups media by prompt and numbers prompts from the start of the thread', () => {
    const rows = [
      user('First'), viewed('/work/a.png', 't1'), reply('Done', 't1'),
      user('No media'), reply('Fine', 't2'),
      user('Second'), ...leavesOf([{ kind: 'turn', id: 'turn3', turnId: 't3', startedAt: ++seq, sourceSeqStart: seq, children: [viewed('/work/b.png', 't3', 'image-generation')] }]),
      reply('![C](/work/c.png)', 't3'),
    ];
    const turns = indexTurns(rows, place, 'complete');
    const names = (items: readonly { origin: string; name: string }[]) => items.map(item => `${item.origin}:${item.name}`);
    expect(turns.map(turn => [turn.number, names(turn.items)])).toEqual([
      [1, ['viewed:a.png']], [2, []], [3, ['generated:b.png', 'inline:c.png']],
    ]);
    expect(turns[2]?.replyId).toBe(rows.at(-1)?.id);
    expect(turns[2]?.messageSeq).toBe(rows[5]?.kind === 'conversation' ? rows[5].messageSeq : null);
  });

  test('does not number turns until the start of the thread is known', () => {
    expect(indexTurns([user('Later'), viewed('/work/a.png', 't9')], place, 'partial')[0]?.number).toBeNull();
  });

  test('a steer and a grouped prompt stay in their turn', () => {
    const rows = [user('Go', { turnId: 't1' }), viewed('/work/a.png', 't1'), user('Also', { turnId: 't1', turnRequest: { kind: 'steer' } }), viewed('/work/b.png', 't1')];
    expect(indexTurns(rows, place, 'complete').map(turn => turn.items.length)).toEqual([2]);
  });

  test('setup before the first prompt is not a turn, and a pending prompt is', () => {
    const at = ++seq;
    const setup: LeafRow = { kind: 'system', id: `s${at}`, turnId: null, startedAt: at, sourceSeqStart: at };
    const rows = [setup, user('First'), viewed('/work/a.png', 't1'), user('Also', { turnRequest: { kind: 'steer' } }), viewed('/work/b.png', 't1'), user('Waiting')];
    const itemNames = (items: readonly { name: string }[]) => items.map(item => item.name);
    expect(indexTurns(rows, place, 'complete').map(turn => [turn.number, itemNames(turn.items)])).toEqual([[1, ['a.png', 'b.png']], [2, []]]);
  });

  test('an escaped link and a viewed file are one asset, and a literal name stays as it is', () => {
    const [turn] = indexTurns([user('x'), viewed('/work/demo file.png', 't1'), viewed('/work/50%20off#1.png', 't1'),
      reply('[shot](/work/demo%20file.png?raw=1#top)', 't1')], place, 'complete');
    const { unique } = collapseDuplicates(turn?.items ?? []);
    expect(unique.map(item => [item.name, 'src' in item && item.src])).toEqual([
      ['demo file.png', '/api/v1/threads/thr_demo/host-files/work/demo%20file.png'],
      ['50%20off#1.png', '/api/v1/threads/thr_demo/host-files/work/50%2520off%231.png'],
    ]);
  });

  test('orders rows by sequence, whatever order the pages arrived in', () => {
    const first = [user('One'), viewed('/work/a.png', 't1')];
    const second = [user('Two'), viewed('/work/b.png', 't2')];
    expect(indexTurns([...second, ...first], place, 'complete').map(turn => turn.items[0]?.name)).toEqual(['a.png', 'b.png']);
  });

  test('reads attachments, including a clip', () => {
    const [turn] = indexTurns([user('Look', { attachments: { imageUrls: ['https://example.com/a.png'], localImagePaths: ['uploads/b.png'], localFilePaths: ['uploads/c.mp4', 'uploads/d.pdf'] } })], place, 'complete');
    expect(turn?.items.map(item => [item.kind, item.name])).toEqual([['image', 'a.png'], ['image', 'b.png'], ['video', 'c.mp4']]);
  });

  test('skips an unfinished view and a path it cannot serve', () => {
    const pending = { ...viewed('/work/a.png', 't1'), status: 'pending' } as LeafRow;
    expect(indexTurns([user('x'), pending, viewed('~/a.png', 't1')], place, 'complete')[0]?.items).toEqual([]);
  });

  test('numbers diagrams within their message and names them by type', () => {
    const [turn] = indexTurns([user('x'), reply('```mermaid\nflowchart LR\nA-->B\n```\n```mermaid\nsequenceDiagram\nA->>B: hi\n```', 't1')], place, 'complete');
    expect(turn?.items).toMatchObject([{ kind: 'diagram', name: 'flowchart', ordinal: 0 }, { kind: 'diagram', name: 'sequenceDiagram', ordinal: 1 }]);
  });

  test('gives every item its own id', () => {
    const [turn] = indexTurns([user('x'), reply('![A](/work/a.png) ![A](/work/a.png)', 't1')], place, 'complete');
    expect(new Set(turn?.items.map(item => item.id)).size).toBe(2);
  });
});

test('collapseDuplicates keeps the first of each asset and counts the rest', () => {
  const [turn] = indexTurns([user('x'), viewed('/work/a.png', 't1'), viewed('/work/b.png', 't1'), viewed('/work/a.png', 't1'), viewed('/work/a.png', 't1')], place, 'complete');
  const { unique, duplicates } = collapseDuplicates(turn?.items ?? []);
  expect(unique.map(item => item.name)).toEqual(['a.png', 'b.png']);
  expect(duplicates).toBe(2);
});

test('quietMedia is what BB does not already draw in the turn', () => {
  const [turn] = indexTurns([user('x'), viewed('/work/a.png', 't1'), viewed('/work/b.png', 't1'),
    reply('![A](/work/a.png)\n[clip](/work/c.webm)\n```mermaid\nflowchart LR\n```', 't1')], place, 'complete');
  expect(quietMedia(turn?.items ?? []).map(item => item.name)).toEqual(['b.png', 'c.webm']);
});
