import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { runSubmissionWorker, type SubmissionCommand, type SubmissionProgress } from "./submissionWorker";

export function useSubmissionJob() {
  const active = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<SubmissionProgress>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let subscribed = true;
    let unlisten: (() => void) | undefined;
    void listen<{ jobId: string; event: SubmissionProgress & { type: string } }>("scanner-progress", ({ payload }) => {
      if (subscribed && payload.jobId === active.current && payload.event.type === "progress") setProgress(payload.event);
    }).then((stop) => { if (subscribed) unlisten = stop; else stop(); }).catch(() => undefined);
    return () => { subscribed = false; unlisten?.(); };
  }, []);
  async function run<T>(label: string, operation: SubmissionCommand, config: Record<string, unknown>) {
    if (active.current) return undefined;
    const jobId = crypto.randomUUID();
    active.current = jobId;
    setBusy(true);
    setError("");
    setProgress(undefined);
    try {
      return await runSubmissionWorker<T>(label, operation, config, jobId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return undefined;
    } finally {
      active.current = null;
      setBusy(false);
    }
  }
  return { busy, progress, error, setError, run };
}
