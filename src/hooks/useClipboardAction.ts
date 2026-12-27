import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { writeClipboardText } from "../lib/clipboard";

// In the WebView, invalidate an old operation as the new field is committed,
// before any late rejection can focus or select the replacement value.
const useCommitEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

type CopyOptions = {
  write?: (text: string) => Promise<void>;
  onResult?: (copied: boolean) => void;
  id?: string;
};

export function useClipboardAction(source: unknown, context?: unknown) {
  const operation = useRef<symbol | null>(null);
  const [result, setResult] = useState<{ status: "pending" | "copied" | "failed"; id?: string } | null>(null);
  function reset() {
    operation.current = null;
    setResult(null);
  }
  useCommitEffect(() => {
    reset();
    return () => { operation.current = null; };
  }, [source, context]);

  async function copy(text: string, { write = writeClipboardText, onResult, id }: CopyOptions = {}) {
    if (operation.current) return;
    // Text equality cannot distinguish an old A from a new A after A → B → A.
    const token = Symbol();
    operation.current = token;
    setResult({ status: "pending", id });
    let copied = false;
    try {
      await write(text);
      copied = true;
    } catch { /* The owning control offers its own manual copy instructions. */ }
    if (operation.current !== token) return;
    operation.current = null;
    setResult({ status: copied ? "copied" : "failed", id });
    onResult?.(copied);
  }

  return {
    copy, reset, pending: result?.status === "pending", copied: result?.status === "copied",
    failed: result?.status === "failed", id: result?.id,
  };
}
