type ShortcutEvent = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey" |
  "repeat" | "defaultPrevented" | "key" | "code" | "target"> & {
  isComposing?: boolean;
  nativeEvent?: KeyboardEvent;
};

// React forwards composition state on nativeEvent. Keep both handlers in
// the bubble phase so text editors and dialogs can consume a shortcut first.
export function matchesWorkspaceShortcut(event: ShortcutEvent, code: "KeyK" | "KeyZ"): boolean {
  if (event.defaultPrevented || event.nativeEvent?.defaultPrevented || event.repeat ||
    event.isComposing || event.nativeEvent?.isComposing || event.altKey ||
    !(event.ctrlKey || event.metaKey) || (code === "KeyK" && event.shiftKey)) return false;

  const key = event.key.toLowerCase();
  const fallback = !event.code || event.code === "Unidentified";
  if (event.code !== code && key !== (code === "KeyK" ? "k" : "z") &&
    !(fallback && key === (code === "KeyK" ? "л" : "я"))) return false;

  if (typeof Element !== "undefined" && event.target instanceof Element &&
    event.target.closest('input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])')) return false;
  return typeof document === "undefined" ||
    !document.querySelector(':is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [hidden] *)');
}
