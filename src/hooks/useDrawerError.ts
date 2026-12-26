import { useEffect, useRef, useState } from "react";

export function useDrawerError() {
  const panel = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState("");
  const [focusRequest, requestFocus] = useState(0);
  // A retry can fail with exactly the same message after the user scrolls away.
  // Background alerts, e.g. history loading, should not interrupt typing.
  const setError = (text: string, reveal = true) => {
    setMessage(text);
    if (text && reveal) requestFocus(value => value + 1);
  };
  useEffect(() => {
    if (!focusRequest || !panel.current) return;
    panel.current.focus({ preventScroll: true });
    panel.current.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
  }, [focusRequest]);
  return [message, setError, panel] as const;
}
