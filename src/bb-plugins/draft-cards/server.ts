import type { BbPluginApi } from '@get-bb/plugin-sdk';

export const DRAFT_CARDS_INSTRUCTION =
  'In replies, put every drafted message, PR body, review comment or ticket in a draft.linear, draft.slack, draft.email, draft.whatsapp, draft.pr, draft.linkedin or draft fence, never a markdown or text fence or a blockquote. Optional key: value headers go above ---. If a plugin has a draft tool for the destination, use it instead of a fence.';

export default function draftCardsPlugin(bb: BbPluginApi): void {
  bb.agents.contributeInstructions(() => DRAFT_CARDS_INSTRUCTION);
}
