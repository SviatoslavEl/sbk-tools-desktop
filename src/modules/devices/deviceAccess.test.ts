import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { applyNetworkAccessStatus, type NetworkPhase } from "../../lib/networkDiagnostics";
import { deviceAction, latestStatus, readDeviceStatus, type DeviceStatus } from "./deviceAccess";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function network(phase: NetworkPhase) {
  applyNetworkAccessStatus({ phase, activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}

afterEach(() => {
  network("connected");
  vi.resetAllMocks();
});

describe("My devices", () => {
  it.each(["rustdesk", "kontur"] as const)("only opens %s on an explicit action", async (provider) => {
    await readDeviceStatus();
    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith("device_access_status", undefined);
    for (const target of ["operator", "client", "browser"] as const) {
      await deviceAction(target, provider);
      expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_open", { provider, target });
    }
  });

  it("can close the operator when disconnected and resumes after a reconnect", async () => {
    network("disconnected");
    for (const action of ["operator", "browser", "downloads", "client"] as const) {
      await expect(deviceAction(action, "rustdesk")).rejects.toThrow("приостановлена");
    }
    await readDeviceStatus();
    await deviceAction("close", "rustdesk");
    expect(vi.mocked(nativeInvoke).mock.calls).toEqual([
      ["device_access_status", undefined], ["device_access_close", undefined],
    ]);
    network("connected");
    await deviceAction("downloads", "rustdesk");
    expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_downloads", undefined);
  });

  it("does not reopen a closed window or lose downloads on a delayed callback", () => {
    const active: DeviceStatus = { platform: "macos", window: "kontur", revision: 1, received: 0, notice: null };
    const closed: DeviceStatus = { ...active, window: null, revision: 3, received: 1 };
    expect(latestStatus(null, active)).toEqual(active);
    expect(latestStatus(active, closed)).toEqual(closed);
    expect(latestStatus(closed, active)).toEqual(closed);
  });
});
