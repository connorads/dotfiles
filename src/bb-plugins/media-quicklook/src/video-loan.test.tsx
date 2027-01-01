// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { borrowVideo } from './video-loan.ts';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Reflect.deleteProperty(Element.prototype, 'moveBefore');
});

function scene() {
  document.body.innerHTML = '<div id="chat"><p>before</p><video controls></video><p>after</p></div><div id="stage"></div>';
  const video = document.querySelector('video');
  const chat = document.querySelector<HTMLElement>('#chat');
  const stage = document.querySelector<HTMLElement>('#stage');
  if (!video || !chat || !stage) throw new Error('scene');
  video.play = vi.fn(() => Promise.resolve());
  video.pause = vi.fn();
  return { video, chat, stage };
}
const order = (chat: Element) => [...chat.children].map(child => child.textContent || child.tagName);

/** jsdom has no moveBefore, so this stands in for the browser's atomic move. */
function installMoveBefore() {
  const move = vi.fn(function (this: Element, node: Node, before: Node | null) { this.insertBefore(node, before); });
  Object.defineProperty(Element.prototype, 'moveBefore', { value: move, configurable: true });
  return move;
}

describe('borrowVideo', () => {
  test('moves the live element with moveBefore, both ways, and never restarts it', () => {
    const move = installMoveBefore();
    const { video, chat, stage } = scene();
    const loan = borrowVideo(video, stage);
    expect(video.parentElement).toBe(stage);
    expect(order(chat)).toEqual(['before', 'DIV', 'after']);
    loan.giveBack();
    expect(order(chat)).toEqual(['before', 'VIDEO', 'after']);
    expect(document.querySelector('video')).toBe(video);
    expect(move).toHaveBeenCalledTimes(2);
    expect(Reflect.get(video, 'play')).not.toHaveBeenCalled();
  });

  test('without moveBefore, restores the time and resumes what was playing', () => {
    const { video, stage } = scene();
    let time = 4.2;
    Object.defineProperty(video, 'currentTime', { get: () => time, set: (value: number) => { time = value; } });
    Object.defineProperty(video, 'paused', { get: () => false });
    const append = stage.insertBefore.bind(stage);
    stage.insertBefore = <T extends Node>(node: T, before: Node | null) => { time = 0; return append(node, before); };
    borrowVideo(video, stage);
    expect(time).toBe(4.2);
    expect(Reflect.get(video, 'play')).toHaveBeenCalled();
  });

  test('holds the video\'s place at its size', () => {
    const { video, chat, stage } = scene();
    video.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180);
    borrowVideo(video, stage);
    const holder = chat.children[1];
    expect(holder instanceof HTMLElement && [holder.style.width, holder.style.height]).toEqual(['320px', '180px']);
  });

  test('hides the page\'s own controls while borrowed', () => {
    const { video, stage } = scene();
    const loan = borrowVideo(video, stage);
    expect(video.controls).toBe(false);
    loan.giveBack();
    expect(video.controls).toBe(true);
  });

  test('drops the video when the message it came from is gone', () => {
    const { video, chat, stage } = scene();
    const loan = borrowVideo(video, stage);
    chat.remove();
    loan.giveBack();
    expect(video.isConnected).toBe(false);
    expect(Reflect.get(video, 'pause')).toHaveBeenCalled();
  });

  test('puts back the methods the parent had of its own', () => {
    const { video, chat, stage } = scene();
    const own = <T extends Node>(child: T): T => { Node.prototype.removeChild.call(chat, child); return child; };
    chat.removeChild = own;
    borrowVideo(video, stage).giveBack();
    expect(Reflect.get(chat, 'removeChild')).toBe(own);
    expect(Object.hasOwn(chat, 'insertBefore')).toBe(false);
  });

  test('React can remove or reorder around a borrowed video without crashing', () => {
    const Chat = ({ clip, intro }: { clip: boolean; intro: boolean }) => <div>{intro ? <p key="intro">intro</p> : null}{clip ? <video key="clip" /> : null}</div>;
    const view = render(<Chat clip intro={false} />);
    const stage = document.body.appendChild(document.createElement('div'));
    const video = view.container.querySelector('video');
    if (!video) throw new Error('no video');
    video.pause = vi.fn();
    const loan = borrowVideo(video, stage);
    view.rerender(<Chat clip intro />);
    expect([...(view.container.firstElementChild?.children ?? [])].map(child => child.tagName)).toEqual(['P', 'DIV']);
    view.rerender(<Chat clip={false} intro />);
    expect(view.container.textContent).toBe('intro');
    loan.giveBack();
    expect(video.isConnected).toBe(false);
    expect(view.container.querySelector('video')).toBeNull();
  });
});
