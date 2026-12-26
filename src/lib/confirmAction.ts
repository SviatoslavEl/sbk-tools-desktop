import { confirm as nativeConfirm } from "@tauri-apps/plugin-dialog";

let confirming = false;

// On desktop the injected window.confirm returns a promise, not a boolean.
// Only an explicit positive response can authorise a change.
export async function confirmAction(question: string): Promise<boolean> {
  if (confirming) return false;
  confirming = true;
  try {
    const answer = "__TAURI_INTERNALS__" in window
      ? await nativeConfirm(question, { title: "СБК Инструменты", kind: "warning" })
      : await window.confirm(question);
    return answer === true;
  } catch {
    return false;
  } finally {
    confirming = false;
  }
}
