import { describe, expect, it } from 'vitest';
import { DRAFT_CARDS_INSTRUCTION } from '../server.ts';
import { DRAFT_LANGUAGES } from './types.ts';

describe('DRAFT_CARDS_INSTRUCTION', () => {
  it('limits the fence instruction to replies', () => {
    expect(DRAFT_CARDS_INSTRUCTION).toMatch(/^In replies,/);
  });

  it('names exactly the supported draft fence languages', () => {
    const named = DRAFT_CARDS_INSTRUCTION.match(/\bdraft(?:\.[a-z]+)?(?=[\s,])/g) ?? [];

    expect(new Set(named)).toEqual(new Set(DRAFT_LANGUAGES));
  });

  it.each(['message', 'PR body', 'review comment', 'ticket'])('covers a drafted %s', kind => {
    expect(DRAFT_CARDS_INSTRUCTION).toContain(kind);
  });

  it('rules out the wrappers that bypass draft cards', () => {
    expect(DRAFT_CARDS_INSTRUCTION).toContain('never a markdown or text fence or a blockquote');
  });

  it('explains the optional headers', () => {
    expect(DRAFT_CARDS_INSTRUCTION).toContain('key: value headers go above ---');
  });

  it("defers to a plugin's own draft tool for the same destination", () => {
    expect(DRAFT_CARDS_INSTRUCTION).toContain(
      'If a plugin has a draft tool for the destination, use it instead of a fence.',
    );
  });

  it('stays short', () => {
    const words = DRAFT_CARDS_INSTRUCTION.trim().split(/\s+/);
    const lexicalUnits = DRAFT_CARDS_INSTRUCTION.match(/[A-Za-z0-9]+|[^\sA-Za-z0-9]/g) ?? [];

    expect(words.length).toBeLessThanOrEqual(55);
    expect(lexicalUnits.length).toBeLessThanOrEqual(85);
  });
});
