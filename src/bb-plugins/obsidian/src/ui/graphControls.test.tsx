// @vitest-environment jsdom
import { useRef } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useGraphControls, type GraphControls } from './graphControls.ts';

function Graph({ name, controls }: { name: string; controls: GraphControls }) {
  const scope = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  useGraphControls(surface, scope, controls);
  return (
    <div ref={scope}>
      <div ref={surface} tabIndex={0} data-testid={name} />
      <button type="button">{`Zoom ${name}`}</button>
    </div>
  );
}

const spies = (enabled = true) => ({
  enabled,
  onZoom: vi.fn(),
  onPanKey: vi.fn(() => true),
  onEscape: vi.fn(() => true),
});

afterEach(cleanup);

describe('useGraphControls', () => {
  it.each([
    ['first', ['local', 'vault']],
    ['last', ['vault', 'local']],
  ])('gives keys to the focused graph over the hovered one when it mounted %s', (_, order) => {
    const graphs: Record<string, ReturnType<typeof spies>> = { local: spies(), vault: spies() };
    render(<>{order.map(name => <Graph key={name} name={name} controls={graphs[name]!} />)}</>);
    screen.getByTestId('local').focus();
    fireEvent.pointerEnter(screen.getByTestId('vault'));

    fireEvent.keyDown(screen.getByTestId('local'), { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(screen.getByTestId('local'), { key: 'Escape' });
    expect(graphs.local!.onPanKey).toHaveBeenCalledOnce();
    expect(graphs.local!.onEscape).toHaveBeenCalledExactlyOnceWith(true);
    expect(graphs.vault!.onPanKey).not.toHaveBeenCalled();
    expect(graphs.vault!.onEscape).not.toHaveBeenCalled();
  });

  it('leaves a key the focused graph declines to the page, not to the hovered graph', () => {
    const local = { ...spies(), onEscape: vi.fn(() => false) };
    const vault = spies();
    render(<><Graph name="vault" controls={vault} /><Graph name="local" controls={local} /></>);
    screen.getByTestId('local').focus();
    fireEvent.pointerEnter(screen.getByTestId('vault'));
    expect(fireEvent.keyDown(screen.getByTestId('local'), { key: 'Escape' })).toBe(true);
    expect(vault.onEscape).not.toHaveBeenCalled();
  });

  it('gives keys to the hovered graph once the focused one unmounts', () => {
    const vault = spies();
    const { rerender } = render(<><Graph name="vault" controls={vault} /><Graph name="local" controls={spies()} /></>);
    screen.getByTestId('local').focus();
    fireEvent.pointerEnter(screen.getByTestId('vault'));
    rerender(<><Graph name="vault" controls={vault} /></>);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(vault.onEscape).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('counts a zoom button as focus', () => {
    const local = spies();
    render(<Graph name="local" controls={local} />);
    const button = screen.getByRole('button', { name: 'Zoom local' });
    button.focus();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(local.onEscape).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('takes nothing while disabled', () => {
    const controls = spies(false);
    render(<Graph name="local" controls={controls} />);
    const surface = screen.getByTestId('local');
    surface.focus();
    expect(fireEvent.keyDown(surface, { key: 'ArrowDown', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(surface, { key: 'Escape' })).toBe(true);
    expect(fireEvent.wheel(surface, { deltaY: 40 })).toBe(true);
    expect(controls.onZoom).not.toHaveBeenCalled();
  });
});
