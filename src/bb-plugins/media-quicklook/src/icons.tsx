import type { ReactNode } from 'react';

const Glyph = ({ children }: { children: ReactNode }) => <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"
  strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;

export const PreviousIcon = () => <Glyph><path d="M10 3.5 5.5 8l4.5 4.5" /></Glyph>;
export const NextIcon = () => <Glyph><path d="M6 3.5 10.5 8 6 12.5" /></Glyph>;
export const PlayIcon = () => <Glyph><path d="M5 3.2v9.6L12.6 8z" fill="currentColor" /></Glyph>;
export const PauseIcon = () => <Glyph><path d="M5.5 3.5v9M10.5 3.5v9" strokeWidth="2.2" /></Glyph>;
export const SoundIcon = () => <Glyph><path d="M2.5 6v4H5l3.5 2.8V3.2L5 6zM11 6a3 3 0 0 1 0 4M12.8 4.2a5.5 5.5 0 0 1 0 7.6" /></Glyph>;
export const MutedIcon = () => <Glyph><path d="M2.5 6v4H5l3.5 2.8V3.2L5 6zM11 6.2l3 3.6M14 6.2l-3 3.6" /></Glyph>;
export const ZoomOutIcon = () => <Glyph><path d="M3.5 8h9" /></Glyph>;
export const ZoomInIcon = () => <Glyph><path d="M3.5 8h9M8 3.5v9" /></Glyph>;
export const CloseIcon = () => <Glyph><path d="m4 4 8 8M12 4l-8 8" /></Glyph>;
export const MessageIcon = () => <Glyph><path d="M2.5 3h11v8H7.2l-2.7 2.4V11h-2z" /></Glyph>;
export const DiagramIcon = () => <Glyph><path d="M2 6h4v4H2zM10 2.5h4v4h-4zM10 9.5h4v4h-4zM6 8h2M10 4.5H8v7h2" /></Glyph>;
export const PageIcon = () => <Glyph><path d="M2.5 3h11v10h-11zM2.5 6h11" /></Glyph>;
export const MediaIcon = () => <Glyph><path d="M2.5 2.5h5v7h-5zM9.5 2.5h4v4h-4zM9.5 8.5h4v5h-4zM2.5 11.5h5v2h-5z" /></Glyph>;
