import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const claudeResetStateSchema = z.object({ profile: z.string(), enabled: z.boolean(), message: z.string(),
  lastReset: z.string().nullable(), unconfirmed: z.boolean() });
export type ClaudeResetState = z.infer<typeof claudeResetStateSchema>;
export const claudeResetChecksSchema = z.array(claudeResetStateSchema.extend({
  notices: z.array(z.object({ title: z.string(), body: z.string() })) }));
const target = z.object({ hostId: z.string().min(1), profileId: z.string().min(1) });
export const claudeResetContract = defineRpcContract({
  'claudeReset.status': { input: target, output: claudeResetStateSchema },
  'claudeReset.set': { input: target.extend({ enabled: z.boolean() }), output: claudeResetStateSchema },
});
export const claudeResetHostContract = defineRpcContract({
  claudeAutoReset: { input: z.object({ root: z.string(), profileId: z.string(), command: z.enum(['status', 'on', 'off']) }),
    output: claudeResetStateSchema },
  claudeAutoResetCheck: { input: z.object({}), output: claudeResetChecksSchema },
});
