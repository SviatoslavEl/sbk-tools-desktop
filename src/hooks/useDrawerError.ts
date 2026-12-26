import { useEffect, useRef, useState } from "react";

export function useDrawerError() {
  const panel = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<{ message: string; reveal: boolean } | null>(null);
  // A retry can fail with exactly the same message after the user scrolls away.
  const setError = (message: string, reveal = true) => setFailure(message ? { message, reveal } : null);
  useEffect(() => {
    if (!failure?.reveal || !panel.current) return;
    panel.current.focus({ preventScroll: true });
    panel.current.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
  }, [failure]);
  return [failure?.message ?? "", setError, panel] as const;
}
