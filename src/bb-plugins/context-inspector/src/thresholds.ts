import { formatTokens } from './format';

/** The size past which a request pays `multiplier` times the input rate. */
export interface LongContextTier { tokens: number; multiplier: number }

/**
 * Input price tiers from LiteLLM's model_prices_and_context_window.json, read 2026-12-31. The cost plugin prices usage
 * from the same file. A request past a tier pays the higher rate for all its tokens.
 */
const surcharges: readonly { model: RegExp; except?: RegExp; tokens: number; multiplier: number }[] = [
  { model: /^gpt-(?:5\.[4-6]|6)(?:[.-]|$)/, except: /mini|nano/, tokens: 272_000, multiplier: 2 },
  { model: /^claude-haiku-5-5/, tokens: 100_000, multiplier: 5 },
  { model: /^gemini-(?:2\.5|3\.1)-pro|^gemini-pro-latest/, tokens: 200_000, multiplier: 2 },
  { model: /^grok-(?:4\.(?:3|5|6|7|20)|build|code-fast)/, tokens: 200_000, multiplier: 2 },
];

export function longContextTier(model: string | null): LongContextTier | null {
  const name = model?.toLowerCase().replace(/^.*\//, '') ?? '';
  const tier = surcharges.find(rule => rule.model.test(name) && !rule.except?.test(name));
  return tier ? { tokens: tier.tokens, multiplier: tier.multiplier } : null;
}

export interface ThresholdMark {
  kind: 'price' | 'compact';
  tokens: number;
  /** Position along the window, from 0 to 1. */
  ratio: number;
  /** The price tier applied to the last request. */
  active: boolean;
  label: string;
  detail: string;
}
export interface ThresholdInput {
  model: string | null; window: number; autoCompactAt: number | null;
  /** The size of the last request. Null when unknown, and then the price tick claims no state. */
  prompt: number | null;
}

/** Ticks for the share bar and the ceilings of the total chart, left to right. Unknown thresholds have no tick. */
export function thresholdMarks({ model, window, autoCompactAt, prompt }: ThresholdInput): ThresholdMark[] {
  const marks: ThresholdMark[] = [];
  const tier = longContextTier(model);
  if (tier && tier.tokens < window) {
    const size = formatTokens(tier.tokens);
    const active = prompt !== null && prompt > tier.tokens;
    marks.push({ tokens: tier.tokens, ratio: tier.tokens / window, active, kind: 'price',
      label: `${size} ${tier.multiplier}× price${prompt === null ? '' : active ? ' · active' : ' · upcoming'}`,
      detail: `Requests over ${size} tokens pay ${tier.multiplier}× the input rate for the whole prompt.` });
  }
  if (autoCompactAt !== null && autoCompactAt > 0 && autoCompactAt < window) {
    marks.push({ kind: 'compact', tokens: autoCompactAt, ratio: autoCompactAt / window, active: false,
      label: `${formatTokens(autoCompactAt)} auto-compact`, detail: `The provider compacts the conversation at about ${formatTokens(autoCompactAt)} tokens.` });
  }
  return marks.sort((a, b) => a.tokens - b.tokens);
}
