/** Draws one frame of a clip, so a long list holds pictures and not players. */
import { posterTime } from './hover-preview.ts';

const widthPx = 160;

/** Calls `onDrawn` once the frame is in `canvas`, or never. Returns the way to stop. */
export function drawPoster(src: string, canvas: HTMLCanvasElement, onDrawn: () => void): () => void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const video = document.createElement('video');
  const stop = () => {
    if (signal.aborted) return;
    lifetime.abort();
    video.removeAttribute('src');
    video.load();
  };
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  // A seek loads the frame it lands on, even at zero.
  video.addEventListener('loadedmetadata', () => { video.currentTime = posterTime(video.duration); }, { signal });
  video.addEventListener('seeked', () => {
    const { videoWidth, videoHeight } = video;
    const context = canvas.getContext('2d');
    if (context && videoWidth > 0 && videoHeight > 0) {
      canvas.width = widthPx;
      canvas.height = Math.max(1, Math.round((widthPx * videoHeight) / videoWidth));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      onDrawn();
    }
    stop();
  }, { signal });
  video.addEventListener('error', stop, { signal });
  video.src = src;
  return stop;
}
