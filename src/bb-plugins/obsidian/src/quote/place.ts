export interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface ToolbarSpace {
  readonly selection: Box;
  /** The part of the note on screen. */
  readonly view: Box;
  readonly size: { readonly width: number; readonly height: number };
  readonly lineHeight: number;
  readonly backward: boolean;
}

const GAP = 8;
const SHORT_LINES = 3.5;

/** Above a short selection. Beside the end the pointer left for a tall one, or wherever fits. */
export function placeToolbar({ selection, view, size, lineHeight, backward }: ToolbarSpace): { left: number; top: number } {
  const above = selection.top - size.height - GAP;
  const below = selection.bottom + GAP;
  const fits = (top: number) => top >= view.top + GAP && top + size.height <= view.bottom - GAP;
  const isShort = selection.bottom - selection.top < lineHeight * SHORT_LINES;
  const sides = isShort || backward ? [above, below] : [below, above];

  const centred = (selection.left + selection.right - size.width) / 2;
  const rightmost = view.right - size.width - GAP;
  return {
    left: Math.max(view.left + GAP, Math.min(centred, rightmost)),
    top: sides.find(fits) ?? view.bottom - size.height - GAP,
  };
}
