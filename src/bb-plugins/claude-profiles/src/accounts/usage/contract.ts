import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { ampOverviewSchema } from './amp-reading.ts';
import { resetCreditsSchema } from './reset-credits.ts';
import { claudeResetsSchema } from './claude-resets.ts';

const cost = z.object({ usedUsdCents: z.number(), limitUsdCents: z.number() }).nullable();
export const sourceWindowSchema = z.object({ label: z.string(), usedPercent: z.number(), resetsAt: z.string().nullable(), cost,
  kind: z.enum(['five-hour', 'daily', 'weekly', 'custom']).optional() });
export const windowSchema = sourceWindowSchema.extend({ period: z.enum(['five-hour', 'day', 'week', 'month']).nullable() });

function snapshotOf<W extends z.ZodType>(window: W) {
  const usage = z.discriminatedUnion('status', [
    z.object({ status: z.literal('ok'), accountEmail: z.string().nullable(), planLabel: z.string().nullable(), windows: z.array(window) }),
    z.object({ status: z.literal('not_installed') }),
    z.object({ status: z.literal('unauthenticated') }),
    z.object({ status: z.literal('expired') }),
    z.object({ status: z.literal('error'), message: z.string() }),
  ]);
  const account = z.object({
    id: z.string(), providerId: z.string(), accountLabel: z.string().nullable(), displayName: z.string(),
    logoUrl: z.string().nullable(), icon: z.object({ glyph: z.string() }).nullable(),
    strings: z.object({ iconTint: z.object({ light: z.string(), dark: z.string() }).nullable() }),
    signInHint: z.string(), expiredHint: z.string(), usage: usage.nullable(),
  });
  return z.object({ machines: z.array(z.object({
    id: z.string(), displayName: z.string(), status: z.enum(['connected', 'disconnected']),
    providers: z.array(account), error: z.string().nullable(),
  })) });
}
/** The BB Provider usage collector's output. */
export const sourceSnapshotSchema = snapshotOf(sourceWindowSchema);
export const snapshotSchema = snapshotOf(windowSchema);
export const headerSchema = z.object({
  providerId: z.string(), label: z.string(), accountLabel: z.string().nullable(),
  windows: z.array(windowSchema), message: z.string().nullable(),
});
const quotaReadingSchema = z.object({
  snapshot: snapshotSchema,
  readings: z.array(z.object({ accountId: z.string(), observedAt: z.number().nonnegative().nullable(), unread: z.array(z.string()) })),
});
export const usageQuotasEventSchema = z.object({ requestId: z.string().uuid() });
export const inspectionSchema = quotaReadingSchema.extend({
  resetCredits: z.array(z.object({ hostId: z.string(), reading: resetCreditsSchema })),
  claudeResets: z.array(z.object({ accountId: z.string(), profileId: z.string(), reading: claudeResetsSchema })),
});
export const usageHostContract = defineRpcContract({
  resetCredits: { input: z.object({ refresh: z.boolean() }), output: resetCreditsSchema },
  claudeResets: { input: z.object({ root: z.string(), profileId: z.string(), refresh: z.boolean() }), output: claudeResetsSchema },
});
export const loginMethodSchema = z.enum(['device', 'browser']);
export type LoginMethod = z.infer<typeof loginMethodSchema>;
export const usageContract = defineRpcContract({
  'usage.login': { input: z.object({ hostId: z.string(), accountId: z.string(), method: loginMethodSchema.optional() }),
    output: z.object({ terminalId: z.string() }) },
  'usage.amp': { input: z.object({ refresh: z.boolean() }), output: ampOverviewSchema },
  'usage.header': { input: z.object({ threadId: z.string() }), output: headerSchema },
  'usage.inspection': { input: z.object({ refresh: z.boolean(), requestId: z.string().uuid().optional() }), output: inspectionSchema },
  'usage.quotas': { input: usageQuotasEventSchema, output: quotaReadingSchema.nullable() },
  /** The last inspection BB collected, so the overlay can show figures before collection finishes. */
  'usage.saved': { input: z.object({}), output: inspectionSchema.nullable() },
});
export type SourceSnapshot = z.infer<typeof sourceSnapshotSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Account = Snapshot['machines'][number]['providers'][number];
export type UsageWindow = z.infer<typeof windowSchema>;
export type Header = z.infer<typeof headerSchema>;
export type Inspection = z.infer<typeof inspectionSchema>;
export type QuotaReading = z.infer<typeof quotaReadingSchema>;
