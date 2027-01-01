// Pure: cut a patch's unchanged lines down to a few around each change, so a small preview opens on the change.
// Git sends more when the user's `diff.context` says so.

const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const range = (start: number, count: number) => count === 1 ? `${start}` : `${start},${count}`;

function trimHunk(lines: readonly string[], meta: { oldStart: number; newStart: number; section: string }, context: number): string[] {
  const { oldStart, newStart, section } = meta;
  const near = Array.from<boolean>({ length: lines.length }).fill(false);
  lines.forEach((line, at) => {
    if (line[0] === '+' || line[0] === '-') near.fill(true, Math.max(0, at - context), at + context + 1);
  });
  // "\ No newline at end of file" belongs to the line above it.
  lines.forEach((line, at) => { if (line[0] === '\\') near[at] = near[at - 1] ?? false; });
  const out: string[] = [];
  let oldLine = oldStart, newLine = newStart, kept: string[] = [], from = { old: oldLine, new: newLine };
  const flush = () => {
    if (kept.length === 0) return;
    const count = (other: string) => kept.filter(line => line[0] !== other && line[0] !== '\\').length;
    out.push(`@@ -${range(from.old, count('+'))} +${range(from.new, count('-'))} @@${out.length ? '' : section}`, ...kept);
    kept = [];
  };
  lines.forEach((line, at) => {
    if (near[at]) {
      if (kept.length === 0) from = { old: oldLine, new: newLine };
      kept.push(line);
    } else flush();
    if (line[0] !== '+' && line[0] !== '\\') oldLine++;
    if (line[0] !== '-' && line[0] !== '\\') newLine++;
  });
  flush();
  return out;
}

/** Everything outside a two-sided hunk, such as a merge conflict's combined diff, passes through unchanged. */
export function trimContext(patch: string, context = 3): string {
  const lines = patch.split('\n');
  const out: string[] = [];
  for (let at = 0; at < lines.length;) {
    const line = lines[at++]!;
    const match = header.exec(line);
    if (!match) { out.push(line); continue; }
    let oldLeft = Number(match[2] ?? 1), newLeft = Number(match[4] ?? 1);
    const first = at;
    // The last line is the empty string after the final newline. A patch cut short can end before its counts do.
    while (at < lines.length - 1 && (oldLeft > 0 || newLeft > 0 || lines[at]!.startsWith('\\'))) {
      const kind = lines[at++]![0];
      if (kind !== '+' && kind !== '\\') oldLeft--;
      if (kind !== '-' && kind !== '\\') newLeft--;
    }
    out.push(...trimHunk(lines.slice(first, at), { oldStart: Number(match[1]), newStart: Number(match[3]), section: match[5]! }, context));
  }
  return out.join('\n');
}
