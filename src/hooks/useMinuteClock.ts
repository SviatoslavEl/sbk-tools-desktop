import { useEffect, useState } from "react";

/** Calendar and deadline displays follow the boundary of the minute and wake from sleep. */
export function useMinuteClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(refresh, 60_000 - (Date.now() % 60_000));
    }
    function refresh() {
      clearTimeout(timer);
      setNow(new Date());
      schedule();
    }
    schedule();
    window.addEventListener("focus", refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return now;
}
