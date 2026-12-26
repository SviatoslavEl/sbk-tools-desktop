import { renderToStaticMarkup } from "react-dom/server";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyNetworkAccessStatus } from "../../lib/networkDiagnostics";
import { EnotDeskControls, EnotDeskPanel, copyEnotDeskOrigin, enotDeskOrigin, saveEnotDeskOrigin, watchEnotDesk } from "./EnotDeskPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: vi.fn(() => ({ label: "main" })) }));

type View = Parameters<typeof EnotDeskControls>[0]["view"];
const mac = { platform: "macos", operatorOpen: false, operatorOrigin: null, helpAvailable: false, helpRunning: false };
const win = { ...mac, platform: "windows", helpAvailable: true };
const origin = "https://support.example.org:8443";
const opened = { ...mac, operatorOpen: true, operatorOrigin: origin };
const invoke = vi.mocked(nativeInvoke);
const tick = () => vi.advanceTimersByTimeAsync(0);
const storage = new Map<string, string>();
let view: View;
let controller: ReturnType<typeof watchEnotDesk>;
const unsubscribe = vi.fn();

function network(phase: "connected" | "disconnected") {
  applyNetworkAccessStatus({ phase, activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}

async function start(status: View["status"] = mac) {
  invoke.mockResolvedValueOnce(status);
  controller = watchEnotDesk(change => { view = change; });
  await tick();
}

function html(paused = false) {
  return renderToStaticMarkup(<EnotDeskControls view={view} paused={paused} {...controller} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {}, localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } }));
  vi.mocked(listen).mockResolvedValue(unsubscribe);
  network("connected");
});

afterEach(async () => {
  controller?.dispose();
  await tick();
  network("connected");
  storage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("EnotDesk one-time assistance", () => {
  it("only offers assistance from the main desktop window", async () => {
    vi.stubGlobal("window", new EventTarget());
    expect(renderToStaticMarkup(<EnotDeskPanel paused={false} />)).toBe("");
    await start();
    await controller.act("operator", origin);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {} }));
    vi.mocked(getCurrentWindow).mockReturnValue({ label: "external" } as ReturnType<typeof getCurrentWindow>);
    expect(renderToStaticMarkup(<EnotDeskPanel paused={false} />)).toBe("");
    await start();
    await controller.act("help", origin);
    expect(listen).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the optional server separate and never starts a session when a saved address exists", async () => {
    storage.set("sbk.devices.meshcentral.origin.v1", "https://mesh.example.org");
    storage.set("sbk-tools:cowork:origin-v1", "https://cowork.example.org");
    await start();
    expect(html()).not.toMatch(/mesh\.example|cowork\.example|type="password"|type="file"|<iframe/);
    expect(html()).toMatch(/<input[^>]*value=""/);
    expect(html()).toContain("Открыть консоль");
    expect(html()).not.toMatch(/Получить помощь|Скопировать адрес/);
    saveEnotDeskOrigin(" HTTPS://SUPPORT.example.org:8443/ ");
    expect(html()).toContain(origin);
    expect([...storage.values()]).toContain(origin);
    const key = [...storage.keys()].find(k => k.includes("enotdesk"))!;
    storage.set(key, origin + "/?token=DO-NOT-STORE");
    expect(html()).not.toContain("DO-NOT-STORE");
    saveEnotDeskOrigin("");
    expect(storage.size).toBe(2);
    expect(invoke.mock.calls).toEqual([["enotdesk_status"]]);
  });

  it("rejects links, credentials, private hosts and invalid ports before saving or calling the host", async () => {
    await start(win);
    expect(enotDeskOrigin("https://example.org:443/")).toBe("https://example.org");
    expect(enotDeskOrigin("https://example.org:65535")).toBe("https://example.org:65535");
    for (const address of ["http://example.org", "https://127.0.0.1", "https://192.168.1.1:8080",
      "https://name:secret@example.org", "https://example.org:0", "https://example.org:0443",
      "https://example.org:65536", origin + "#token", origin + "?code", origin + "/operator", origin + "/./"]) {
      expect(enotDeskOrigin(address)).toBeNull();
      expect(() => saveEnotDeskOrigin(address)).toThrow();
      await controller.act("operator", address);
      await controller.act("help", address);
    }
    expect(storage.size).toBe(0);
    expect(invoke.mock.calls).toEqual([["enotdesk_status"]]);
  });

  it("copies only an explicitly chosen canonical HTTPS origin without reading the clipboard or changing settings", async () => {
    const clipboard = { writeText: vi.fn(), readText: vi.fn() };
    vi.stubGlobal("navigator", { clipboard });
    await start(win);
    expect(html()).toContain("Скопировать адрес");
    expect(clipboard.writeText).not.toHaveBeenCalled();
    await expect(copyEnotDeskOrigin(origin + "#private")).rejects.toThrow();
    await copyEnotDeskOrigin(" HTTPS://SUPPORT.example.org:8443/ ");
    network("disconnected");
    await expect(copyEnotDeskOrigin(origin)).rejects.toThrow();
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(origin);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(storage.size).toBe(0);
    expect(invoke.mock.calls).toEqual([["enotdesk_status"]]);
  });

  it("shows a real window state only and allows closing while offline", async () => {
    await start();
    invoke.mockResolvedValueOnce(opened);
    await controller.act("operator", " HTTPS://SUPPORT.example.org:8443/ ");
    expect(html()).toContain("Окно консоли открыто");
    expect(html()).not.toMatch(/установлен сеанс|на связи|подключено|<input/i);
    await controller.act("operator", "https://another.example.org");
    network("disconnected");
    expect(html(true)).toMatch(/<button(?![^>]*disabled)[^>]*data-network-offline-allowed="true">Закрыть консоль/);
    await controller.act("operator", origin);
    invoke.mockResolvedValueOnce(mac);
    await controller.act("close");
    expect(html(true)).not.toContain("Окно консоли открыто");
    expect(invoke.mock.calls).toEqual([["enotdesk_status"], ["enotdesk_open_operator", { address: origin }], ["enotdesk_close_operator"]]);
    expect(storage.size).toBe(0);
  });

  it("launches a visible bundled helper once, only on Windows and only when online", async () => {
    await start(win);
    expect(html()).toContain("Получить помощь на этом ПК");
    expect(html()).toContain("сверьте адрес сервера");
    expect(html()).toContain("Скопировать адрес");
    expect(html(true)).not.toContain("Получить помощь на этом ПК");
    network("disconnected");
    await controller.act("help", origin);
    network("connected");
    invoke.mockResolvedValueOnce({ ...win, helpRunning: true });
    await Promise.all([controller.act("help", origin), controller.act("help", origin)]);
    expect(html()).toContain("закройте окно EnotDesk");
    expect(html()).toContain(origin);
    expect(html()).toContain("Скопировать адрес");
    expect(html()).not.toMatch(/подключено|на связи|идёт сеанс|Открыть консоль|Получить помощь на этом ПК/i);
    await controller.act("operator", origin);
    await controller.act("help", origin);
    network("disconnected");
    expect(html(true)).toMatch(/<button(?![^>]*disabled)[^>]*data-network-offline-allowed="true">Закрыть клиент помощи/);
    invoke.mockResolvedValueOnce(win);
    await controller.act("closeHelp");
    network("connected");
    expect(html()).not.toContain("Клиент помощи запущен");
    invoke.mockResolvedValueOnce({ ...win, helpAvailable: false });
    await controller.refresh();
    await controller.act("help", origin);
    expect(html()).toContain("недоступен клиент");
    invoke.mockResolvedValueOnce(mac);
    await controller.refresh();
    await controller.act("help", origin);
    expect(invoke.mock.calls).toEqual([["enotdesk_status"], ["enotdesk_open_help", { address: origin }], ["enotdesk_close_help"], ["enotdesk_status"], ["enotdesk_status"]]);
    expect(storage.size).toBe(0);
  });

  it("restores only the requested address on return and notices an external close without network calls", async () => {
    await start({ ...win, helpRunning: true, requestedOrigin: origin });
    expect(html()).toContain("Адрес для сверки");
    expect(html()).toContain(origin);
    expect(storage.size).toBe(0);
    invoke.mockResolvedValueOnce(win);
    await vi.advanceTimersByTimeAsync(3000);
    expect(html()).toContain("Получить помощь на этом ПК");
    expect(html()).not.toContain(origin);
    await vi.advanceTimersByTimeAsync(9000);
    expect(invoke.mock.calls).toEqual([["enotdesk_status"], ["enotdesk_status"]]);
  });

  it("stops watching the client after leaving the panel and ignores invalid addresses", async () => {
    await start({ ...win, helpRunning: true, requestedOrigin: origin + "?token=private" });
    expect(html()).not.toContain("private");
    expect(html()).not.toContain("Скопировать адрес");
    controller.dispose();
    await vi.advanceTimersByTimeAsync(6000);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("does not overwrite a new window event with a stale focus response, or update after disposal", async () => {
    await start();
    expect(listen).toHaveBeenCalledWith("enotdesk-operator-changed", expect.any(Function));
    let resolve!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValueOnce(opened);
    window.dispatchEvent(new Event("focus"));
    const receive = vi.mocked(listen).mock.calls[0][1] as unknown as () => void;
    receive();
    await tick();
    resolve(mac);
    await tick();
    expect(view.status).toEqual(opened);
    const stop = controller.dispose;
    stop();
    receive();
    window.dispatchEvent(new Event("focus"));
    await tick();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("rechecks a window event received while launch is in flight", async () => {
    await start(win);
    let resolve!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValueOnce(win);
    const launch = controller.act("help", origin);
    window.dispatchEvent(new Event("focus"));
    expect(invoke).toHaveBeenCalledTimes(2);
    resolve({ ...win, helpRunning: true });
    await launch;
    await tick();
    expect(view.status).toEqual(win);
    expect(view.helpAddress).toBe("");
    expect(invoke).toHaveBeenLastCalledWith("enotdesk_status");
  });

  it("suppresses updates from an in-flight call after disposal", async () => {
    await start(mac);
    invoke.mockResolvedValueOnce(opened);
    const launch = controller.act("operator", origin);
    invoke.mockClear();
    controller.dispose();
    await launch;
    expect(view.status).toEqual(mac);
    await controller.refresh();
    await controller.act("operator", origin);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows a clear local action if the native launch failed, never a URL containing tokens", async () => {
    await start(win);
    const message = "Сервер EnotDesk недоступен. Проверьте адрес, подключение и сертификат HTTPS.";
    invoke.mockRejectedValueOnce(message).mockResolvedValueOnce(win);
    await controller.act("help", origin);
    await tick();
    expect(html()).toContain(message);
    expect(html()).not.toContain("Клиент помощи запущен");
    invoke.mockRejectedValueOnce("Ошибка https://example.org/?token=PRIVATE").mockResolvedValueOnce(win);
    await controller.act("operator", origin);
    await tick();
    expect(html()).not.toContain("PRIVATE");
    expect(html()).toContain("Не удалось выполнить действие");
    expect(storage.size).toBe(0);
  });

  it("keeps local close available on failed refresh and blocks stale launch requests", async () => {
    await start(opened);
    invoke.mockRejectedValueOnce("https://example.org#private");
    await controller.refresh();
    await controller.act("operator", origin);
    expect(html()).toContain("Закрыть консоль");
    expect(html()).not.toMatch(/private|Окно консоли открыто/);
    invoke.mockResolvedValueOnce(mac);
    await controller.act("close");
    expect(invoke.mock.calls).toEqual([["enotdesk_status"], ["enotdesk_status"], ["enotdesk_close_operator"]]);
  });
});

it("can still stop the local helper if returning to the panel fails to read its status", async () => {
  invoke.mockRejectedValueOnce("Статус недоступен");
  controller = watchEnotDesk(change => { view = change; });
  await tick();
  network("disconnected");
  expect(html(true)).toContain("Повторить");
  expect(html(true)).not.toContain("Клиент помощи запущен");
  expect(html(true)).toContain("Закрыть клиент помощи");
  invoke.mockResolvedValueOnce(win);
  await Promise.all([controller.act("closeHelp"), controller.act("closeHelp")]);
  expect(invoke.mock.calls).toEqual([["enotdesk_status"], ["enotdesk_close_help"]]);
  expect(html(true)).not.toContain("Закрыть клиент помощи");
});

it("recovers from a failed check and allows only an explicit operator return on the same origin", async () => {
  await start(win);
  invoke.mockRejectedValueOnce("failed");
  await controller.refresh();
  await controller.act("help", origin);
  expect(html()).toContain("Повторить");
  invoke.mockResolvedValueOnce({ ...opened, platform: "windows" });
  await controller.refresh();
  expect(html()).toContain("Вернуться в консоль");
  await controller.act("operator", "https://another.example.org");
  invoke.mockResolvedValueOnce({ ...opened, platform: "windows" });
  await Promise.all([controller.act("operator", origin), controller.act("operator", origin)]);
  expect(invoke.mock.calls.slice(3)).toEqual([["enotdesk_open_operator", { address: origin }]]);
});
