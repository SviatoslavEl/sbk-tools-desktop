import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";

const lastPreview = "sbk-tools:last-scanner-use";
const recent = 7 * 24 * 60 * 60 * 1000;

export function rememberPreviewUse() {
  // A local timestamp only. Do not retain document details, paths or images.
  try { localStorage.setItem(lastPreview, String(Date.now())); } catch { /* Optional optimization. */ }
}

export function preparePreviewWorker(background = false) {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window) || networkAccessIsPaused()) return;
  void invoke<void>("scanner_prepare_preview", { background }).catch(() => undefined);
}

export function prepareAfterDashboardPaint() {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window) || !window.requestAnimationFrame) return;
  try {
    const age = Date.now() - Number(localStorage.getItem(lastPreview));
    if (!(age >= 0 && age < recent)) return;
  } catch { return; }
  // An idle slot after the home screen appears. On WebKit without idle
  // callbacks, the second frame still gives the dashboard a paint first.
  let idle: number | undefined;
  const start = () => { if (!document.hidden) preparePreviewWorker(true); };
  let frame = window.requestAnimationFrame(() => {
    if (window.requestIdleCallback) idle = window.requestIdleCallback(start);
    else frame = window.requestAnimationFrame(start);
  });
  return () => {
    window.cancelAnimationFrame(frame);
    if (idle !== undefined) window.cancelIdleCallback(idle);
  };
}
