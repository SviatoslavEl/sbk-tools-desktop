import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyNetworkAccessStatus, type NetworkPhase } from "../../lib/networkDiagnostics";
import { DeviceHub } from "../collaboration/Collaboration";
import { MeshCentral, MeshPortalPanel } from "./MeshCentral";
import {
  closeMeshPortal, forgetMeshAddress, latestMeshStatus, meshOrigin, openMeshDownloads, openMeshPortal,
  readMeshAddress, readMeshStatus, rememberMeshAddress, watchMeshPortal, type MeshStatus,
} from "./meshCentralPortal";
import { serverProfileKey } from "./serverProfile";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const origin = "https://mesh.example.org";
const closed: MeshStatus = { platform: "windows", open: false, origin: null, received: 0, notice: null, revision: 1 };
const opened: MeshStatus = { ...closed, platform: "macos", open: true, origin, revision: 2 };

function network(phase: NetworkPhase) {
  applyNetworkAccessStatus({ phase, activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}

function render(status: MeshStatus, paused = false, stale = false) {
  return renderToStaticMarkup(createElement(MeshPortalPanel, { status, paused, stale, onUpdate: vi.fn() }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  network("connected");
  vi.resetAllMocks();
});

describe("MeshCentral origin", () => {
  it("accepts only a single public HTTPS origin and passes no other options to native code", async () => {
    expect(meshOrigin("https://8.8.8.8:443/")).toBe("https://8.8.8.8");
    expect(meshOrigin("https://my-mesh.example.org")).toBe("https://my-mesh.example.org");
    await openMeshPortal("  HTTPS://MESH.Example.ORG:443/ ");
    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith("mesh_portal_open", { origin });
  });

  it("rejects credentials, non-root paths, unusual ports and disguised or private targets before storage or launch", () => {
    const setItem = vi.fn();
    vi.stubGlobal("window", { localStorage: { setItem } });
    for (const address of [
      "", "mesh.example.org", "http://mesh.example.org", origin + "?", origin + "#token",
      origin + "/devices", origin + "//", origin + "/./", origin + ":8080", origin + ":0443",
      "https://name:secret@mesh.example.org", "https://@mesh.example.org", "https://mesh.example.org\\",
      "https://host%2eexample.org", "https://host\n.example.org", "https://bad-.example.org",
      "https://localhost", "https://router.local", "https://mesh.internal", "https://a..org",
      "https://[::1]", "https://127.0.0.1", "https://127.1", "https://0177.0.0.1", "https://2130706433",
      "https://0x7f.0.0.1", "https://10.1.1.1", "https://192.168.3.1", "https://198.51.100.10",
      "https://169.254.169.254", "https://100.64.1.1", "https://224.0.0.1", "https://300.0.0.1",
    ]) {
      expect(meshOrigin(address), address).toBeNull();
      expect(() => openMeshPortal(address)).toThrow("адрес");
      rememberMeshAddress(address, true, { ...opened, origin: address });
    }
    expect(nativeInvoke).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("keeps the optional address separate from RustDesk and never accepts invalid saved data", () => {
    const stored = new Map([[serverProfileKey, JSON.stringify({ host: "rd.example.org", key: "not-an-address" })]]);
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => stored.get(key), setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    } });
    expect(readMeshAddress()).toBe("");
    expect(render(closed)).not.toMatch(/rd\.example|not-an-address|checked=""/);
    expect(stored.size).toBe(1);
    rememberMeshAddress(origin, false, opened);
    rememberMeshAddress(origin, true, closed);
    rememberMeshAddress(origin, true, { ...opened, origin: "https://other.example.org" });
    expect(readMeshAddress()).toBe("");
    rememberMeshAddress("https://mEsh.example.org:443/", true, opened);
    expect(readMeshAddress()).toBe(origin);
    expect(render(closed)).toContain('checked=""');
    const savedKey = [...stored.keys()].find(key => key !== serverProfileKey)!;
    expect(stored.get(savedKey)).toBe(origin);
    stored.set(savedKey, origin + "/?token=secret");
    expect(readMeshAddress()).toBe("");
    expect(render(closed)).not.toContain("secret");
    forgetMeshAddress();
    expect([...stored.keys()]).toEqual([serverProfileKey]);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
});

describe("MeshCentral portal controls", () => {
  it("offers SBK Remote first while retaining both operators and discussion", () => {
    const html = renderToStaticMarkup(createElement(DeviceHub));
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*СБК Remote.*aria-pressed="false"[^>]*>.*MeshCentral.*aria-pressed="false"[^>]*>.*RustDesk.*Совместная работа/);
    expect(renderToStaticMarkup(createElement(MeshCentral))).toContain("настольном приложении");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it.each(["windows", "macos"])("offers a blank address and no credentials on %s", platform => {
    const form = render({ ...closed, platform });
    expect(form).toContain("Открыть портал");
    expect(form).toContain("Открытие портала не даёт доступа");
    expect(form).toContain("MeshCentral Assistant");
    expect(form).toContain("показ рабочего стола и отдельно — доступ к файлам");
    expect(form).toContain("повторного доступа на 5 минут снятым");
    expect(form).toContain("СБК не открывает их автоматически");
    expect(form.match(/<input/g)).toHaveLength(2);
    expect(form).toMatch(/<input[^>]*inputMode="url"[^>]*value=""/i);
    expect(form).not.toMatch(/checked=""|type="password"|RustDesk|<iframe/);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it("displays the current window origin without implying a session and leaves close available on pause", () => {
    const html = render({ ...opened, notice: "blocked", received: 2 }, true);
    expect(html).toContain("Окно MeshCentral открыто");
    expect(html).toContain(origin);
    expect(html).toContain("Проверьте вход и состояние сеанса");
    expect(html).toContain("заблокировала переход");
    expect(html).toContain("Получено файлов — 2");
    expect(html).not.toContain("<input");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Вернуться к порталу/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Открыть загрузки/);
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*data-network-offline-allowed="true">Закрыть окно/);
    expect(render(opened, false, true)).not.toContain("Окно MeshCentral открыто");
    expect(render({ ...closed, notice: "downloadFailed" })).toContain("Не удалось сохранить файл");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it("allows only status and close during a pause, with no automatic reopen on reconnect", async () => {
    network("disconnected");
    await expect(openMeshPortal(origin)).rejects.toThrow("приостановлена");
    await expect(openMeshDownloads()).rejects.toThrow("приостановлена");
    await readMeshStatus();
    await closeMeshPortal();
    network("connected");
    await openMeshDownloads();
    expect(vi.mocked(nativeInvoke).mock.calls).toEqual([
      ["mesh_portal_status", undefined], ["mesh_portal_close", undefined], ["mesh_portal_downloads", undefined],
    ]);
  });

  it("keeps the latest close and download count when older responses arrive late", () => {
    const complete = { ...closed, received: 1, revision: 4 };
    expect(latestMeshStatus(null, opened)).toEqual(opened);
    expect(latestMeshStatus(opened, complete)).toEqual(complete);
    expect(latestMeshStatus(complete, opened)).toEqual(complete);
  });

  it("only observes status on mount and focus, ignores superseded failures and removes both listeners", async () => {
    vi.stubGlobal("window", new EventTarget());
    const accept = vi.fn(), failed = vi.fn(), unlisten = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlisten);
    vi.mocked(nativeInvoke).mockResolvedValueOnce(closed).mockRejectedValueOnce(new Error("delayed"));
    const stop = watchMeshPortal(accept, failed);
    await vi.waitFor(() => expect(accept).toHaveBeenCalledExactlyOnceWith(closed));
    expect(listen).toHaveBeenCalledExactlyOnceWith("mesh-portal-changed", expect.any(Function));
    const changed = vi.mocked(listen).mock.calls[0][1];
    window.dispatchEvent(new Event("focus"));
    changed({ event: "mesh-portal-changed", id: 1, payload: opened });
    expect(accept).toHaveBeenLastCalledWith(opened);
    await Promise.resolve();
    expect(failed).not.toHaveBeenCalled();
    stop();
    window.dispatchEvent(new Event("focus"));
    changed({ event: "mesh-portal-changed", id: 2, payload: closed });
    await Promise.resolve();
    expect(accept).toHaveBeenCalledTimes(2);
    expect(unlisten).toHaveBeenCalledOnce();
    expect(vi.mocked(nativeInvoke).mock.calls).toEqual([
      ["mesh_portal_status", undefined], ["mesh_portal_status", undefined],
    ]);
  });
});
