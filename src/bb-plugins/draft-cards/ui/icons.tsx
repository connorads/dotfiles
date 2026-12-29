import type { ReactNode } from 'react';
import type { DraftDestination } from '../src/types.ts';

const BASE_PROPS = {
  width: 14,
  height: 14,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

const DESTINATION_PATHS: Record<DraftDestination, ReactNode> = {
  linear: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M3.4 9.5 6.5 12.6" />
      <path d="M4.4 6.6 9.4 11.6" />
      <path d="M6.6 4.4 11.6 9.4" />
    </>
  ),
  pr: (
    <>
      <circle cx="4.5" cy="4" r="1.75" />
      <circle cx="4.5" cy="12" r="1.75" />
      <circle cx="11.5" cy="12" r="1.75" />
      <path d="M4.5 5.75v4.5" />
      <path d="M11.5 10.25V6.5a2.5 2.5 0 0 0-2.5-2.5H7.75" />
      <path d="M9.25 2.5 7.75 4l1.5 1.5" />
    </>
  ),
  slack: (
    <>
      <path d="M6.25 2.75 4.75 13.25" />
      <path d="M11.25 2.75 9.75 13.25" />
      <path d="M2.5 6h11" />
      <path d="M2 10h11" />
    </>
  ),
  email: (
    <>
      <rect x="2" y="3.25" width="12" height="9.5" rx="1.5" />
      <path d="m2.5 4.25 5.5 4.25 5.5-4.25" />
    </>
  ),
  whatsapp: (
    <>
      <path d="M8 2.25a5.75 5.75 0 0 0-4.95 8.68L2.25 13.75l2.9-.76A5.75 5.75 0 1 0 8 2.25Z" />
      <path d="M6.1 6.35c.25-.25.55-.2.75.08l.45.7c.15.22.1.52-.1.7l-.28.25a3.3 3.3 0 0 0 1.4 1.4l.25-.28c.18-.2.48-.25.7-.1l.7.45c.28.2.33.5.08.75-.4.4-1.05.55-1.65.3-1.45-.58-2.62-1.75-3.2-3.2-.25-.6-.1-1.25.3-1.65Z" />
    </>
  ),
  linkedin: (
    <>
      <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2" />
      <path d="M5.25 7.25v3.5" />
      <circle cx="5.25" cy="5.1" r="0.5" fill="currentColor" stroke="none" />
      <path d="M8 10.75v-3.5m0 1.25a1.5 1.5 0 0 1 3 0v2.25" />
    </>
  ),
  generic: (
    <>
      <path d="M4 2.25h5.5L12.75 5.5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z" />
      <path d="M9.5 2.25V5.5h3.25" />
      <path d="M5.5 8.25h5" />
      <path d="M5.5 10.75h3.5" />
    </>
  ),
};

export function MarkdownIcon() {
  return (
    <svg {...BASE_PROPS}>
      <rect x="1.75" y="3" width="12.5" height="10" rx="1.75" />
      <path d="M4.25 10.5v-5l2 2.25 2-2.25v5" />
      <path d="M11.5 5.5v4.75m0 0-1.5-1.5m1.5 1.5 1.5-1.5" />
    </svg>
  );
}

export function UserGlyphIcon() {
  return (
    <svg {...BASE_PROPS} width={16} height={16}>
      <circle cx="8" cy="5.75" r="2.5" />
      <path d="M3.25 13.25a4.75 4.75 0 0 1 9.5 0" />
    </svg>
  );
}

export function CopyIcon({ size = 12 }: { readonly size?: number } = {}) {
  return (
    <svg {...BASE_PROPS} width={size} height={size}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3.5 10.5H3A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5" />
    </svg>
  );
}

export function CheckIcon({ size = 12 }: { readonly size?: number } = {}) {
  return (
    <svg {...BASE_PROPS} width={size} height={size} strokeWidth={1.75}>
      <path d="M3.25 8.5 6.5 11.75 12.75 4.5" />
    </svg>
  );
}

export function WarningIcon({ size = 12 }: { readonly size?: number } = {}) {
  return (
    <svg {...BASE_PROPS} width={size} height={size}>
      <path d="M7.15 2.75a1 1 0 0 1 1.7 0l5.15 9a1 1 0 0 1-.85 1.5H2.85a1 1 0 0 1-.85-1.5l5.15-9Z" />
      <path d="M8 6.25v3" />
      <circle cx="8" cy="11.15" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function TaskCheckIcon() {
  return (
    <svg {...BASE_PROPS} width={10} height={10} strokeWidth={2.2}>
      <path d="M3.25 8.5 6.5 11.75 12.75 4.5" />
    </svg>
  );
}

export function DestinationIcon({ destination }: { readonly destination: DraftDestination }) {
  return <svg {...BASE_PROPS}>{DESTINATION_PATHS[destination]}</svg>;
}
