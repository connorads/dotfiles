import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type NewThreadRequest,
} from '@get-bb/plugin-sdk/app';
import type {
  BotCardView,
  BotDetailView,
  BotDraftView,
  BotRunView,
  BotSummaryView,
  BotThreadView,
  ExecutorConnectionView,
  NotificationStatusView,
  rpcContract,
} from '../../contracts.ts';
import { BOTS_CHANGED_CHANNEL, PROVISIONAL_BOT_NAME } from '../constants.ts';

export interface BootstrapSnapshot {
  bots: BotSummaryView[];
  needsYouCount: number;
  executorAvailable: boolean;
  executorConnections: ExecutorConnectionView[];
  notifications: NotificationStatusView;
  defaultTimezone: string;
}

export interface BotDetailSnapshot {
  bot: BotDetailView;
  runs: BotRunView[];
  threads: BotThreadView[];
  threadStatus: string | null;
  model: string | null;
  reasoningLevel: string | null;
}

export interface LinkedBotsSnapshot {
  bots: BotSummaryView[];
  needsYouCount: number;
}

export function parseBotId(subPath: string): string | null {
  const pathOnly = subPath.split(/[?#]/u)[0] ?? '';
  const firstSegment = pathOnly
    .split('/')
    .map(segment => segment.trim())
    .find(segment => segment.length > 0);
  if (!firstSegment) return null;
  try {
    const decoded = decodeURIComponent(firstSegment).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return firstSegment;
  }
}

export function isProvisionalSetup(bot: Pick<BotSummaryView, 'isRunning' | 'name' | 'lastCheckedAt' | 'status'>): boolean {
  return (bot.isRunning || bot.status === 'checking') && bot.name === PROVISIONAL_BOT_NAME && bot.lastCheckedAt === null;
}

export function formatRelativeTime(timestampMs: number | null, nowMs = Date.now()): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return '';
  const diffMs = Math.max(0, nowMs - timestampMs);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d`;
  try {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(
      new Date(timestampMs),
    );
  } catch {
    return `${diffDays}d`;
  }
}

export function formatShortWakeupTime(atMs: number, timezone?: string): string {
  try {
    const date = new Date(atMs);
    const day = new Intl.DateTimeFormat('en-GB', {
      weekday: 'short',
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(date);
    const time = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(date);
    return `${day} ${time}`;
  } catch {
    return new Date(atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}

export function formatUnifiedSchedule(
  bot: Pick<BotSummaryView, 'scheduleLabel' | 'wakeups' | 'timezone' | 'status'>,
): string {
  const label = bot.scheduleLabel?.trim();
  if (label && label !== 'Manual') {
    return label;
  }
  const upcoming = [...bot.wakeups]
    .filter(w => Number.isFinite(w.at))
    .sort((a, b) => a.at - b.at)[0];
  if (upcoming) {
    const when = formatShortWakeupTime(upcoming.at, bot.timezone);
    const prefix = upcoming.label.trim();
    return prefix ? `${prefix} ${when}` : `Next ${when}`;
  }
  if (bot.status === 'paused') return 'Paused';
  if (bot.status === 'done') return 'Done';
  return 'Manual';
}

export function formatNextConsequence(
  bot: Pick<
    BotSummaryView,
    | 'status'
    | 'blocker'
    | 'needsYou'
    | 'attentionSummary'
    | 'attentionAt'
    | 'hasPendingInteraction'
    | 'lastRunStatus'
    | 'isRunning'
    | 'name'
    | 'lastCheckedAt'
    | 'wakeups'
    | 'timezone'
    | 'statusSummary'
    | 'scheduleLabel'
  >,
): { text: string; tone: 'muted' | 'warn' | 'danger' | 'shimmer' } {
  if (bot.status === 'blocked' || bot.blocker) {
    return {
      text: bot.blocker?.summary?.trim() || 'Needs access',
      tone: 'warn',
    };
  }
  if (bot.attentionAt !== null) {
    const text = bot.attentionSummary?.trim() || 'Needs attention';
    return {
      text,
      tone: text === 'Last check failed' ? 'danger' : 'warn',
    };
  }
  if (bot.hasPendingInteraction) {
    return { text: 'Waiting for your reply', tone: 'warn' };
  }
  if (bot.needsYou) {
    return { text: 'Needs attention', tone: 'warn' };
  }
  if (bot.isRunning || bot.status === 'checking') {
    return {
      text: isProvisionalSetup(bot) ? 'Setting up…' : 'Checking…',
      tone: 'shimmer',
    };
  }
  if (bot.status === 'paused') return { text: 'Paused', tone: 'muted' };
  if (bot.status === 'done') return { text: 'Done', tone: 'muted' };

  const upcoming = [...bot.wakeups]
    .filter(w => Number.isFinite(w.at))
    .sort((a, b) => a.at - b.at)[0];
  if (upcoming) {
    const day = (() => {
      try {
        return new Intl.DateTimeFormat('en-GB', {
          weekday: 'short',
          ...(bot.timezone ? { timeZone: bot.timezone } : {}),
        }).format(new Date(upcoming.at));
      } catch {
        return '';
      }
    })();
    const label = upcoming.label.trim();
    if (label && day) return { text: `${label} ${day}`, tone: 'muted' };
    if (label) return { text: label, tone: 'muted' };
  }

  if (bot.statusSummary && bot.statusSummary.trim().length > 0) {
    return { text: bot.statusSummary.trim(), tone: 'muted' };
  }
  if (bot.scheduleLabel && bot.scheduleLabel !== 'Manual') {
    return { text: bot.scheduleLabel, tone: 'muted' };
  }
  return { text: 'Watching', tone: 'muted' };
}

export function formatDuration(startedAt: number, finishedAt: number | null): string {
  if (finishedAt === null) return 'running';
  const ms = Math.max(0, finishedAt - startedAt);
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function extractPromptAndOrigin(input: NewThreadRequest['input']): {
  initialPrompt: string;
  originThreadId: string | null;
} {
  const parts: string[] = [];
  let originThreadId: string | null = null;
  for (const item of input) {
    if (item.type !== 'text') continue;
    if (item.text.trim().length > 0) {
      parts.push(item.text);
    }
    if (!originThreadId && Array.isArray(item.mentions)) {
      for (const mention of item.mentions) {
        if (mention.resource.kind === 'thread' && mention.resource.threadId) {
          originThreadId = mention.resource.threadId;
          break;
        }
      }
    }
  }
  return {
    initialPrompt: parts.join('\n').trim(),
    originThreadId,
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return typeof err === 'string' && err.trim().length > 0 ? err : 'Request failed.';
}

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useBotsBootstrap() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<BootstrapSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const next = await rpc.call('bootstrap', null);
      if (seq !== seqRef.current) return;
      setData(next);
      setError(null);
      setLoading(false);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(err));
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(BOTS_CHANGED_CHANNEL, () => {
    void refresh();
  });

  const connState = useRealtimeConnectionState();
  const prevConnRef = useRef(connState);
  useEffect(() => {
    if (connState === 'connected' && prevConnRef.current !== 'connected') {
      void refresh();
    }
    prevConnRef.current = connState;
  }, [connState, refresh]);

  return { data, loading, error, refresh };
}

export function useBotDetail(botId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<BotDetailSnapshot | null>(null);
  const [loading, setLoading] = useState(botId !== null);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!botId) {
      seqRef.current += 1;
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const next = await rpc.call('getBot', { botId });
      if (seq !== seqRef.current) return;
      setData(next);
      setError(null);
      setLoading(false);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(err));
      setLoading(false);
    }
  }, [botId, rpc]);

  useEffect(() => {
    if (!botId) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    void refresh();
  }, [botId, refresh]);

  useRealtime(BOTS_CHANGED_CHANNEL, payload => {
    if (!botId) return;
    if (
      payload &&
      typeof payload === 'object' &&
      'botId' in payload &&
      typeof (payload as { botId?: unknown }).botId === 'string' &&
      (payload as { botId: string }).botId !== botId
    ) {
      return;
    }
    void refresh();
  });

  const connState = useRealtimeConnectionState();
  const prevConnRef = useRef(connState);
  useEffect(() => {
    if (botId && connState === 'connected' && prevConnRef.current !== 'connected') {
      void refresh();
    }
    prevConnRef.current = connState;
  }, [botId, connState, refresh]);

  return { data, loading, error, refresh };
}

export function useBotCard(botId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [card, setCard] = useState<BotCardView | null | undefined>(botId ? undefined : null);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!botId) {
      setCard(null);
      setError(null);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const res = await rpc.call('getBotCard', { botId });
      if (seq !== seqRef.current) return;
      setCard(res.bot);
      setError(null);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(err));
    }
  }, [botId, rpc]);

  useEffect(() => {
    setCard(botId ? undefined : null);
    void refresh();
  }, [botId, refresh]);

  useRealtime(BOTS_CHANGED_CHANNEL, payload => {
    if (!botId) return;
    if (
      payload &&
      typeof payload === 'object' &&
      'botId' in payload &&
      typeof (payload as { botId?: unknown }).botId === 'string' &&
      (payload as { botId: string }).botId !== botId
    ) {
      return;
    }
    void refresh();
  });

  return { card, error, refresh };
}

export function useBotDraft(draftId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<BotDraftView | null | undefined>(draftId ? undefined : null);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!draftId) {
      setDraft(null);
      setError(null);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const res = await rpc.call('getBotDraft', { draftId });
      if (seq !== seqRef.current) return;
      setDraft(res.draft);
      setError(null);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(err));
    }
  }, [draftId, rpc]);

  useEffect(() => {
    setDraft(draftId ? undefined : null);
    void refresh();
  }, [draftId, refresh]);

  return { draft, error, refresh };
}

export function useLinkedBots(originThreadId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<LinkedBotsSnapshot | null>(null);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!originThreadId) {
      setData(null);
      return;
    }
    const seq = ++seqRef.current;
    try {
      const res = await rpc.call('listLinkedBots', { originThreadId });
      if (seq !== seqRef.current) return;
      setData(res);
    } catch {
      if (seq !== seqRef.current) return;
      setData({ bots: [], needsYouCount: 0 });
    }
  }, [originThreadId, rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime(BOTS_CHANGED_CHANNEL, () => {
    void refresh();
  });

  return { data, refresh };
}

export function useExecutorConnections() {
  const rpc = useRpc<typeof rpcContract>();
  const [available, setAvailable] = useState(false);
  const [connections, setConnections] = useState<ExecutorConnectionView[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const res = await rpc.call('listExecutorConnections', null);
      setAvailable(res.available);
      setConnections(res.connections);
    } catch {
      setAvailable(false);
      setConnections([]);
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { available, connections, loading, refresh };
}

/* ---------- Navigation & shortcut helpers (no overlay modal bus) ---------- */

let panelNavigator: ((subPath?: string) => void) | null = null;

export function registerBotsNavigator(fn: (subPath?: string) => void): () => void {
  panelNavigator = fn;
  return () => {
    if (panelNavigator === fn) {
      panelNavigator = null;
    }
  };
}

export function navigateToBotsPanel(subPath = '') {
  if (panelNavigator) {
    panelNavigator(subPath);
    return;
  }
  if (typeof window !== 'undefined') {
    const suffix = subPath ? `/${encodeURIComponent(subPath)}` : '';
    window.location.assign(`/plugins/bots/bots${suffix}`);
  }
}

type ExecutorPickerListener = (botId: string) => void;
const executorPickerListeners = new Set<ExecutorPickerListener>();

export function subscribeExecutorPicker(listener: ExecutorPickerListener): () => void {
  executorPickerListeners.add(listener);
  return () => {
    executorPickerListeners.delete(listener);
  };
}

export function openExecutorPickerForBot(botId: string) {
  for (const listener of executorPickerListeners) {
    listener(botId);
  }
}
