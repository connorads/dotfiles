import { describe, expect, it } from 'vitest';
import { placeToolbar, type ToolbarSpace } from './place.ts';

const base: ToolbarSpace = {
  selection: { left: 100, right: 300, top: 200, bottom: 224 },
  view: { left: 0, right: 600, top: 0, bottom: 500 },
  size: { width: 80, height: 30 },
  lineHeight: 24,
  backward: false,
};
const tall = { left: 100, right: 300, top: 100, bottom: 300 };

describe('placeToolbar', () => {
  it('centres above a short selection', () => {
    expect(placeToolbar(base)).toEqual({ left: 160, top: 162 });
  });

  it('goes where a tall selection ended: below going forward, above going backward', () => {
    expect(placeToolbar({ ...base, selection: tall }).top).toBe(308);
    expect(placeToolbar({ ...base, selection: tall, backward: true }).top).toBe(62);
  });

  it('takes the other side when the first has no room', () => {
    expect(placeToolbar({ ...base, selection: { ...base.selection, top: 20, bottom: 44 } }).top).toBe(52);
    expect(placeToolbar({ ...base, selection: { ...tall, bottom: 480 } }).top).toBe(62);
  });

  it('stays in view when a selection runs past both ends', () => {
    expect(placeToolbar({ ...base, selection: { ...tall, top: -400, bottom: 900 } }).top).toBe(462);
  });

  it('stays inside the side edges', () => {
    expect(placeToolbar({ ...base, selection: { ...base.selection, left: 0, right: 10 } }).left).toBe(8);
    expect(placeToolbar({ ...base, selection: { ...base.selection, left: 590, right: 600 } }).left).toBe(512);
  });
});
