import { expect, test } from 'vitest';
import { accountChips, failureText, missingAccount, placement, quickRows, ring, searchGroups, stepEffort, tightest, type ProviderCatalog } from './view.ts';

const efforts = (...levels: string[]) => levels.map(reasoningEffort => ({ reasoningEffort }));
const catalog: ProviderCatalog[] = [
  { providerId: 'claude-code', providerName: 'Claude Code', error: null, status: 'ready', failure: null, models: [
    { model: 'opus', displayName: 'Opus', defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts('low', 'medium', 'high') },
    { model: 'haiku', displayName: 'Haiku', defaultReasoningEffort: 'low', supportedReasoningEfforts: efforts('low') }] },
  { providerId: 'codex', providerName: 'Codex', error: null, status: 'ready', failure: null, models: [
    { model: 'sol', displayName: 'Sol', defaultReasoningEffort: 'low', supportedReasoningEfforts: efforts('low', 'high'),
      supportedServiceTiers: [{ id: 'fast' }], sessionOptions: [{ id: 'daybreak', type: 'boolean', value: false }] }] },
  { providerId: 'pi', providerName: 'Pi', error: 'Sign in required', status: 'failed', failure: { code: 'auth_required', detail: null }, models: [] },
];
const favourites = [
  { id: 'f2', slot: 2, name: '', providerId: 'claude-code', model: 'opus', reasoningLevel: 'high' },
  { id: 'f1', slot: 1, name: '', providerId: 'codex', model: 'sol' },
];
const current = (providerId: string, model: string, reasoningLevel: string | null = null) =>
  ({ providerId, model, reasoningLevel, serviceTier: null, daybreak: undefined });
const none = () => null;

test('quick rows follow slot order and mark the current favourite with its live effort', () => {
  const rows = quickRows(favourites, catalog, current('claude-code', 'opus', 'low'), none);
  expect(rows.map(r => [r.slot, r.name, r.selected, r.effort])).toEqual([[1, 'Sol', false, null], [2, 'Opus', true, 'low']]);
  expect(rows[1]?.levels).toEqual(['low', 'medium', 'high']);
});

test('a current model that is not a favourite leads the list without a slot', () => {
  const rows = quickRows(favourites, catalog, current('claude-code', 'haiku', 'low'), none);
  expect(rows.map(r => [r.slot, r.name, r.selected])).toEqual([[null, 'Haiku', true], [1, 'Sol', false], [2, 'Opus', false]]);
});

test('a favourite on an unavailable provider keeps its row with the reason', () => {
  const rows = quickRows([{ id: 'p', slot: 3, name: '', providerId: 'gone', model: 'x' }], catalog, current('claude-code', 'opus'), none);
  expect(rows.find(r => r.slot === 3)?.reason).toBe('Provider unavailable on this machine');
});

test('search matches model and provider names, shows saved slots and Daybreak variants', () => {
  const groups = searchGroups(catalog, favourites, 'sol', () => true);
  expect(groups.map(g => [g.provider, g.results.map(r => [r.name, r.slot])])).toEqual([['Codex', [['Sol', 1], ['Sol · Daybreak', null]]]]);
  expect(searchGroups(catalog, favourites, 'claude', () => false).flatMap(g => g.results.map(r => r.name))).toEqual(['Opus', 'Haiku']);
});

test('a failed catalogue appears only when its provider is searched for', () => {
  expect(searchGroups(catalog, favourites, '', () => false).map(g => g.provider)).toEqual(['Claude Code', 'Codex']);
  expect(searchGroups(catalog, favourites, 'pi', () => false).map(g => [g.provider, g.source.error])).toEqual([['Pi', 'Sign in required']]);
});

const loading: ProviderCatalog = { providerId: 'agy', providerName: 'Antigravity', error: null, status: 'loading', failure: null, models: [] };

test('a favourite on a provider still loading its first list waits without a reason', () => {
  const rows = quickRows([{ id: 'g', slot: 3, name: '', providerId: 'agy', model: 'argon' }], [...catalog, loading], current('claude-code', 'opus'), none);
  expect(rows.find(r => r.slot === 3)).toMatchObject({ pending: true, reason: null, name: 'argon' });
});

test('a loading provider shows in search until the query names something else', () => {
  const groups = (query: string) => searchGroups([...catalog, loading], favourites, query, () => false).map(g => g.provider);
  expect(groups('')).toContain('Antigravity');
  expect(groups('anti')).toEqual(['Antigravity']);
  expect(groups('sol')).toEqual(['Codex']);
});

test('failure copy names the cause and says when earlier models remain', () => {
  expect(failureText('Antigravity', { code: 'timeout', detail: null }, true)).toBe('Antigravity didn’t respond in time. Showing the models it listed earlier.');
  expect(failureText('Pi', { code: 'something_new', detail: null }, false)).toBe('Couldn’t load Pi models.');
});

test('effort steps within the model levels and starts from the default', () => {
  expect(stepEffort(['low', 'medium', 'high'], null, 1, 'medium')).toBe('high');
  expect(stepEffort(['low', 'medium', 'high'], 'high', 1, 'medium')).toBe('high');
  expect(stepEffort(['low', 'medium', 'high'], 'low', -1, 'medium')).toBe('low');
  expect(stepEffort(['low', 'high'], 'ultra', -1, 'high')).toBe('low');
  expect(stepEffort([], null, 1, 'low')).toBeNull();
});

test('the usage ring shows the fullest window and its tone', () => {
  const usage = (five: number, week: number) => ({ status: 'ok' as const, message: null, observedAt: 0, windows: [
    { id: 'five_hour', label: 'Five hours', usedPercent: five, resetsAt: null, cost: null },
    { id: 'seven_day', label: 'Seven days', usedPercent: week, resetsAt: null, cost: null }] });
  expect(ring(usage(12, 40))).toEqual({ percent: 40, tone: 'normal', label: '5h 12% · week 40%' });
  expect(ring(usage(75, 10)).tone).toBe('warning');
  expect(ring(usage(91, 10)).tone).toBe('critical');
  expect(ring(undefined).tone).toBe('unknown');
});

test('the tightest window is the fullest one, under a short name', () => {
  const window = (id: string, label: string, usedPercent: number) => ({ id, label, usedPercent, resetsAt: null, cost: null });
  const usage = (...windows: ReturnType<typeof window>[]) => ({ status: 'ok' as const, message: null, observedAt: 0, windows });
  expect(tightest(usage(window('five_hour', 'Five hours', 12), window('seven_day', 'Seven days', 40)))).toEqual({ label: 'week', figure: '40%' });
  expect(tightest(usage(window('gemini', 'Gemini Models · Weekly', 14)))).toEqual({ label: 'week', figure: '14%' });
  expect(tightest(undefined)).toBeNull();
  expect(tightest(usage())).toBeNull();
});

test('the ring and its figure skip paid credits and windows that have already reset', () => {
  const now = new Date('2026-10-12T12:00:00Z');
  const window = (
    id: string,
    label: string,
    usedPercent: number,
    extra: { resetsAt?: string | null; cost?: { usedUsdCents: number; limitUsdCents: number } | null } = {},
  ) => ({ id, label, usedPercent, resetsAt: extra.resetsAt ?? null, cost: extra.cost ?? null });
  const usage = (...windows: ReturnType<typeof window>[]) => ({ status: 'ok' as const, message: null, observedAt: 0, windows });
  const cost = { usedUsdCents: 9900, limitUsdCents: 10000 };
  const elapsed = window('five_hour', 'Five hours', 95, { resetsAt: '2026-10-12T11:59:00Z' });
  const week = window('seven_day', 'Seven days', 20, { resetsAt: '2026-10-14T12:00:00Z' });
  const credits = window('amber_ladder', 'Credits', 99, { cost });
  expect(tightest(usage(elapsed, week, credits), now)).toEqual({ label: 'week', figure: '20%' });
  expect(ring(usage(elapsed, week, credits), now)).toEqual({ percent: 20, tone: 'normal', label: 'week 20%' });
  // A subscription window that also reports dollars is still a limit.
  expect(tightest(usage(window('five_hour', 'Five hours', 60, { cost })), now)).toEqual({ label: '5h', figure: '60%' });
  expect(tightest(usage(elapsed), now)).toBeNull();
  expect(ring(usage(elapsed), now)).toEqual({ percent: null, tone: 'unknown', label: 'Reset since last check' });
  expect(ring(usage(credits), now)).toEqual({ percent: null, tone: 'unknown', label: 'No limits reported' });
});

test('a weekly limit for one model carries that model’s name', () => {
  const window = (id: string, label: string, usedPercent: number) => ({ id, label, usedPercent, resetsAt: null, cost: null });
  const usage = { status: 'ok' as const, message: null, observedAt: 0, windows: [window('seven_day', 'Seven days', 20),
    window('seven_day_sonnet', 'seven day sonnet', 92), window('seven_day_fable', 'Fable', 9)] };
  expect(ring(usage).label).toBe('week 20% · Sonnet 92% · Fable 9%');
  expect(tightest(usage)).toEqual({ label: 'Sonnet', figure: '92%' });
});

test('the account row appears only for Claude with more than one account, or when the current account is missing', () => {
  const profiles = [{ id: 'summit', label: 'Summit', configDir: '/s', key: 'S' }, { id: 'trove', label: 'Trove', configDir: '/t', key: 'T' }];
  const accounts = { profiles, currentId: 'summit', pendingId: null };
  expect(accountChips('codex', accounts)).toEqual([]);
  expect(accountChips('claude-code', { ...accounts, profiles: profiles.slice(0, 1) })).toEqual([]);
  expect(accountChips('claude-code', { ...accounts, pendingId: 'trove' })
    .map(c => [c.profile.key, c.selected, c.pending])).toEqual([['S', false, false], ['T', true, true]]);
  const missing = { profiles: profiles.slice(0, 1), currentId: 'retired', pendingId: null };
  expect(missingAccount(missing)).toBe('retired');
  expect(missingAccount(accounts)).toBeNull();
  expect(accountChips('claude-code', missing).map(c => [c.profile.id, c.selected])).toEqual([['summit', false]]);
});

test('the switcher opens beside its chip and stays inside the window', () => {
  const viewport = { width: 1280, height: 860 };
  expect(placement({ top: 800, bottom: 824, left: 500 }, viewport)).toEqual({ left: 500, bottom: 68, maxHeight: 560 });
  expect(placement({ top: 150, bottom: 174, left: 900 }, viewport)).toEqual({ left: 848, top: 182, maxHeight: 560 });
  expect(placement({ top: 150, bottom: 174, left: 2 }, viewport)).toEqual({ left: 12, top: 182, maxHeight: 560 });
  expect(placement(null, viewport)).toBeNull();
});

test('a chip near the middle of a short window caps the switcher to the room on its side', () => {
  const viewport = { width: 1280, height: 600 };
  expect(placement({ top: 340, bottom: 364, left: 500 }, viewport)).toEqual({ left: 500, bottom: 268, maxHeight: 320 });
  expect(placement({ top: 250, bottom: 274, left: 500 }, viewport)).toEqual({ left: 500, top: 282, maxHeight: 306 });
});
