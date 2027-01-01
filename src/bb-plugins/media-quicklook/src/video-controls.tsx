import { useEffect, useReducer } from 'react';
import { formatTime } from './format.ts';
import { MutedIcon, PauseIcon, PlayIcon, SoundIcon } from './icons.tsx';

declare module 'react' {
  interface CSSProperties { [name: `--mq-${string}`]: string | number | undefined }
}

/** Play, sound, seek and time for a video that lives outside React. */
export function VideoControls({ video, onToggle }: { video: HTMLVideoElement | null; onToggle: () => void }) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!video) return;
    const events = ['play', 'pause', 'volumechange', 'durationchange', 'sought', 'timeupdate', 'ended'];
    events.forEach(name => video.addEventListener(name, redraw));
    // `timeupdate` comes four times a second, and the clock shows tenths.
    const timer = setInterval(() => { if (!video.paused) redraw(); }, 100);
    redraw();
    return () => {
      events.forEach(name => video.removeEventListener(name, redraw));
      clearInterval(timer);
    };
  }, [video]);
  const duration = video && Number.isFinite(video.duration) ? video.duration : 0;
  const time = video?.currentTime ?? 0;
  const paused = video?.paused ?? true;
  const muted = video?.muted ?? true;
  return <>
    <button type="button" disabled={!video} aria-label={paused ? 'Play' : 'Pause'} title={`${paused ? 'Play' : 'Pause'} (Space)`} onClick={onToggle}>{paused ? <PlayIcon /> : <PauseIcon />}</button>
    <button type="button" disabled={!video} aria-label={muted ? 'Unmute' : 'Mute'} title={`${muted ? 'Unmute' : 'Mute'} (M)`} onClick={() => { if (video) video.muted = !video.muted; }}>{muted ? <MutedIcon /> : <SoundIcon />}</button>
    <input type="range" className="mq-seek" aria-label="Seek" aria-valuetext={`${formatTime(time)} of ${formatTime(duration)}`} min={0} max={duration || 1} step={0.1}
      value={Math.min(time, duration || 1)} disabled={duration === 0} style={{ '--mq-played': `${duration ? (time / duration) * 100 : 0}%` }}
      onChange={event => { if (video) video.currentTime = event.currentTarget.valueAsNumber; }} />
    <span className="mq-time">{formatTime(time, true)} / {formatTime(duration, true)}</span>
  </>;
}
