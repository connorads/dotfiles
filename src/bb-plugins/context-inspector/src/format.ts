const oneDecimal = (value: number) => value.toFixed(1).replace(/\.0$/, '');

/** `842`, `4.2k`, `142.8k`, `1M`. */
export function formatTokens(tokens: number): string {
  // Compare the rounded value, so 999,960 reads 1M and not 1000k.
  if (tokens >= 999_950) return `${oneDecimal(tokens / 1_000_000)}M`;
  if (tokens >= 1000) return `${oneDecimal(tokens / 1000)}k`;
  return String(Math.round(tokens));
}
/** A whole percentage, except below 1% where rounding would hide a real share. */
export function formatShare(share: number): string {
  if (!(share > 0)) return '0%';
  const percent = share * 100;
  if (percent < 0.1) return '<0.1%';
  return percent < 1 ? `${percent.toFixed(1)}%` : `${Math.round(percent)}%`;
}
export const formatCount = (value: number) => Math.round(value).toLocaleString('en-GB');
export const plural = (count: number, one: string, many = `${one}s`) => `${formatCount(count)} ${count === 1 ? one : many}`;
