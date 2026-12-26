import type { MouseEventHandler } from "react";

// A drag inside a button also produces a click in Chromium. Keyboard activation
// has detail 0 and must still work while the user has a selection.
export function activateCell(action: () => void): MouseEventHandler<HTMLButtonElement> {
  return event => {
    if (event?.detail > 0) {
      const selection = event.currentTarget.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
    }
    action();
  };
}
