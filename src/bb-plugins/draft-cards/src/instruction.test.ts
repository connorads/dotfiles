import { describe, expect, it } from 'vitest';
import { DRAFT_CARDS_INSTRUCTION } from '../server.ts';
import { DRAFT_LANGUAGES } from './types.ts';

describe('DRAFT_CARDS_INSTRUCTION', () => {
  it('names every supported draft fence language verbatim', () => {
    for (const language of DRAFT_LANGUAGES) {
      expect(DRAFT_CARDS_INSTRUCTION).toContain(language);
    }
  });

  it('stays strictly within the 45-token budget', () => {
    const words = DRAFT_CARDS_INSTRUCTION.trim().split(/\s+/);
    const worstCaseTokens = DRAFT_CARDS_INSTRUCTION.match(/[A-Za-z0-9]+|[^\sA-Za-z0-9]/g) ?? [];

    expect(words.length).toBeLessThanOrEqual(25);
    expect(worstCaseTokens.length).toBeLessThanOrEqual(45);
  });
});
