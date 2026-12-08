import type { CSSProperties } from 'react';
import type { BotSummaryView } from '../../contracts.ts';

export type BotAvatarSize = 'sm' | 'md' | 'lg';

export interface BotAvatarProps {
  botId: string;
  seed?: string;
  status?: BotSummaryView['status'];
  needsYou?: boolean;
  isRunning?: boolean;
  size?: BotAvatarSize;
  className?: string;
  label?: string;
}

const SIZE_PX: Record<BotAvatarSize, number> = {
  sm: 20,
  md: 28,
  lg: 32,
};

// 8 harmonious perceptual OKLCH hues that adapt cleanly in both light and dark BB themes
const PALETTE_HUES = [255, 195, 155, 310, 35, 225, 285, 175] as const;

type SilhouetteKind =
  | 'bobble'
  | 'twin-antennae'
  | 'round-ears'
  | 'sprout'
  | 'headset'
  | 'halo'
  | 'side-bolts'
  | 'cat-ears';

const SILHOUETTES: readonly SilhouetteKind[] = [
  'bobble',
  'twin-antennae',
  'round-ears',
  'sprout',
  'headset',
  'halo',
  'side-bolts',
  'cat-ears',
];

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function resolveExpression(
  status: BotSummaryView['status'] | undefined,
  needsYou: boolean | undefined,
  isRunning: boolean | undefined,
): 'alert' | 'checking' | 'paused' | 'done' | 'watching' {
  if (status === 'blocked' || needsYou) return 'alert';
  if (status === 'checking' || isRunning) return 'checking';
  if (status === 'paused' || status === 'archived') return 'paused';
  if (status === 'done') return 'done';
  return 'watching';
}

export function BotAvatar({
  botId,
  seed,
  status = 'watching',
  needsYou = false,
  isRunning = false,
  size = 'md',
  className,
  label,
}: BotAvatarProps) {
  const hash = hashSeed(seed ? `${botId}:${seed}` : botId);
  const hue = PALETTE_HUES[hash % PALETTE_HUES.length]!;
  const silhouette = SILHOUETTES[(hash >>> 4) % SILHOUETTES.length]!;
  const hasBlush = ((hash >>> 8) & 1) === 1;
  const roundBody = ((hash >>> 9) & 1) === 1;
  const px = SIZE_PX[size];
  const expression = resolveExpression(status, needsYou, isRunning);

  const style = {
    '--bots-avatar-hue': String(hue),
    width: `${px}px`,
    height: `${px}px`,
  } as CSSProperties;

  return (
    <span
      className={className ? `bots-avatar ${className}` : 'bots-avatar'}
      data-size={size}
      data-state={expression}
      data-silhouette={silhouette}
      style={style}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg
        viewBox="0 0 32 32"
        width={px}
        height={px}
        fill="none"
        className="bots-avatar-svg"
        focusable="false"
      >
        {/* Soft tinted rounded disc */}
        <rect
          x="1"
          y="1"
          width="30"
          height="30"
          rx="10"
          className="bots-avatar-disc"
        />

        {/* Silhouette accessory */}
        {silhouette === 'bobble' && (
          <g className="bots-avatar-accent">
            <line x1="16" y1="9.5" x2="16" y2="6.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="16" cy="5.2" r="1.9" fill="currentColor" />
          </g>
        )}

        {silhouette === 'twin-antennae' && (
          <g className="bots-avatar-accent">
            <line x1="12.5" y1="10" x2="10.5" y2="6.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="10.2" cy="5.6" r="1.4" fill="currentColor" />
            <line x1="19.5" y1="10" x2="21.5" y2="6.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="21.8" cy="5.6" r="1.4" fill="currentColor" />
          </g>
        )}

        {silhouette === 'round-ears' && (
          <g className="bots-avatar-accent">
            <circle cx="9.6" cy="10.2" r="3" fill="currentColor" />
            <circle cx="22.4" cy="10.2" r="3" fill="currentColor" />
          </g>
        )}

        {silhouette === 'cat-ears' && (
          <g className="bots-avatar-accent">
            <path d="M8.4 13.4 L9.8 7.4 L14 10.6 Z" fill="currentColor" strokeLinejoin="round" />
            <path d="M23.6 13.4 L22.2 7.4 L18 10.6 Z" fill="currentColor" strokeLinejoin="round" />
          </g>
        )}

        {silhouette === 'sprout' && (
          <g className="bots-avatar-accent">
            <path d="M16 10.2 C16 7.8 16.5 6.4 16.5 6.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <path d="M16 7.8 C13.2 7.8 11.8 6.4 12.2 4.8 C14 4.6 15.6 5.8 16 7.8 Z" fill="currentColor" />
            <path d="M16.2 7.4 C18.8 7.4 20.4 6.1 20 4.6 C18.2 4.4 16.7 5.6 16.2 7.4 Z" fill="currentColor" />
          </g>
        )}

        {silhouette === 'headset' && (
          <g className="bots-avatar-accent">
            <path d="M7.5 16.5 C7.5 9.8 11.3 6.8 16 6.8 C20.7 6.8 24.5 9.8 24.5 16.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            <rect x="5.4" y="14.5" width="2.8" height="5.4" rx="1.4" fill="currentColor" />
            <rect x="23.8" y="14.5" width="2.8" height="5.4" rx="1.4" fill="currentColor" />
          </g>
        )}

        {silhouette === 'halo' && (
          <g className="bots-avatar-accent">
            <ellipse cx="16" cy="6.2" rx="5.2" ry="1.6" stroke="currentColor" strokeWidth="1.5" />
          </g>
        )}

        {silhouette === 'side-bolts' && (
          <g className="bots-avatar-accent">
            <rect x="5.5" y="15.2" width="2.8" height="3.6" rx="1.2" fill="currentColor" />
            <rect x="23.7" y="15.2" width="2.8" height="3.6" rx="1.2" fill="currentColor" />
          </g>
        )}

        {/* Friendly bot head */}
        <rect
          x="7.6"
          y="9.8"
          width="16.8"
          height="14.6"
          rx={roundBody ? '7.2' : '5.2'}
          className="bots-avatar-head"
        />

        {/* Subtle inner visor / face screen */}
        <rect
          x="9.8"
          y="12.2"
          width="12.4"
          height="9.4"
          rx={roundBody ? '4.4' : '3.4'}
          className="bots-avatar-face"
        />

        {/* Optional rosy blush */}
        {hasBlush && expression !== 'alert' && (
          <g className="bots-avatar-blush">
            <circle cx="11.4" cy="18.9" r="1.15" />
            <circle cx="20.6" cy="18.9" r="1.15" />
          </g>
        )}

        {/* Expression eyes + mouth */}
        {expression === 'watching' && (
          <g className="bots-avatar-ink">
            <circle cx="13.2" cy="16.2" r="1.45" fill="currentColor" />
            <circle cx="18.8" cy="16.2" r="1.45" fill="currentColor" />
            <path d="M14.3 19.2 Q16 20.4 17.7 19.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </g>
        )}

        {expression === 'checking' && (
          <g className="bots-avatar-ink bots-avatar-eyes-checking">
            <circle cx="13.8" cy="15.8" r="1.45" fill="currentColor" />
            <circle cx="19.3" cy="15.8" r="1.45" fill="currentColor" />
            <circle cx="16" cy="19.3" r="0.95" fill="currentColor" />
          </g>
        )}

        {expression === 'alert' && (
          <g className="bots-avatar-ink">
            <circle cx="13.2" cy="16.1" r="1.7" fill="currentColor" />
            <circle cx="18.8" cy="16.1" r="1.7" fill="currentColor" />
            <path d="M14.5 19.6 L17.5 19.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </g>
        )}

        {expression === 'paused' && (
          <g className="bots-avatar-ink">
            <path d="M11.6 16.4 Q13.2 17.9 14.8 16.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            <path d="M17.2 16.4 Q18.8 17.9 20.4 16.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            <path d="M15 19.4 L17 19.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          </g>
        )}

        {expression === 'done' && (
          <g className="bots-avatar-ink">
            <path d="M11.6 16.8 Q13.2 15.1 14.8 16.8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            <path d="M17.2 16.8 Q18.8 15.1 20.4 16.8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            <path d="M14.2 19.1 Q16 20.6 17.8 19.1" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            {/* Tiny completion sparkle */}
            <path
              d="M25.6 5.2 L26.2 6.8 L27.8 7.4 L26.2 8 L25.6 9.6 L25 8 L23.4 7.4 L25 6.8 Z"
              className="bots-avatar-sparkle"
            />
          </g>
        )}
      </svg>

      {expression === 'alert' && (
        <span className="bots-avatar-badge" aria-hidden="true" />
      )}
    </span>
  );
}
