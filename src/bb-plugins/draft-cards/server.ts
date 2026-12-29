import type { BbPluginApi } from '@get-bb/plugin-sdk';

export const DRAFT_CARDS_INSTRUCTION =
  'Wrap outgoing drafts in a draft.linear, draft.slack, draft.email, draft.whatsapp, draft.pr, draft.linkedin, or draft code fence; optional key: value headers go above ---.';

export default function draftCardsPlugin(bb: BbPluginApi): void {
  bb.agents.contributeInstructions(() => DRAFT_CARDS_INSTRUCTION);
}
