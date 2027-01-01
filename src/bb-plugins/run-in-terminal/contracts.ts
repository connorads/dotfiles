import { classifyPaste } from './guard.ts';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const rpcContract = defineRpcContract({
  paste: {
    input: z.object({
      threadId: z.string().min(1), text: z.string().min(1), confirmed: z.literal(true).optional(),
    }).refine(({ text, confirmed }) => {
      const paste = classifyPaste(text);
      return paste.kind === 'safe' || (confirmed && (paste.kind === 'multiline' || paste.kind === 'tabs'));
    }, 'Review the paste before sending it.'),
    output: z.object({ terminalId: z.string().min(1) }),
  },
});
