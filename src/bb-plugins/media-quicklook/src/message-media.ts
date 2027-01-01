/** Finds the media a message's Markdown shows or links to, in reading order. Targets are as written. */

export type MessageMedia =
  | { readonly kind: 'image' | 'video'; readonly target: string; readonly name: string }
  | { readonly kind: 'diagram'; readonly source: string }
  /** An HTML file an inline-vis directive shows. */
  | { readonly kind: 'page'; readonly place: 'workspace' | 'thread-storage'; readonly file: string }
  /** An HTML page written in the message itself. */
  | { readonly kind: 'markup'; readonly markup: string; readonly name: string }
  /** A link to a local file. */
  | { readonly kind: 'link'; readonly target: string };

const fenceOpen = /^ {0,3}(`{3,}|~{3,})\s*([\w.+#-]*)(.*)$/;
const target = String.raw`(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+(?:"[^"]*"|'[^']*'))?`;
const inlineMedia = new RegExp([
  String.raw`!\[([^\]]*)\]\(\s*${target}\s*\)`,
  String.raw`(?<!!)\[[^\]]*\]\(\s*${target}\s*\)`,
  String.raw`<(img|video)\b([^>]*)>`,
  String.raw`^\s*::inline-vis\{([^}]*)\}`,
].join('|'), 'gim');

function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return match?.[1] ?? match?.[2] ?? null;
}

function scanProse(prose: string): MessageMedia[] {
  const text = prose.replace(/(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g, '');
  const found: MessageMedia[] = [];
  // `[![alt](a.png)](a.png)` shows one picture. Reduce it to the picture before matching links.
  for (const match of text.replace(/\[(!\[[^\]]*\]\([^)]*\))\]\([^)]*\)/g, '$1').matchAll(inlineMedia)) {
    const [, alt, angled, plain, linkAngled, linkPlain, tag, tagAttributes = '', directive] = match;
    const image = angled ?? plain;
    const link = linkAngled ?? linkPlain;
    if (image !== undefined) found.push({ kind: 'image', target: image, name: alt ?? '' });
    else if (link !== undefined) {
      if (!/^(?!file:)[a-z][a-z\d+.-]*:|^#|^\/\//i.test(link)) found.push({ kind: 'link', target: link });
    } else if (tag !== undefined) {
      const source = attribute(tagAttributes, 'src');
      const name = attribute(tagAttributes, 'alt') ?? attribute(tagAttributes, 'title') ?? attribute(tagAttributes, 'aria-label') ?? '';
      if (source) found.push({ kind: tag.toLowerCase() === 'video' ? 'video' : 'image', target: source, name });
    } else if (directive !== undefined) {
      const file = attribute(directive, 'file');
      const place = attribute(directive, 'source') === 'thread-storage' ? 'thread-storage' : 'workspace';
      if (file && /\.html?$/i.test(file)) found.push({ kind: 'page', place, file });
    }
  }
  return found;
}

export function scanMessage(text: string): MessageMedia[] {
  const found: MessageMedia[] = [];
  let prose: string[] = [];
  let fence: { mark: string; language: string; info: string; body: string[] } | null = null;
  const flush = () => { found.push(...scanProse(prose.join('\n'))); prose = []; };
  for (const line of text.split('\n')) {
    if (!fence) {
      const [, mark, language = '', info = ''] = fenceOpen.exec(line) ?? [];
      if (mark === undefined || (mark.startsWith('`') && info.includes('`'))) { prose.push(line); continue; }
      flush();
      fence = { mark, language: language.toLowerCase(), info, body: [] };
    } else if (line.trim().startsWith(fence.mark) && line.trim() === fence.mark.charAt(0).repeat(line.trim().length)) {
      const body = fence.body.join('\n');
      if (fence.language === 'mermaid') found.push({ kind: 'diagram', source: body });
      else if (fence.language === 'inline-vis') found.push({ kind: 'markup', markup: body, name: attribute(fence.info, 'title') ?? '' });
      fence = null;
    } else fence.body.push(line);
  }
  // An open fence is still streaming, so what it holds is not media yet.
  flush();
  return found;
}
