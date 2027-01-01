/** A silent preview once a mouse rests on a clip. Leaving puts the clip back as it was. */
export type PreviewPhase = 'idle' | 'arming' | 'playing';
export interface HoverPreview {
  /** The pointer moved, so the rest starts again. */
  move(): void;
  /** The user took the clip over, so leaving must not stop it. */
  keep(): void;
  leave(): void;
}

export const hoverRestMs = 300;

/** A tenth in skips fades and title cards. Clips under 3 s start at the start. */
export function posterTime(duration: number): number {
  return Number.isFinite(duration) && duration >= 3 ? Math.min(30, duration * 0.1) : 0;
}

export function previewOnRest(video: HTMLVideoElement, onPhase?: (phase: PreviewPhase) => void): HoverPreview {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let before: { muted: boolean; time: number } | null = null;
  const arm = () => { timer = setTimeout(start, hoverRestMs); };
  const start = () => {
    timer = undefined;
    if (!video.paused) return;
    before = { muted: video.muted, time: video.currentTime };
    video.muted = true;
    if (video.currentTime < 0.05) video.currentTime = posterTime(video.duration);
    onPhase?.('playing');
    void video.play().catch(() => { /* The poster stays. */ });
  };
  onPhase?.('arming');
  arm();
  return {
    move() {
      if (timer === undefined) return;
      clearTimeout(timer);
      arm();
    },
    keep() {
      clearTimeout(timer);
      timer = undefined;
      before = null;
    },
    leave() {
      clearTimeout(timer);
      timer = undefined;
      if (before) {
        video.pause();
        video.muted = before.muted;
        video.currentTime = before.time;
        before = null;
      }
      onPhase?.('idle');
    },
  };
}
