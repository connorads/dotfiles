// Moves mention ranges from one version of a text to the next. Offsets are UTF-16, like BB's.
export interface Span { start: number; end: number }

const WORD = /[\p{L}\p{N}_-]/u;

function commonPrefix(a: string, b: string, max: number) {
  let length = 0;
  while (length < max && a[length] === b[length]) length++;
  return length;
}

function commonSuffix(a: string, b: string, max: number) {
  let length = 0;
  while (length < max && a[a.length - 1 - length] === b[b.length - 1 - length]) length++;
  return length;
}

// The unchanged ends of an edit. A caret sits at the end of what was just typed or deleted,
// so it settles which of two equal stretches changed.
function unchangedEnds(before: string, after: string, caret: number | undefined) {
  const shortest = Math.min(before.length, after.length);
  if (caret !== undefined) {
    const suffix = after.length - caret;
    if (suffix >= 0 && suffix <= shortest && before.endsWith(after.slice(caret))) {
      return { prefix: commonPrefix(before, after, shortest - suffix), suffix };
    }
  }
  const prefix = commonPrefix(before, after, shortest);
  return { prefix, suffix: commonSuffix(before, after, shortest - prefix) };
}

const isWord = (char: string | undefined) => char !== undefined && WORD.test(char);

// Whether the range is a whole word, so `@reviewers` does not count as `@review`.
const standsAlone = (text: string, start: number, end: number) =>
  !(isWord(text[start - 1]) && isWord(text[start])) && !(isWord(text[end - 1]) && isWord(text[end]));

function findToken(text: string, token: string, from: number, to: number) {
  for (let at = text.indexOf(token, from); at !== -1 && at + token.length <= to; at = text.indexOf(token, at + 1)) {
    if (standsAlone(text, at, at + token.length)) return at;
  }
  return -1;
}

// Keeps every mention whose text survived the edit, at its new place, and drops the rest.
export function remapMentions<M extends Span>(before: string, after: string, mentions: readonly M[], caret?: number): M[] {
  if (before === after) return [...mentions];
  const { prefix, suffix } = unchangedEnds(before, after, caret);
  const shift = after.length - before.length;
  const tail = before.length - suffix;
  const changedEnd = after.length - suffix;
  const kept: M[] = [];
  let from = 0;
  const keep = (mention: M, start: number) => {
    const end = start + mention.end - mention.start;
    // The edit joined it to a longer word. One that never stood alone is left as it was.
    if (!standsAlone(after, start, end) && standsAlone(before, mention.start, mention.end)) return;
    kept.push({ ...mention, start, end });
    from = end;
  };
  const ordered = [...mentions].sort((a, b) => a.start - b.start);
  const firstInTail = ordered.find(mention => mention.start >= tail && mention.end > prefix);
  const limit = firstInTail ? firstInTail.start + shift : after.length;
  for (const mention of ordered) {
    if (mention.end <= prefix) keep(mention, mention.start);
    else if (mention.start >= tail) keep(mention, mention.start + shift);
    else {
      // Only a copy that the edit touched can be this mention. Any other was already plain text.
      const token = before.slice(mention.start, mention.end);
      for (let at = findToken(after, token, from, limit); at !== -1; at = findToken(after, token, at + 1, limit)) {
        if (at < changedEnd && at + token.length > prefix) { keep(mention, at); break; }
      }
    }
  }
  return kept;
}
