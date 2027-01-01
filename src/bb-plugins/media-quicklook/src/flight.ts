/** The start of the lightbox flight: the picture placed and clipped exactly as its tile shows it. */
import type { TileFit } from './bento.ts';

export interface Frame { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface Origin { readonly box: Frame; readonly fit: TileFit; readonly radius: number }

const px = (value: number) => `${Math.round(value * 100) / 100 || 0}px`;

/** `to` is where the media rests in the lightbox. The keyframe uses a top-left transform origin. */
export function flightKeyframe({ box, fit, radius }: Origin, to: Frame): { transform: string; clipPath: string } {
  const pick = fit === 'cover' ? Math.max : Math.min;
  const scale = pick(box.width / to.width, box.height / to.height);
  const x = box.x + (box.width - to.width * scale) / 2;
  const y = box.y + (box.height - to.height * scale) / 2;
  // The clip is applied before the transform, so it is measured in lightbox pixels.
  const insetX = Math.max(0, (box.x - x) / scale);
  const insetY = Math.max(0, (box.y - y) / scale);
  return {
    transform: `translate(${px(x - to.x)}, ${px(y - to.y)}) scale(${Math.round(scale * 1e5) / 1e5})`,
    clipPath: `inset(${px(insetY)} ${px(insetX)} ${px(insetY)} ${px(insetX)} round ${px(radius / scale)})`,
  };
}

/** The house spring as a CSS easing, so the compositor can run it. */
export function springEasing(progress: (elapsedMs: number, durationMs: number) => number, steps = 24): string {
  return `linear(${Array.from({ length: steps + 1 }, (_, i) => Math.round(progress(i, steps) * 1e4) / 1e4).join(', ')})`;
}
