import type { ReactNode } from 'react';

const ZOOM_STEP = 1.25;

export interface GraphZoomButtonsProps {
  percent: number;
  onZoom: (factor: number) => void;
  onReset: () => void;
  className?: string;
  children?: ReactNode;
}

export function GraphZoomButtons({ percent, onZoom, onReset, className = '', children }: GraphZoomButtonsProps) {
  return (
    <div className={`obs-vault-zoom ${className}`} role="group" aria-label="Graph zoom controls">
      <button type="button" className="obs-zoom-btn" aria-label="Zoom out" onClick={() => onZoom(1 / ZOOM_STEP)}>
        −
      </button>
      <button type="button" className="obs-zoom-pct" aria-label="Reset zoom" title="Reset zoom" onClick={onReset}>
        {percent}%
      </button>
      <button type="button" className="obs-zoom-btn" aria-label="Zoom in" onClick={() => onZoom(ZOOM_STEP)}>
        +
      </button>
      {children}
    </div>
  );
}
