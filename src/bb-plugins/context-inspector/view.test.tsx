// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ContextInspectorView, FixtureContextInspector } from './view';
import { useState } from 'react';
import { fixtures, fixtureTarget, fixtureOwner, fixtureInventory } from './fixtures';
afterEach(cleanup);

it('switches between recorded evidence and future preview without changing counts', () => {
  render(<FixtureContextInspector />);
  expect(screen.getByText(/Synthetic fixture/)).toBeTruthy();
  expect(screen.getByText(/12,000 \/ 100,000 tokens/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  expect(screen.getByText(/Historical session configuration is unknown/)).toBeTruthy();
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText('No desired-value change.')).toBeTruthy();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getAllByText(/"introduction": false/)).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
  expect(screen.getByText(/12,000 \/ 100,000 tokens/)).toBeTruthy();
  expect(screen.queryByText(/plugin-config.json/)).toBeNull();
});
it('does not infer source inclusion from a category label', () => {
  render(<ContextInspectorView target={fixtureTarget} state={fixtures.Categories} ownerText={fixtureOwner} />);
  expect(screen.getByText(/Provider identity is unverified/)).toBeTruthy();
  expect(screen.getByText(/Category labels do not prove/)).toBeTruthy();
});
it('clears future draft and hides old response immediately on target switch', () => {
  const props = { target: fixtureTarget, state: fixtures['Count only'], ownerText: fixtureOwner };
  const view = render(<ContextInspectorView {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  fireEvent.click(screen.getByRole('checkbox'));
  view.rerender(<ContextInspectorView {...props} target={{ threadId: 'thread-new', hostId: 'host-demo' }} />);
  expect(screen.getByText(/Waiting for the selected target/)).toBeTruthy();
  expect(screen.queryByText(/12,000/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
});

it('blocks owner preview when unavailable and distinguishes current saved state', () => {
  render(<ContextInspectorView target={fixtureTarget} state={fixtures['Count only']} ownerText="" ownerUnavailable="Owner read refused." savedIntroduction={true} />);
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  expect(screen.getByRole('alert').textContent).toBe('Owner read refused.');
  expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByText('Saved').textContent).toContain('On');
  expect(screen.queryByText('Desired-owner JSON')).toBeNull();
});
it('exports only after an explicit action and guards unknown capacity', () => {
  const exported: string[] = [];
  const state = structuredClone(fixtures['Count only']);
  if (state.kind !== 'recorded' || !state.observation.context.usage) throw new Error('Expected usage');
  state.observation.context.usage.modelContextWindow = 0;
  render(<ContextInspectorView target={fixtureTarget} state={state} ownerText={fixtureOwner} onExportPatch={patch => exported.push(patch)} />);
  expect(screen.queryByRole('meter')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  expect(exported).toEqual([]);
  expect((screen.getByRole('button', { name: 'Export private patch' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Export private patch' }));
  expect(exported[0]).toContain('+++ b/.config/bb/plugin-config.json');
});

it('disables edits and export when owner validation fails', () => {
  render(<ContextInspectorView target={fixtureTarget} state={fixtures['Count only']} ownerText="bad JSON" onExportPatch={() => { throw new Error('Must not export'); }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  expect(screen.getByRole('alert').textContent).toContain('valid JSON');
  expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: 'Export private patch' })).toBeNull();
});

it('groups sources by owner and filters capabilities without implying inclusion', () => {
  render(<FixtureContextInspector />);
  fireEvent.click(screen.getByRole('button', { name: /Sources/ }));
  expect(screen.getByText('workspace-tools')).toBeTruthy();
  expect(screen.getByText('Disabled')).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Filter sources' }), { target: { value: 'interface' } });
  expect(screen.queryByText('workspace-tools')).toBeNull();
  expect(screen.getByText('Interface design')).toBeTruthy();
  expect(screen.getByText('design-library').closest('details')?.open).toBe(true);
  expect(screen.getByText(/Registrations do not prove inclusion/)).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing source' } });
  expect(screen.getByText('No matching sources')).toBeTruthy();
});

it('shows category kinds and measures each category against window capacity', () => {
  const state = structuredClone(fixtures.Categories);
  if (state.kind !== 'recorded' || !state.observation.context.usage?.snapshot) throw new Error('Expected snapshot');
  state.observation.context.usage.snapshot.categories.push({ id: 'room', label: 'Available capacity', kind: 'free', tokens: 88000, entries: [] });
  const { container } = render(<ContextInspectorView target={fixtureTarget} state={state} ownerText={fixtureOwner} />);
  expect(screen.getByText('free')).toBeTruthy();
  expect((container.querySelector('[data-kind="free"] i') as HTMLElement).style.width).toBe('88%');
});

it('keeps scroll input inside the popup without cancelling native scrolling', () => {
  const prevented: string[] = [];
  render(<div onMouseDown={event => { prevented.push('mouse'); event.preventDefault(); }} onWheel={event => { prevented.push('wheel'); event.preventDefault(); }}>
    <ContextInspectorView target={fixtureTarget} state={fixtures['Count only']} ownerText={fixtureOwner} />
  </div>);
  const content = screen.getByLabelText('Recorded context').parentElement;
  if (!content) throw new Error('Expected content');
  expect(fireEvent.mouseDown(content)).toBe(true);
  expect(fireEvent.wheel(content, { deltaY: 300 })).toBe(true);
  expect(prevented).toEqual([]);
});

it('keeps the native panel and the source filter across tab changes', () => {
  let mounts = 0;
  function Native() { useState(() => { mounts++; }); return <p>Native panel</p>; }
  render(<ContextInspectorView target={fixtureTarget} state={fixtures['Count only']} ownerText={fixtureOwner} inventory={fixtureInventory} native={<Native />} />);
  fireEvent.click(screen.getByRole('button', { name: /Sources/ }));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Filter sources' }), { target: { value: 'interface' } });
  fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
  fireEvent.click(screen.getByRole('button', { name: /Sources/ }));
  expect((screen.getByRole('searchbox', { name: 'Filter sources' }) as HTMLInputElement).value).toBe('interface');
  fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
  expect(screen.getByText('Native panel')).toBeTruthy();
  expect(mounts).toBe(1);
});
it('states an unknown window size instead of a zero denominator', () => {
  const state = structuredClone(fixtures['Count only']);
  if (state.kind !== 'recorded' || !state.observation.context.usage) throw new Error('Expected usage');
  state.observation.context.usage.modelContextWindow = 0;
  render(<ContextInspectorView target={fixtureTarget} state={state} ownerText={fixtureOwner} />);
  expect(screen.getByText('12,000 tokens, window size unknown')).toBeTruthy();
  expect(screen.queryByText(/\/ 0 tokens/)).toBeNull();
});

function withCounts(used: number, category: number) {
  const state = structuredClone(fixtures.Categories);
  if (state.kind !== 'recorded' || !state.observation.context.usage?.snapshot) throw new Error('Expected snapshot');
  state.observation.context.usage.usedTokens = used;
  state.observation.context.usage.snapshot.categories[0].tokens = category;
  return <ContextInspectorView target={fixtureTarget} state={state} ownerText={fixtureOwner} />;
}
it('lists an unexplained remainder apart from the reported categories', () => {
  render(withCounts(12000, 1000));
  expect(screen.getByText('Unattributed').closest('.ci-category')?.textContent).toContain('11,000');
  expect(screen.getByText('11k tokens (92%) have no known source.')).toBeTruthy();
});
it('scales small drift and draws no bars for a mismatch', () => {
  const { container, rerender } = render(withCounts(10000, 11000));
  expect(screen.getByText('Instructions').closest('.ci-category')?.textContent).toContain('10,000');
  expect(screen.getByText(/tokenizer drift/)).toBeTruthy();
  rerender(withCounts(10000, 13000));
  expect(screen.getByText('Instructions').closest('.ci-category')?.textContent).toContain('13,000');
  expect(container.querySelector('.ci-category-track')).toBeNull();
  expect(screen.getByText(/shown unscaled and without bars/)).toBeTruthy();
});
it('shows no count between a compaction and the next request', () => {
  const state = structuredClone(fixtures.Categories);
  if (state.kind !== 'recorded') throw new Error('Expected recorded fixture');
  render(<ContextInspectorView target={fixtureTarget} state={{ ...state, observation: { ...state.observation, boundary: 'compacted' } }} ownerText={fixtureOwner} />);
  expect(screen.getByLabelText('Not measured').textContent).toBe('--');
  expect(screen.queryByText(/12,000/)).toBeNull();
});
it('offers the side panel only where BB can open one', () => {
  let opened = 0;
  const props = { target: fixtureTarget, state: fixtures['Count only'], ownerText: fixtureOwner };
  const { rerender } = render(<ContextInspectorView {...props} />);
  expect(screen.queryByRole('button', { name: /side panel/ })).toBeNull();
  rerender(<ContextInspectorView {...props} onOpenPanel={() => { opened++; }} />);
  fireEvent.click(screen.getByRole('button', { name: /^Open in side panel/ }));
  expect(opened).toBe(1);
  rerender(<ContextInspectorView {...props} onOpenPanel={() => {}} panelOpen />);
  expect(screen.getByRole('button', { name: /^Show side panel/ })).toBeTruthy();
});
