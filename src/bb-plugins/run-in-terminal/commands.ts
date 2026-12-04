export const SHELL_LANGUAGES = ['bash', 'sh', 'zsh', 'shell', 'console', 'fish'] as const;

const shellFence = new RegExp(`^\`\`\`(?:${SHELL_LANGUAGES.join('|')})[^\\n]*\\n([\\s\\S]*?)^\`\`\``, 'gm');

/** Drops a copied `$ ` prompt and trailing blank lines so the paste is only commands. */
export function cleanCommands(text: string): string {
  return text.split('\n').map(line => line.replace(/^\s*\$ /, '')).join('\n').trimEnd();
}

/** The selection when there is one; otherwise every shell fence in the message. */
export function commandsFrom(selectedText: string | undefined, messageText: string): string {
  if (selectedText?.trim()) return cleanCommands(selectedText);
  return cleanCommands([...messageText.matchAll(shellFence)].map(match => match[1]).join(''));
}
