/**
 * Splits a profile name into a shrinking prefix and a pinned suffix so CSS
 * truncates from the middle (`turnkey-i…/ReadOnlyAccess`) instead of cutting
 * the role off the end.
 */
export function splitMiddle(text: string): [string, string] {
  if (text.length <= 12) return [text, ''];
  const slash = text.lastIndexOf('/');
  if (slash > 0 && slash < text.length - 1) {
    const role = text.slice(slash);
    if (role.length <= 16) return [text.slice(0, slash), role];
    // Very long role names (e.g. /AdministratorAccess) keep a 14-char tail so
    // the account prefix still stays readable beside the role ending.
    return [text.slice(0, text.length - 14), text.slice(text.length - 14)];
  }
  const tail = Math.min(12, Math.floor(text.length * 0.4));
  return [text.slice(0, text.length - tail), text.slice(text.length - tail)];
}

export function MiddleEllipsis({ text, className }: { text: string; className?: string }) {
  const [head, tail] = splitMiddle(text);
  if (!tail) return <span className={className}>{text}</span>;
  return (
    <span className={className ? `aws-mid ${className}` : 'aws-mid'} aria-label={text}>
      <span className="aws-mid-head" aria-hidden="true">{head}</span>
      <span className="aws-mid-tail" aria-hidden="true">{tail}</span>
    </span>
  );
}
