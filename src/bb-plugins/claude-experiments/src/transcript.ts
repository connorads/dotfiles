import { z } from 'zod';

const atisLatch = z.object({
  type: z.literal('atis-latch'),
  atis: z.string().nullable().optional(),
  timestamp: z.string().optional(),
});

const apiRequest = z.object({
  type: z.literal('api-request'),
  timestamp: z.string().optional(),
  params: z.object({
    model: z.string().optional(),
    output_config: z.object({ effort: z.string().optional() }).optional(),
  }).optional(),
});

const assistant = z.object({
  type: z.literal('assistant'),
  isSidechain: z.boolean().optional(),
  timestamp: z.string().optional(),
  message: z.object({
    id: z.string(),
    model: z.string().optional(),
  }),
});

export const transcriptItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('latch'), atis: z.string(), at: z.number().nullable() }),
  z.object({ kind: z.literal('request'), at: z.number().nullable(), model: z.string().nullable(), effort: z.string().nullable() }),
  z.object({ kind: z.literal('assistant'), id: z.string(), at: z.number().nullable(), model: z.string().nullable() }),
]);
export type TranscriptItem = z.infer<typeof transcriptItemSchema>;

export const slotExperimentSchema = z.object({
  atis: z.string().min(1),
  experimentKey: z.string().nullable(),
  model: z.string().nullable(),
});
export type SlotExperiment = z.infer<typeof slotExperimentSchema>;

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse complete JSONL lines from a Claude Code session transcript.
 * Leaves any trailing partial line unconsumed for the next incremental read.
 */
export function parseTranscript(chunk: Buffer): { consumed: number; items: TranscriptItem[] } {
  const end = chunk.lastIndexOf(0x0a) + 1;
  const items: TranscriptItem[] = [];
  for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }

    const latch = atisLatch.safeParse(value).data;
    if (latch) {
      items.push({ kind: 'latch', atis: (latch.atis ?? '').trim(), at: parseTime(latch.timestamp) });
      continue;
    }

    const req = apiRequest.safeParse(value).data;
    if (req) {
      items.push({
        kind: 'request',
        at: parseTime(req.timestamp),
        model: req.params?.model ?? null,
        effort: req.params?.output_config?.effort ?? null,
      });
      continue;
    }

    const reply = assistant.safeParse(value).data;
    if (reply && !reply.isSidechain) {
      const model = reply.message.model && reply.message.model !== '<synthetic>' ? reply.message.model : null;
      items.push({ kind: 'assistant', id: reply.message.id, at: parseTime(reply.timestamp), model });
    }
  }
  return { consumed: end, items };
}

const slotDataSchema = z.object({
  atis: z.string().optional(),
  experimentKey: z.string().optional(),
});

const claudeConfigSchema = z.object({
  clientDataCache: z.object({ data: slotDataSchema.optional(), atis: z.string().optional(), experimentKey: z.string().optional() }).optional(),
  clientDataCacheSlots: z.record(z.string(), z.object({
    model: z.string().nullable().optional(),
    data: slotDataSchema.optional(),
  })).optional(),
});

/**
 * Extract only non-empty `atis` and `experimentKey` pairs from Claude Code's
 * cached client data slots. Ignores all other fields in `.claude.json`.
 */
export function extractSlotExperiments(rawJson: string): SlotExperiment[] {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return []; }
  const config = claudeConfigSchema.safeParse(parsed).data;
  if (!config) return [];

  const found = new Map<string, SlotExperiment>();
  const record = (atisRaw: string | undefined, keyRaw: string | undefined, modelRaw: string | null | undefined) => {
    const atis = (atisRaw ?? '').trim();
    if (!atis) return;
    const experimentKey = keyRaw?.trim() || null;
    const model = modelRaw?.trim() || null;
    const existing = found.get(atis);
    if (!existing) {
      found.set(atis, { atis, experimentKey, model });
    } else if (!existing.experimentKey && experimentKey) {
      found.set(atis, { ...existing, experimentKey });
    }
  };

  if (config.clientDataCache) {
    record(
      config.clientDataCache.data?.atis ?? config.clientDataCache.atis,
      config.clientDataCache.data?.experimentKey ?? config.clientDataCache.experimentKey,
      null,
    );
  }
  if (config.clientDataCacheSlots) {
    for (const slot of Object.values(config.clientDataCacheSlots)) {
      record(slot.data?.atis, slot.data?.experimentKey, slot.model);
    }
  }
  return [...found.values()];
}
