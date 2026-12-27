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

  if (typeof Element !== "undefined" && event.target instanceof Element) {
    // Choice controls do not edit text. Search must work after selecting a
    // table row. Keep Undo local and respect all dialog and field boundaries.
    const choice = code === "KeyK" && event.target.tagName === "INPUT" &&
      ["checkbox", "radio", "button"].includes((event.target as HTMLInputElement).type);
    if (!choice && event.target.closest("input")) return false;
    if (event.target.closest('textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])')) return false;
  }
  return typeof document === "undefined" ||
    !document.querySelector(':is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [hidden] *)');
}
