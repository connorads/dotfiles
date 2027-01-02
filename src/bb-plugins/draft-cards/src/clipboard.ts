import {
  experimental_copyToClipboard,
  type ExperimentalClipboardContent,
} from '@get-bb/plugin-sdk/app';
import type { ClipboardPayload } from './types.ts';

function toSdkClipboardContent(payload: ClipboardPayload): ExperimentalClipboardContent {
  return payload.html === undefined
    ? { text: payload.text }
    : { text: payload.text, html: payload.html };
}

function writeViaCopyEvent(payload: ClipboardPayload): boolean {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof document.execCommand !== 'function'
  ) {
    return false;
  }

  let handled = false;
  const onCopy = (event: ClipboardEvent): void => {
    const data = event.clipboardData;
    if (!data) return;
    data.setData('text/plain', payload.text);
    if (payload.html !== undefined) {
      data.setData('text/html', payload.html);
    }
    if (payload.custom) {
      for (const [mime, value] of Object.entries(payload.custom)) {
        data.setData(mime, value);
      }
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    handled = true;
  };

  window.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy') && handled;
  } catch {
    return false;
  } finally {
    window.removeEventListener('copy', onCopy, true);
  }
}

export type ClipboardWriteResult = 'copied' | 'fallback' | 'failed';

/**
 * Writes clipboard payloads, using a synchronous `copy` event when custom MIME
 * types such as `slack/texty` are present (the async Clipboard API and BB's
 * SDK writer cannot set bare custom MIME types), then falling back to BB's
 * `experimental_copyToClipboard`.
 */
export async function writeClipboard(payload: ClipboardPayload): Promise<ClipboardWriteResult> {
  const hasCustom = Boolean(payload.custom && Object.keys(payload.custom).length > 0);
  if (hasCustom && writeViaCopyEvent(payload)) {
    return 'copied';
  }
  const ok = await experimental_copyToClipboard(toSdkClipboardContent(payload));
  if (!ok) return 'failed';
  return hasCustom ? 'fallback' : 'copied';
}
