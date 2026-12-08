import { useEffect, useRef, useState } from 'react';

type ShimmerPhase = 'inactive' | 'active' | 'fading';
const FADE_MS = 220;

/**
 * Counter-translating GPU text shimmer with a 3-state fade-out lifecycle.
 * Animates compositor `translate` only - never `background-position`.
 */
export function ShimmerText({
  text,
  active,
  className,
}: {
  text: string;
  active: boolean;
  className?: string;
}) {
  const [phase, setPhase] = useState<ShimmerPhase>(active ? 'active' : 'inactive');

  useEffect(() => {
    if (active) {
      setPhase('active');
      return;
    }
    if (phase !== 'active') return;
    setPhase('fading');
    const timer = setTimeout(() => setPhase('inactive'), FADE_MS);
    return () => clearTimeout(timer);
  }, [active, phase]);

  return (
    <span
      className={className ? `bots-shimmer ${className}` : 'bots-shimmer'}
      data-active={phase === 'active' ? 'true' : 'false'}
      data-run={phase !== 'inactive' ? 'true' : 'false'}
    >
      <span className="bots-shimmer-base">{text}</span>
      <span className="bots-shimmer-layer" aria-hidden="true">
        <span className="bots-shimmer-text">{text}</span>
        <span className="bots-shimmer-sweep">
          <span className="bots-shimmer-sweep-text">{text}</span>
        </span>
      </span>
    </span>
  );
}

/**
 * Phase-locked 6px working pulse dot (pins animation startTime to 0 so all
 * active bots pulse in lockstep).
 */
export function PhasePulseDot({
  tone,
}: {
  tone: 'warn' | 'danger' | 'running';
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (tone !== 'running') return;
    const frame = requestAnimationFrame(() => {
      for (const animation of ref.current?.getAnimations?.({ subtree: true }) ?? []) {
        animation.startTime = 0;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [tone]);

  return (
    <span
      ref={ref}
      className="bots-dot"
      data-dot={tone}
      aria-hidden="true"
    >
      {tone === 'running' && <span className="bots-dot-ring" />}
      <span className="bots-dot-core" />
    </span>
  );
}
