import { useRef, useState } from 'react';
import {
  Markdown,
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_copyToClipboard as copyToClipboard,
  useBbNavigate,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadInfoProps,
  type PluginMessageDirectiveProps,
  type PluginPendingInteractionProps,
} from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import { BotAvatar } from './BotAvatar.tsx';
import { ExecutorPicker } from './ExecutorPicker.tsx';
import {
  formatNextConsequence,
  formatRelativeTime,
  useBotCard,
  useBotDraft,
  useBotsBootstrap,
  useLinkedBots,
  useNow,
} from './useBotsState.ts';

/* -------------------------- ::bot-card directive -------------------------- */

export function BotCardDirective({ attributes, source }: PluginMessageDirectiveProps) {
  const id = attributes.id?.trim() ?? '';
  if (!id) return <code>{source}</code>;
  return <LoadedBotCard botId={id} />;
}

function LoadedBotCard({ botId }: { botId: string }) {
  const navigate = useBbNavigate();
  const nowMs = useNow();
  const { card, error, refresh } = useBotCard(botId);
  const { data: bootstrap } = useBotsBootstrap();
  const [execOpen, setExecOpen] = useState(false);
  const fixBtnRef = useRef<HTMLButtonElement>(null);

  if (error) {
    return (
      <p className="bots-surface bots-card bots-card-note" role="alert">
        Could not load bot status.
      </p>
    );
  }
  if (card === undefined) {
    return <p className="bots-surface bots-card bots-card-note">Loading bot…</p>;
  }
  if (card === null) {
    return <p className="bots-surface bots-card bots-card-note">This bot no longer exists.</p>;
  }

  const isBlocked = card.status === 'blocked' || card.blocker !== null;
  const statusLine = isBlocked
    ? (card.blocker?.summary || 'Needs access')
    : card.status === 'checking'
      ? 'Verifying sources…'
      : card.statusSummary || card.scheduleLabel || 'Watching';

  return (
    <section
      className="bots-surface bots-card"
      aria-label={`Bot: ${card.name}`}
      data-testid="bots-card-directive"
      data-blocked={isBlocked ? 'true' : undefined}
    >
      <div className="bots-card-head">
        <BotAvatar
          botId={card.id}
          status={card.status}
          needsYou={card.needsYou}
          isRunning={card.status === 'checking'}
          size="sm"
        />
        <span className="bots-card-title">{card.name}</span>
        <span className="bots-card-status" data-tone={isBlocked ? 'warn' : undefined}>
          {isBlocked ? 'Needs access' : card.status === 'checking' ? 'Checking' : card.status}
        </span>
      </div>

      <p className="bots-card-summary">{statusLine}</p>

      {(card.executorConnectionName || card.readOnlyNote) && (
        <p className="bots-meta bots-card-meta">
          {[card.executorConnectionName, card.readOnlyNote].filter(Boolean).join(' · ')}
        </p>
      )}

      <footer className="bots-card-foot">
        <span className="bots-meta">
          {card.lastCheckedAt
            ? `Checked ${formatRelativeTime(card.lastCheckedAt, nowMs)}`
            : card.scheduleLabel}
        </span>
        <div className="bots-card-actions">
          {isBlocked && (
            <button
              ref={fixBtnRef}
              type="button"
              className="bots-btn bots-btn-warn"
              onClick={() => setExecOpen(true)}
            >
              Fix account
            </button>
          )}
          <button
            type="button"
            className="bots-inline-link"
            onClick={() => navigate.toPluginPanel('bots', { subPath: card.id })}
          >
            Open bot
            <Icon name="ArrowRight" className="bots-btn-icon" aria-hidden="true" />
          </button>
        </div>
      </footer>

      {execOpen && (
        <ExecutorPicker
          botId={card.id}
          currentChoice={card.executorChoice}
          connections={bootstrap?.executorConnections ?? []}
          available={bootstrap?.executorAvailable ?? false}
          trigger={() => fixBtnRef.current}
          anchor={fixBtnRef.current?.getBoundingClientRect() ?? null}
          onClose={() => setExecOpen(false)}
          onUpdated={refresh}
        />
      )}
    </section>
  );
}

/* -------------------------- ::bot-draft directive ------------------------- */

export function BotDraftDirective({ attributes, source }: PluginMessageDirectiveProps) {
  const id = attributes.id?.trim() ?? '';
  if (!id) return <code>{source}</code>;
  return <LoadedBotDraft draftId={id} />;
}

function LoadedBotDraft({ draftId }: { draftId: string }) {
  const navigate = useBbNavigate();
  const { draft, error } = useBotDraft(draftId);
  const [copied, setCopied] = useState(false);

  if (error) {
    return (
      <p className="bots-surface bots-card bots-card-note" role="alert">
        Could not load draft.
      </p>
    );
  }
  if (draft === undefined) {
    return <p className="bots-surface bots-card bots-card-note">Loading draft…</p>;
  }
  if (draft === null) {
    return <p className="bots-surface bots-card bots-card-note">Draft unavailable.</p>;
  }

  async function handleCopy() {
    const ok = await copyToClipboard({ text: draft!.body });
    if (ok) {
      setCopied(true);
      toast.success('Draft copied');
    } else {
      toast.error('Could not copy draft');
    }
  }

  return (
    <section
      className="bots-surface bots-draft-card"
      aria-label={`Draft: ${draft.title}`}
      data-testid="bots-draft-directive"
    >
      <header className="bots-draft-head">
        <span className="bots-draft-title">{draft.title}</span>
        <span className="bots-meta">Draft · you send it</span>
      </header>
      <div className="bots-draft-body">
        <Markdown content={draft.body} className="bots-markdown" />
      </div>
      <div className="bots-draft-actions">
        <button type="button" className="bots-btn bots-btn-primary" onClick={() => void handleCopy()}>
          <Icon name="Copy" className="bots-btn-icon" aria-hidden="true" />
          {copied ? 'Copied' : 'Copy draft'}
        </button>
        {draft.link && (
          <button type="button" className="bots-btn" onClick={() => navigate.openUrl(draft.link!)}>
            <Icon name="ExternalLink" className="bots-btn-icon" aria-hidden="true" />
            Open link
          </button>
        )}
      </div>
    </section>
  );
}

/* --------------------- Origin thread Info tab section --------------------- */

export function LinkedBotsInfoSection({ threadId }: ExperimentalThreadInfoProps) {
  const navigate = useBbNavigate();
  const { data } = useLinkedBots(threadId);
  const bots = data?.bots ?? [];
  if (bots.length === 0) return null;

  return (
    <InfoSection label="Bots" count={bots.length}>
      <InfoList
        items={bots}
        getKey={bot => bot.id}
        limit={5}
        renderItem={bot => {
          const consequence = formatNextConsequence(bot);
          return (
            <InfoListRow
              leading={
                <BotAvatar
                  botId={bot.id}
                  status={bot.status}
                  needsYou={bot.needsYou}
                  isRunning={bot.isRunning}
                  size="sm"
                />
              }
              name={bot.name}
              context={consequence.text}
              onSelect={() => navigate.toPluginPanel('bots', { subPath: bot.id })}
            />
          );
        }}
      />
    </InfoSection>
  );
}

/* --------------- Origin thread exception-only context segment ------------- */

export function useLinkedBotsContextVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput): boolean {
  const { data } = useLinkedBots(threadId);
  return (data?.needsYouCount ?? 0) > 0;
}

export function LinkedBotsContextSummary(props: ExperimentalThreadContextSegmentProps) {
  const { data } = useLinkedBots(props.threadId);
  const needing = (data?.bots ?? []).filter(bot => bot.needsYou || bot.status === 'blocked');
  if (needing.length === 0) return null;

  const first = needing[0]!;
  const label =
    needing.length === 1
      ? `${first.name} · needs you`
      : `${needing.length} bots need you`;

  return (
    <button
      type="button"
      className="bots-surface bots-context-summary"
      onClick={() => props.onToggle()}
    >
      <BotAvatar
        botId={first.id}
        status={first.status}
        needsYou={true}
        size="sm"
      />
      <span>{label}</span>
    </button>
  );
}

export function LinkedBotsContextDetails({
  threadId,
  isExpanded,
}: ExperimentalThreadContextSegmentProps) {
  const navigate = useBbNavigate();
  const { data } = useLinkedBots(threadId);
  if (!isExpanded) return null;

  const needing = (data?.bots ?? []).filter(bot => bot.needsYou || bot.status === 'blocked');
  if (needing.length === 0) return null;

  return (
    <ul className="bots-surface bots-context-details" aria-label="Linked bots needing attention">
      {needing.map(bot => {
        const consequence = formatNextConsequence(bot);
        return (
          <li key={bot.id} className="bots-context-row">
            <BotAvatar botId={bot.id} status={bot.status} needsYou={true} size="sm" />
            <span className="bots-context-name">{bot.name}</span>
            <span className="bots-context-reason">{consequence.text}</span>
            <button
              type="button"
              className="bots-inline-link"
              onClick={() => navigate.toPluginPanel('bots', { subPath: bot.id })}
            >
              Open bot
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* --------------- Pending interaction: cross-account Executor confirm ------ */

export function ConfirmExecutorInteraction(props: PluginPendingInteractionProps) {
  const { interaction } = props;
  const [busy, setBusy] = useState<'approve' | 'decline' | null>(null);
  const payload =
    interaction.payload && typeof interaction.payload === 'object' && !Array.isArray(interaction.payload)
      ? (interaction.payload as Record<string, unknown>)
      : {};
  const botName = typeof payload['botName'] === 'string' ? payload['botName'] : 'this bot';
  const targetName =
    typeof payload['targetConnectionName'] === 'string'
      ? payload['targetConnectionName']
      : 'the requested Executor account';
  const currentName =
    typeof payload['currentConnectionName'] === 'string' ? payload['currentConnectionName'] : null;
  const callerName =
    typeof payload['callerConnectionName'] === 'string' ? payload['callerConnectionName'] : null;

  async function handleApprove() {
    if (busy !== null) return;
    setBusy('approve');
    try {
      await props.submit({ approved: true });
    } finally {
      setBusy(null);
    }
  }

  async function handleDecline() {
    if (busy !== null) return;
    setBusy('decline');
    try {
      await props.submit({ approved: false });
    } catch {
      await props.cancel();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      className="bots-surface bots-decision-card"
      aria-label={interaction.title}
      data-testid="bots-confirm-executor-interaction"
    >
      <header className="bots-decision-head">
        <span className="bots-decision-kicker">Executor account change</span>
        <span className="bots-decision-title">{interaction.title}</span>
      </header>
      <p className="bots-decision-context">
        Bind <strong>{botName}</strong> to Executor account <strong>{targetName}</strong>
        {currentName ? ` (currently ${currentName})` : ''}
        {callerName && callerName !== targetName ? `. This thread uses ${callerName}.` : '.'}
      </p>
      <div className="bots-decision-actions">
        <button
          type="button"
          className="bots-btn bots-btn-primary"
          disabled={busy !== null}
          onClick={() => void handleApprove()}
        >
          {busy === 'approve' ? 'Binding…' : `Use ${targetName}`}
        </button>
        <button
          type="button"
          className="bots-btn bots-btn-ghost"
          disabled={busy !== null}
          onClick={() => void handleDecline()}
        >
          Decline
        </button>
      </div>
    </section>
  );
}
