/**
 * Moves a playing video out of the page and back. `moveBefore` keeps the element's decoder, so it never
 * restarts. Browsers without it reload the element, so the loan puts its time and state back.
 */
export interface VideoLoan {
  /** Keeps the video's place in the page. */
  readonly holder: HTMLElement;
  giveBack(): void;
}

type Mover = (node: Node, before: Node | null) => void;

function atomicMove(parent: Element): Mover | null {
  const move: unknown = Reflect.get(parent, 'moveBefore');
  return typeof move === 'function' ? (node, before) => { Reflect.apply(move, parent, [node, before]); } : null;
}

function relocate(video: HTMLVideoElement, parent: Element, before: Node | null) {
  const move = atomicMove(parent);
  // `moveBefore` throws when either side is detached.
  if (move && video.isConnected && parent.isConnected) {
    try { move(video, before); return; } catch { /* Take the slower route below. */ }
  }
  const { currentTime, muted, volume, playbackRate, paused, ended } = video;
  parent.insertBefore(video, before);
  const restore = () => { if (Math.abs(video.currentTime - currentTime) > 0.05) video.currentTime = currentTime; };
  video.muted = muted;
  video.volume = volume;
  video.playbackRate = playbackRate;
  restore();
  if (video.readyState === 0) video.addEventListener('loadedmetadata', restore, { once: true });
  if (!paused && !ended) void video.play().catch(() => { /* The user can press play. */ });
}

/**
 * React removes a node through the parent it rendered it in, and throws when the node is elsewhere.
 * While the video is away, its placeholder answers for it.
 */
function standIn(parent: Element, video: Node, holder: Node): () => void {
  const own = (['removeChild', 'insertBefore'] as const).map(name => [name, Object.getOwnPropertyDescriptor(parent, name)] as const);
  const removeChild = parent.removeChild.bind(parent);
  const insertBefore = parent.insertBefore.bind(parent);
  parent.removeChild = <T extends Node>(child: T): T => {
    if (child !== video) return removeChild(child);
    if (holder.parentNode === parent) removeChild(holder);
    return child;
  };
  parent.insertBefore = <T extends Node>(node: T, before: Node | null): T => {
    const anchor = before === video && holder.parentNode === parent ? holder : before;
    if (node !== video) return insertBefore(node, anchor);
    insertBefore(holder, anchor);
    return node;
  };
  return () => {
    for (const [name, before] of own) {
      if (before) Object.defineProperty(parent, name, before);
      else Reflect.deleteProperty(parent, name);
    }
  };
}

export function borrowVideo(video: HTMLVideoElement, stage: Element): VideoLoan {
  const parent = video.parentElement;
  const { width, height } = video.getBoundingClientRect();
  const { controls } = video;
  const holder = document.createElement('div');
  holder.className = `${video.className} mq-holder`.trim();
  holder.setAttribute('aria-hidden', 'true');
  holder.style.width = `${width}px`;
  holder.style.height = `${height}px`;
  holder.style.objectFit = getComputedStyle(video).objectFit;
  const release = parent ? standIn(parent, video, holder) : null;
  if (parent) Element.prototype.insertBefore.call(parent, holder, video);
  relocate(video, stage, null);
  video.controls = false;

  let done = false;
  return {
    holder,
    giveBack() {
      if (done) return;
      done = true;
      release?.();
      video.controls = controls;
      if (holder.isConnected && holder.parentElement) {
        relocate(video, holder.parentElement, holder);
        holder.remove();
        return;
      }
      video.pause();
      video.remove();
      holder.remove();
    },
  };
}
