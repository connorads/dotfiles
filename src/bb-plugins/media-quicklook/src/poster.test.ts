// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { drawPoster } from './poster.ts';

let clip: HTMLVideoElement;
const drawImage = vi.fn();
beforeEach(() => {
  drawImage.mockReset();
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((name: string) => {
    const element = create(name);
    if (element instanceof HTMLVideoElement) {
      clip = element;
      Object.defineProperties(clip, { duration: { value: 20 }, videoWidth: { value: 1280 }, videoHeight: { value: 720 }, load: { value: vi.fn() } });
    }
    return element;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
});
afterEach(() => { vi.restoreAllMocks(); });
const fire = (name: string) => clip.dispatchEvent(new Event(name));

test('draws the frame a tenth in on seeked, ignores sought, and lets the file go', () => {
  const canvas = document.createElement('canvas');
  const onDrawn = vi.fn();
  drawPoster('/walk.webm', canvas, onDrawn);
  fire('loadedmetadata');
  expect(clip.currentTime).toBe(2);
  fire('sought');
  expect(onDrawn).not.toHaveBeenCalled();
  fire('seeked');
  expect(canvas.width / canvas.height).toBeCloseTo(16 / 9, 1);
  expect(drawImage).toHaveBeenCalledWith(clip, 0, 0, canvas.width, canvas.height);
  expect(onDrawn).toHaveBeenCalledTimes(1);
  expect(clip.hasAttribute('src')).toBe(false);
});

test('draws nothing once stopped, or when the file does not load', () => {
  const onDrawn = vi.fn();
  const stop = drawPoster('/walk.webm', document.createElement('canvas'), onDrawn);
  stop();
  fire('seeked');
  drawPoster('/gone.webm', document.createElement('canvas'), onDrawn);
  fire('error');
  fire('seeked');
  expect(onDrawn).not.toHaveBeenCalled();
});
