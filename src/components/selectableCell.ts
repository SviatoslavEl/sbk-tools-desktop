import type { MouseEvent } from "react";

type CellEvent = MouseEvent<HTMLButtonElement>;
const press = new WeakMap<HTMLButtonElement, { x: number; y: number }>();

function rememberPress(event: CellEvent) {
  press.set(event.currentTarget, { x: event.clientX, y: event.clientY });
}

// A drag inside a button also produces a click in Chromium. A stationary
// click on a prior selection and keyboard activation should still work.
export function selectableCell(action: () => void) {
  return {
    onMouseDown: rememberPress,
    onClick(event: CellEvent) {
      if (event?.detail > 0) {
        const button = event.currentTarget;
        const start = press.get(button);
        press.delete(button);
        if (start && (start.x !== event.clientX || start.y !== event.clientY)) {
          const selection = button.ownerDocument.getSelection();
          if (selection && !selection.isCollapsed && selection.containsNode(button, true)) return;
        }
      }
      action();
    },
  };
}
