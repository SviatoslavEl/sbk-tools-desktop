import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAfterDashboardPaint, rememberPreviewUse } from "./previewWarmup";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), paused: false }));
vi.mock("../../lib/networkDiagnostics", () => ({
  invoke: bridge.invoke,
  networkAccessIsPaused: () => bridge.paused,
}));

let frame: (() => void) | undefined, idle: (() => void) | undefined;
let timestamp: string | null;
beforeEach(() => {
  frame = idle = undefined;
  bridge.invoke.mockReset().mockResolvedValue(undefined);
  bridge.paused = false;
  timestamp = null;
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("window", {
    __TAURI_INTERNALS__: {},
    requestAnimationFrame: (cb: () => void) => { frame = cb; return 1; },
    cancelAnimationFrame: () => { frame = undefined; },
    requestIdleCallback: (cb: () => void) => { idle = cb; return 2; },
    cancelIdleCallback: () => { idle = undefined; },
  });
  vi.stubGlobal("localStorage", {
    getItem: () => timestamp,
    setItem: (key: string, value: string) => {
      expect(key).toBe("sbk-tools:last-scanner-use");
      timestamp = value;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("scanner warm-up without document or workspace access", () => {
  it("only starts for recent users after dashboard paint and idle time", () => {
    prepareAfterDashboardPaint();
    expect(frame).toBeUndefined();
    rememberPreviewUse();
    expect(timestamp).toMatch(/^\d+$/);
    prepareAfterDashboardPaint(); frame!();
    expect(bridge.invoke).not.toHaveBeenCalled();
    idle!();
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("scanner_prepare_preview", { background: true });
  });
  it("uses a second paint when WebKit has no idle callbacks", () => {
    Reflect.deleteProperty(window, "requestIdleCallback");
    rememberPreviewUse(); prepareAfterDashboardPaint(); frame!();
    expect(bridge.invoke).not.toHaveBeenCalled();
    frame!();
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("scanner_prepare_preview", { background: true });
  });
  it("does not start after navigation away, when hidden, or while paused", () => {
    rememberPreviewUse();
    const stop = prepareAfterDashboardPaint();
    frame!(); stop!();
    expect(idle).toBeUndefined();
    prepareAfterDashboardPaint(); frame!(); bridge.paused = true; idle!();
    bridge.paused = false; vi.stubGlobal("document", { hidden: true });
    prepareAfterDashboardPaint(); frame!(); idle!();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
  it("does not prepare after a week or with a malformed local preference", () => {
    for (timestamp of ["", "NaN", String(Date.now() - 8 * 86400000), String(Date.now() + 86400000)]) {
      prepareAfterDashboardPaint();
      expect(frame).toBeUndefined();
    }
  });
});
