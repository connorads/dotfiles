// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ContextInspectorPreview } from './preview';
import type { Step } from './steps';
import { TemporalStrip } from './temporal-strip';

beforeAll(() => {
  // jsdom has no modal dialogs.
  if (!('showModal' in HTMLDialogElement.prototype)) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value(this: HTMLDialogElement) { this.open = true; }, configurable: true });
  if (!('close' in HTMLDialogElement.prototype)) Object.defineProperty(HTMLDialogElement.prototype, 'close', { value(this: HTMLDialogElement) { this.open = false; }, configurable: true });
});
afterEach(cleanup);
const segments = (id: string) => Array.from(document.querySelectorAll(`[data-segment="${id}"]`));
const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`), expanded: false });
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe('ledger and map', () => {
  it('splits the session from setup and sums both to the measured prompt', () => {
    render(<ContextInspectorPreview fixture="claude" />);
    expect(within(screen.getByRole('region', { name: 'Session' })).getByText('Tool calls')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Setup & rules' })).getByText('Instructions (project)')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Reconciliation' })).toBeNull();
    expect(screen.getByText('2 dirs')).toBeTruthy();
    fireEvent.click(row('Tool calls'));
    expect(screen.getByText('Input 31.4k · Output 171k')).toBeTruthy();
  });
  it('highlights one bucket in every view on hover and lets it go after a grace period', async () => {
    render(<ContextInspectorPreview fixture="claude" />);
    expect(segments('codemode').length).toBe(3);
    fireEvent.pointerEnter(segments('codemode')[0]);
    expect(segments('codemode').every(element => element.hasAttribute('data-focus'))).toBe(true);
    expect(segments('chat').every(element => element.getAttribute('data-dim') === 'hover')).toBe(true);
    fireEvent.pointerLeave(segments('codemode')[0]);
    expect(segments('codemode')[0].hasAttribute('data-focus')).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    expect(segments('codemode')[0].hasAttribute('data-focus')).toBe(false);
  });
  it('pins from the map, lists the items and clears', () => {
    render(<ContextInspectorPreview fixture="claude" />);
    const tile = screen.getByRole('button', { name: /^Tool calls, / });
    fireEvent.click(tile);
    expect(tile.getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByRole('group', { name: 'Tool calls items' })).getByText('Tool results')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear pin' }));
    expect(screen.queryByRole('group', { name: 'Tool calls items' })).toBeNull();
  });
  it('lists eight items, then the rest on request', () => {
    render(<ContextInspectorPreview fixture="codex" pin="shell" />);
    const items = () => within(screen.getByRole('group', { name: 'Shell items' })).getAllByRole('button', { name: /Open raw text/ });
    expect(items()).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: /^Show \d+ more$/ }));
    expect(items().length).toBeGreaterThan(8);
  });
});

describe('reconciliation', () => {
  it('gives unexplained tokens their own hatched section', () => {
    render(<ContextInspectorPreview fixture="codex" />);
    const section = screen.getByRole('region', { name: 'Reconciliation' });
    fireEvent.click(within(section).getByRole('button', { name: /^Unattributed/ }));
    expect(within(section).getByText(/more tokens than the listed parts explain/)).toBeTruthy();
    expect(segments('unattributed')).toHaveLength(2);
    // The map has no room for its name, so it shares the Other tile.
    expect(screen.getByRole('button', { name: /^Other, .*Unattributed$/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/reading also counts what followed it, such as the response/)).toBeTruthy();
  });
  it('notes drift and keeps the map', () => {
    render(<ContextInspectorPreview fixture="drift" />);
    expect(screen.getByText(/tokenizer drift/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Context map' })).toBeTruthy();
  });
  it('suppresses the map, share bar segments and shares on a mismatch', () => {
    const { container } = render(<ContextInspectorPreview fixture="mismatch" />);
    expect(screen.getByText(/shown unscaled and without bars/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Context map' })).toBeNull();
    expect(container.querySelectorAll('.cx-tile, .cx-share-segment')).toHaveLength(0);
    expect(within(row('Tool calls')).getByText('--')).toBeTruthy();
  });
  it('shows no number after a compaction', () => {
    render(<ContextInspectorPreview fixture="compacted" />);
    expect(screen.getByLabelText('Not measured').textContent).toBe('--');
    expect(screen.getByText('-- / 1M')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Session' })).toBeNull();
  });
  it('says what an agent without attribution leaves out', () => {
    render(<ContextInspectorPreview fixture="acp" />);
    expect(screen.getByText(/but not what fills it/)).toBeTruthy();
    expect(screen.getByText('64.2k / 256k')).toBeTruthy();
    expect(screen.queryByText('Unattributed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Raw' })).toBeNull();
  });
});

describe('thresholds and time', () => {
  it('marks the price step as active once the prompt passes it', () => {
    render(<ContextInspectorPreview fixture="codex" />);
    expect(screen.getByText('272k 2× price · active')).toBeTruthy();
  });
  it('marks auto-compact on Claude and nothing where the price stays flat', () => {
    render(<ContextInspectorPreview fixture="claude" />);
    expect(screen.getByText('967k auto-compact')).toBeTruthy();
    expect(screen.queryByText(/200k/)).toBeNull();
  });
  it('labels single requests and never a first request above the peak', () => {
    const { container } = render(<ContextInspectorPreview fixture="codex" />);
    expect(container.querySelector('.cx-axis')?.textContent).toMatch(/^#1 · \+27k, off scalePeak after #1 · \+[\d.]+k#60 · \+[\d.]+k$/);
    expect(container.querySelectorAll('[data-clipped]')).toHaveLength(1);
    expect(screen.getAllByRole('option')).toHaveLength(60);
  });
  it('says when a bar stands for several requests and still labels single ones', () => {
    const steps = Array.from({ length: 200 }, (_, index): Step => ({ index: index + 1, at: 0, prompt: 1000, added: index === 150 ? 9000 : 1000 + index, cacheRead: null, model: null, boundary: null, bucket: null }));
    const { container } = render(<TemporalStrip steps={steps} mode="added" onMode={() => {}} marks={[]} width={300} focus={{ active: null, pinned: null, source: null, bind: () => ({ onPointerEnter() {}, onPointerLeave() {}, onClick() {} }), clear() {} }} folded={[]} note={null} error={null} />);
    expect(screen.getByText('Each bar shows the largest of up to 3 requests.')).toBeTruthy();
    expect(container.querySelector('.cx-axis')?.textContent).toBe('#1 · +1kPeak · +9k#200 · +1.2k');
  });
  it('switches between the three charts', () => {
    const { container } = render(<ContextInspectorPreview fixture="claude" />);
    expect(screen.getByRole('listbox', { name: /Tokens added over 44 requests/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Total' }));
    expect(container.querySelectorAll('.cx-curve')).toHaveLength(2);
    expect(container.querySelectorAll('.cx-break[data-reason="compaction"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cache' }));
    expect(container.querySelectorAll('[data-cache="cold"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-cache="miss"]')).toHaveLength(1);
  });
  it('reads out each bar to the keyboard and pins its bucket', () => {
    const { container } = render(<ContextInspectorPreview fixture="claude" />);
    const chart = screen.getByRole('listbox', { name: /Tokens added/ });
    const detail = () => container.querySelector('.cx-detail')?.textContent;
    fireEvent.focus(chart);
    expect(detail()).toMatch(/^Requests? .*44 · \+/);
    fireEvent.keyDown(chart, { key: 'Home' });
    expect(detail()).toMatch(/^Request 1 · \+41k · includes the setup prompt$/);
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    const option = within(chart).getByRole('option', { selected: true });
    expect([chart.getAttribute('aria-activedescendant'), option.getAttribute('aria-label')]).toEqual([option.id, detail()]);
    fireEvent.keyDown(chart, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Clear pin' })).toBeTruthy();
    fireEvent.blur(chart);
    expect(detail()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Cache' }));
    const cache = screen.getByRole('listbox', { name: /read from cache over 44 requests, #1 to #44/ });
    fireEvent.focus(cache);
    expect(detail()).toMatch(/^Request 44 · \d+% cached$/);
  });
  it('disables Cache for a provider without counters', () => {
    render(<ContextInspectorPreview fixture="acp" mode="cache" />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cache' }).disabled).toBe(true);
    expect(screen.getByText('Added per request')).toBeTruthy();
    expect(screen.getAllByText('Cache unavailable').length).toBeGreaterThan(0);
  });
});

describe('raw reader', () => {
  it('opens at the item that was clicked and separates input from output', async () => {
    render(<ContextInspectorPreview fixture="codex" pin="shell" />);
    fireEvent.click(screen.getAllByRole('button', { name: /^exec_command result.*Open raw text/ })[0]);
    await settle(); await settle();
    const dialog = screen.getByRole('dialog', { name: 'Raw context' });
    const tabs = within(dialog).getAllByRole('tab').map(tab => tab.textContent);
    expect(tabs).toEqual(['Whole call', 'Input', 'Output']);
    expect(dialog.querySelectorAll('pre')).toHaveLength(2);
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Input' }));
    expect(dialog.querySelectorAll('pre')).toHaveLength(1);
    expect(dialog.querySelector('pre')?.textContent).toContain('"cmd"');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy input' }));
    await settle();
    expect(within(dialog).getByText('Copied')).toBeTruthy();
  });
  it('returns focus to whichever button opened it', async () => {
    render(<ContextInspectorPreview fixture="codex" pin="shell" />);
    const [item] = screen.getAllByRole('button', { name: /^exec_command result.*Open raw text/ });
    fireEvent.click(item);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).toBe(item);
    // jsdom leaves focus outside the dialog, where a browser would move it in.
    item.blur();
    const raw = screen.getByRole('button', { name: 'Raw' });
    fireEvent.click(raw);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).toBe(raw);
  });
  it('moves by keyboard and mounts only the rows in view', async () => {
    render(<ContextInspectorPreview fixture="codex" raw={0} />);
    await settle(); await settle();
    const rail = screen.getByRole('listbox', { name: 'Request parts' });
    fireEvent.keyDown(rail, { key: 'ArrowDown' });
    expect(within(rail).getByRole('option', { selected: true }).textContent).toContain('exec_command');
    fireEvent.keyDown(rail, { key: 'End' });
    await settle();
    expect(screen.getByText(/holds no readable text/)).toBeTruthy();
    expect(within(rail).getAllByRole('option').length).toBeLessThan(45);
  });
  it('marks a hovered part as a preview and returns to the selected one', async () => {
    render(<ContextInspectorPreview fixture="codex" raw={0} />);
    await settle(); await settle();
    const rail = screen.getByRole('listbox', { name: 'Request parts' });
    const options = within(rail).getAllByRole('option');
    const caption = () => document.querySelector('.cx-readout')?.textContent;
    const selected = caption();
    expect(selected).not.toMatch(/^Preview/);
    fireEvent.pointerEnter(options[2]);
    expect(caption()).toMatch(/^Preview/);
    fireEvent.keyDown(rail, { key: 'Home' });
    expect(caption()).toBe(selected);
  });
  it('filters to one section of the request', async () => {
    render(<ContextInspectorPreview fixture="codex" raw={0} />);
    await settle(); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
    expect(within(screen.getByRole('listbox', { name: 'Request parts' })).getAllByRole('option')).toHaveLength(5);
    expect(screen.getByText(/tokens before this part/)).toBeTruthy();
  });
});

it('reports where an export went', async () => {
  render(<ContextInspectorPreview fixture="codex" />);
  fireEvent.click(screen.getByRole('button', { name: 'Export context' }));
  await settle();
  expect(screen.getByText(/^Exported context and raw request to \/home\/demo/)).toBeTruthy();
});
