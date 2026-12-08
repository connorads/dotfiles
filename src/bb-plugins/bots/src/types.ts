export type BotStatus = 'checking' | 'watching' | 'blocked' | 'paused' | 'done' | 'archived';

export type BotVisibility = 'hidden' | 'visible';

export type BotPermissionMode = 'accept-edits' | 'auto' | 'full';

export type ExecutorThreadChoice =
  | { kind: 'default' }
  | { kind: 'connection'; id: string }
  | { kind: 'off' };

export interface BotWakeup {
  id: string;
  at: number;
  label: string;
}

export type BotBlockerFix = 'switch_account' | 'sign_in' | 'recheck' | 'open_chat';

export interface BotBlocker {
  code: string;
  summary: string;
  missing?: string[];
  fix: BotBlockerFix;
}

export interface BotDeferredPush {
  title: string;
  body: string;
  urgent: boolean;
  deliverAfter: number;
}

export type BotRunTrigger = 'schedule' | 'manual' | 'catchup' | 'wakeup' | 'retry';

export type BotRunKind = 'llm_turn' | 'precheck';

export type BotRunStatus = 'running' | 'done' | 'nothing_to_do' | 'failed' | 'ran' | 'skipped_busy';

export type NotificationChannel = 'bb';

export interface BotRecord {
  id: string;
  name: string;
  status: BotStatus;
  threadId: string | null;
  threadGeneration: number;
  projectId: string;
  originThreadId: string | null;
  originProjectId: string | null;
  environmentJson: string;
  providerId: string;
  executorChoiceJson: string;
  agreement: string;
  stateJson: string;
  statusSummary: string | null;
  cron: string | null;
  timezone: string;
  activeHoursStart: string | null;
  activeHoursEnd: string | null;
  wakeupsJson: string;
  blockerJson: string | null;
  attentionSummary: string | null;
  attentionAt: number | null;
  deferredPushJson: string | null;
  pushEnabled: boolean;
  unreadRunCount: number;
  busyRetryCount: number;
  nextRunAt: number | null;
  lastCheckedAt: number | null;
  lastAttemptAt: number | null;
  snoozedUntil: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotThreadRecord {
  threadId: string;
  botId: string;
  generation: number;
  providerId: string;
  createdAt: number;
  retiredAt: number | null;
}

export interface BotDraftRecord {
  id: string;
  botId: string;
  title: string;
  body: string;
  link: string | null;
  createdAt: number;
}

export interface BotRunRecord {
  id: string;
  botId: string;
  trigger: BotRunTrigger;
  kind: BotRunKind;
  status: BotRunStatus;
  summary: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface NotificationSettings {
  bbPushEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  quietHoursTimezone: string;
}

export interface NotificationEvent {
  botId: string;
  botName: string;
  threadId: string | null;
  title: string;
  body: string;
  urgent?: boolean;
  dedupeKey?: string;
}

export interface NotificationChannelResult {
  channel: NotificationChannel;
  status: 'sent' | 'skipped' | 'failed';
  detail: string;
}

export interface NotificationPolicyResult {
  allowed: boolean;
  reason: string | null;
  deferredUntil: number | null;
}

export interface NotificationDispatchResult {
  policy: NotificationPolicyResult;
  delivered: NotificationChannel[];
  suppressedReason?: string;
  deferredUntil?: number | null;
  results: NotificationChannelResult[];
}

export interface NotificationStatus {
  bbPushEnabled: boolean;
  quietHoursSummary: string | null;
}

export interface SqlStatement {
  run(...params: unknown[]): { changes?: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface Sql {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
}
