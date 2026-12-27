import { invoke } from "@tauri-apps/api/core";
import { applicationBuild } from "./buildInfo";

type ClipboardWindow = Window & {
  chrome?: { webview?: unknown };
  __TAURI_INTERNALS__?: {
    invoke?: unknown;
    metadata?: { currentWindow?: { label?: string } };
  };
};

export const manualCopyHint = "Буфер обмена недоступен. Выделите текст и скопируйте вручную.";

// WebView2 can report success when the native clipboard is locked. Its host
// object also identifies Windows in local builds without a packaged target.
export async function writeClipboardText(text: string): Promise<void> {
  try {
    const host = typeof window === "undefined" ? undefined : window as ClipboardWindow;
    const tauri = host?.__TAURI_INTERNALS__;
    const label = tauri?.metadata?.currentWindow?.label;
    const windows = Boolean(host?.chrome?.webview) || (label && applicationBuild.target.includes("-windows-"));
    if (windows) {
      if (label !== "main" || typeof tauri?.invoke !== "function") throw new Error();
      const result = await invoke<void>("write_clipboard_text", { text });
      // Tauri serializes Rust's unit result as null. No other payload is a receipt.
      if (result !== null && result !== undefined) throw new Error();
      return;
    }
    await navigator.clipboard.writeText(text);
  } catch {
    // Drop raw OS/browser errors. Never retry a rejected write through another API.
    throw new Error(manualCopyHint);
  }
}
