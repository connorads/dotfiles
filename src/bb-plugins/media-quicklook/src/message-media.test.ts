import { expect, test } from 'vitest';
import { scanMessage } from './message-media.ts';

test('finds pictures, clips, diagrams, pages and local file links in reading order', () => {
  expect(scanMessage([
    '![Dark thread](/work/shots/dark.png "Title")',
    'Then <video src="/work/clips/walk.mp4" title="Walk"></video>.',
    '```mermaid', 'flowchart LR', '  A --> B', '```',
    '::inline-vis{source="thread-storage" file="reports/budget.html"}',
    'See [the phone shot](/work/shots/phone.png) and [notes](/work/notes.md).',
  ].join('\n'))).toEqual([
    { kind: 'image', target: '/work/shots/dark.png', name: 'Dark thread' },
    { kind: 'video', target: '/work/clips/walk.mp4', name: 'Walk' },
    { kind: 'diagram', source: 'flowchart LR\n  A --> B' },
    { kind: 'page', place: 'thread-storage', file: 'reports/budget.html' },
    { kind: 'link', target: '/work/shots/phone.png' },
    { kind: 'link', target: '/work/notes.md' },
  ]);
});

test('skips code, and a diagram fence that is still streaming', () => {
  expect(scanMessage('`![no](/a.png)`\n```md\n![no](/b.png)\n```\n```mermaid\nflowchart')).toEqual([]);
});

test('keeps an inline page with its title', () => {
  expect(scanMessage('````inline-vis title="Token budget"\n<p>```</p>\n````')).toEqual([
    { kind: 'markup', markup: '<p>```</p>', name: 'Token budget' },
  ]);
});

test('reads angle-bracket targets, HTML images and a linked picture once', () => {
  expect(scanMessage('![A](</work/my shot.png>)\n<img alt="B" src=\'/work/b.webp\'>\n[![C](/work/c.png)](/work/c.png)')).toEqual([
    { kind: 'image', target: '/work/my shot.png', name: 'A' },
    { kind: 'image', target: '/work/b.webp', name: 'B' },
    { kind: 'image', target: '/work/c.png', name: 'C' },
  ]);
});

test('links to web pages are not media', () => {
  expect(scanMessage('[docs](https://example.com/a.html) [shot](https://example.com/a.png)')).toEqual([]);
});
