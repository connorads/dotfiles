import { z } from 'zod';
import type { WorkerThread } from './decide.ts';

export const policies = ['Always', 'Focused', 'Blurred', 'Off'] as const;
export const policy = z.enum(policies);
type Policy = z.infer<typeof policy>;
export const channel = 'worker-cue';
export const notice = z.object({
  cue: z.enum(['Done', 'SubagentDone', 'Question', 'Permission', 'Error']),
  threadId: z.string().min(1),
  title: z.string().max(120),
});
export type Notice = z.infer<typeof notice>;
export type Cue = Notice['cue'];

type Event =
  | { kind: 'idle'; thread: { parentThreadId: string | null; lifecycleOwnerThreadId: string | null } }
  | { kind: 'failed' }
  | { kind: 'pending'; payload: string };

export function cueFor(event: Event): Cue | null {
  switch (event.kind) {
    case 'idle':
      return event.thread.parentThreadId || event.thread.lifecycleOwnerThreadId ? 'SubagentDone' : 'Done';
    case 'failed': return 'Error';
    case 'pending':
      if (event.payload === 'approval') return 'Permission';
      return ['user_question', 'request_answer', 'provider-pi/extension-ui'].includes(event.payload) ? 'Question' : null;
  }
}

export function canPublish(thread: WorkerThread) {
  return thread.visibility !== 'hidden' || Boolean(thread.lifecycleOwnerThreadId &&
    (thread.originPluginId === 'workflows' || thread.originPluginId === 'bb-codemode'));
}

export function route(
  settings: { visual: Policy; audio: Policy; workerCompletions?: boolean },
  focused: boolean, event?: Notice, current?: string | null,
) {
  const allows = (value: Policy) => value === 'Always' || value === (focused ? 'Focused' : 'Blurred');
  const watching = focused && event && event.threadId === current;
  const muted = event?.cue === 'SubagentDone' && !settings.workerCompletions;
  return { visual: allows(settings.visual) && !watching && !muted, audio: allows(settings.audio) };
}

const patterns = {
  Done: [540, 810],
  SubagentDone: [650],
  Question: [480, 720, 960],
  Permission: [840, 840],
  Error: [390, 285, 180],
} satisfies Record<Cue, number[]>;

// AudioContext time in seconds. Coalesce completions and give prompts priority.
export function schedule(cue: Cue, now: number, busyUntil: number) {
  const completion = cue === 'Done' || cue === 'SubagentDone';
  if (completion && now < busyUntil) return [];
  const first = Math.max(now, busyUntil);
  if (first - now > 0.6) return [];
  return patterns[cue].map((hz, index) => {
    const start = first + index * 0.14;
    return { hz, start, end: start + (cue === 'SubagentDone' ? 0.075 : 0.12) };
  });
}
