// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { renderSlot, type RenderedSlot } from '@get-bb/plugin-sdk/testing/app';
import { CheckoutPreview } from './checkout-preview.tsx';
import type { rpcContract } from './contracts.ts';

let slot: RenderedSlot | undefined;
beforeEach(() => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { slot?.lifecycle.unmount(); slot = undefined; vi.unstubAllGlobals(); });

it('reports a checkout that cannot open, and closes from the header icon', async () => {
  const onClose = vi.fn();
  slot = renderSlot<Parameters<typeof CheckoutPreview>[0], Pick<typeof rpcContract, 'openCheckout'>>({ component: CheckoutPreview },
    { target: { threadId: 'thr_example', hostId: 'host_example', path: '/trees/example' }, onOpened: () => {}, onClose },
    { rpc: { openCheckout: () => { throw new Error('Not a checkout root'); } } });
  expect((await slot.findByRole('alert')).textContent).toBe('Not a checkout root');
  const close = slot.getByRole('button', { name: 'Close' });
  expect(close.textContent).toBe('');
  act(() => close.click());
  expect(onClose).toHaveBeenCalledOnce();
});
