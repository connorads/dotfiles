import { describe, expect, it } from 'vitest';
import { addedBins, addedScale, cacheBars, totalChart } from './temporal';
import type { Step } from './steps';

const step = (index: number, extra: Partial<Step> = {}): Step => ({ index, at: 0, prompt: 1000 * index, added: 1000, cacheRead: null, model: null, boundary: null, bucket: null, ...extra });
const many = (count: number, extra: (index: number) => Partial<Step> = () => ({})) => Array.from({ length: count }, (_, index) => step(index + 1, extra(index + 1)));

describe('added', () => {
  it('bins long sessions without losing tokens', () => {
    const bins = addedBins(many(100), 24);
    expect(bins).toHaveLength(24);
    expect(bins.reduce((sum, bin) => sum + bin.tokens, 0)).toBe(100_000);
    expect([bins[0].first, bins.at(-1)?.last]).toEqual([1, 100]);
  });
  it('fills every bin and covers every request once, whatever the length', () => {
    for (const limit of [24, 36]) for (let length = 1; length <= 240; length++) {
      const bins = addedBins(many(length), limit);
      expect(bins).toHaveLength(Math.min(limit, length));
      expect(bins.map(bin => bin.first)).toEqual([1, ...bins.slice(0, -1).map(bin => bin.last + 1)]);
      expect(bins.at(-1)?.last).toBe(length);
    }
  });
  it('leaves the setup prompt out of the scale from four bins on', () => {
    const steps = many(4, index => ({ added: index === 1 ? 90_000 : index * 1000 }));
    expect(addedScale(addedBins(steps, 24))).toEqual({ tokens: 4000, bin: 3, clipped: true });
    expect(addedScale(addedBins(steps.slice(0, 3), 24))).toEqual({ tokens: 90_000, bin: 0, clipped: false });
  });
  it('falls back to the first bin when nothing else grew', () => {
    expect(addedScale(addedBins(many(5, index => ({ added: index === 1 ? 50 : 0 })), 24))).toEqual({ tokens: 50, bin: 0, clipped: false });
  });
  it('clips only a first request that really exceeds the rest', () => {
    expect(addedScale(addedBins(many(5, index => ({ added: index === 3 ? 900 : 100 })), 24))).toEqual({ tokens: 900, bin: 2, clipped: false });
  });
  it('treats the first kept request of a trimmed history like any other', () => {
    const steps = many(5, index => ({ index: index + 60, added: index === 1 ? 900 : 100 }));
    expect(addedScale(addedBins(steps, 24))).toEqual({ tokens: 900, bin: 0, clipped: false });
  });
  it('names the same peak however many requests share a bar', () => {
    const steps = many(200, index => ({ added: index === 1 ? 90_000 : index * 37 % 1000 }));
    const peak = Math.max(...steps.slice(1).map(step => step.added));
    for (const bars of [24, 60, 90, 200]) expect(addedScale(addedBins(steps, bars)).tokens).toBe(peak);
  });
  it('colours a bin by its largest known bucket and lists all of them', () => {
    const [bin] = addedBins([step(1, { bucket: 'shell', added: 10 }), step(2, { bucket: 'files', added: 30 }), step(3, { added: 500 })], 1);
    expect(bin.bucket).toBe('files');
    expect([...bin.buckets].sort()).toEqual(['files', 'shell']);
  });
});

describe('total', () => {
  const steps = [step(1, { prompt: 100 }), step(2, { prompt: 200 }), step(3, { prompt: 50, boundary: 'compaction' }), step(4, { prompt: 80, boundary: 'model' }), step(5, { prompt: 90 })];
  it('breaks the line at compactions and model switches', () => {
    const chart = totalChart(steps, []);
    expect(chart.lines.map(line => line.length)).toEqual([2, 1, 2]);
    expect(chart.breaks.map(({ reason }) => reason)).toEqual(['compaction', 'model']);
  });
  it('places a break between the steps it separates', () => {
    const chart = totalChart(steps, []);
    const [before, after] = [chart.lines[0][1].x, chart.lines[1][0].x];
    expect(chart.breaks[0].x).toBeCloseTo((before + after) / 2);
  });
  it('draws higher prompts higher and stays in the frame', () => {
    const points = totalChart(steps, []).lines.flat();
    expect(points[1].y).toBeLessThan(points[0].y);
    for (const { x, y } of points) { expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThanOrEqual(480); expect(y).toBeGreaterThanOrEqual(0); expect(y).toBeLessThanOrEqual(44); }
  });
  it('shows a near ceiling and leaves out one that would flatten the curve', () => {
    const marks = [{ kind: 'price', tokens: 250 }, { kind: 'compact', tokens: 5000 }] as const;
    expect(totalChart(steps, marks).ceilings.map(({ kind }) => kind)).toEqual(['price']);
  });
  it('centres a single step', () => {
    expect(totalChart([step(1)], []).lines[0][0].x).toBeCloseTo(240, -1);
  });
});

describe('cache', () => {
  it('keeps the cold first request neutral and flags later misses', () => {
    const chart = cacheBars([step(1, { prompt: 100, cacheRead: 0 }), step(2, { prompt: 200, cacheRead: 190 }), step(3, { prompt: 300, cacheRead: 100 })]);
    expect(chart?.bars.map(bar => bar.state)).toEqual(['cold', 'hit', 'miss']);
    expect(chart).toMatchObject({ misses: 1, share: 290 / 600, latest: 100 / 300 });
  });
  it('expects the rebuild after a compaction', () => {
    expect(cacheBars([step(1, { cacheRead: 0 }), step(2, { cacheRead: 0, boundary: 'compaction' })])?.misses).toBe(0);
  });
  it('counts the misses of the bars it draws and keeps the whole history apart', () => {
    const chart = cacheBars(many(60, index => ({ prompt: 100, cacheRead: index <= 12 ? 100 : 0 })));
    expect(chart).toMatchObject({ misses: 48, share: 0, history: { requests: 60, share: 0.2 } });
    expect([chart?.bars[0].index, chart?.bars.length]).toEqual([13, 48]);
  });
  it('calls only the first request of the session a cold start, not the first one kept', () => {
    expect(cacheBars([step(61, { cacheRead: 0 }), step(62, { cacheRead: 0 })])?.bars.map(bar => bar.state)).toEqual(['miss', 'miss']);
  });
  it('is absent when the provider reports no counters', () => {
    expect(cacheBars([step(1), step(2)])).toBeNull();
    expect(cacheBars([])).toBeNull();
  });
});
