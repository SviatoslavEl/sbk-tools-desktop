import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { applyNetworkAccessStatus, type NetworkPhase } from "../../lib/networkDiagnostics";
import {
  deviceAction, deviceNotice, forgetComputer, latestStatus, openSavedComputer, readDeviceStatus,
  readSavedComputer, saveComputer, windowsClient, type DeviceStatus, type SavedComputerStatus, type WindowsPreferences,
} from "./deviceAccess";
import { SavedComputer } from "./SavedComputer";
import { MacConnectionSteps } from "./MyDevices";
import { WindowsControls } from "./WindowsClient";
import { importProfile, readServer, saveServer, serverProfileKey, validateProfile } from "./serverProfile";
import { ServerSettings } from "./ServerSettings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function network(phase: NetworkPhase) {
  applyNetworkAccessStatus({ phase, activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}

afterEach(() => {
  vi.unstubAllGlobals();
  network("connected");
  vi.resetAllMocks();
});

const profile = { host: "rd.example.org", key: btoa("x".repeat(32)) };

describe("My devices", () => {
  it("only opens RustDesk on an explicit action", async () => {
    await readDeviceStatus();
    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith("device_access_status", undefined);
    for (const target of ["operator", "client", "browser"] as const) {
      await deviceAction(target);
      const options = target === "operator" ? { profile: null } : {};
      expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target, ...options });
    }
  });

  it("only sends the public key and host to the embedded RustDesk operator", async () => {
    const draft = { ...profile, password: "discard", remoteId: "discard" };
    await deviceAction("operator", draft);
    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith("device_access_open", { provider: "rustdesk", target: "operator", profile });
    for (const target of ["browser", "client"] as const) {
      await deviceAction(target, draft);
      expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target });
    }
    expect(() => deviceAction("operator", { ...draft, key: "" })).toThrow("ключ");
    expect(nativeInvoke).toHaveBeenCalledTimes(3);
  });

  it("can close the operator when disconnected and resumes after a reconnect", async () => {
    network("disconnected");
    for (const action of ["operator", "browser", "downloads", "client"] as const) {
      await expect(deviceAction(action)).rejects.toThrow("приостановлена");
    }
    await readDeviceStatus();
    await deviceAction("close");
    expect(vi.mocked(nativeInvoke).mock.calls).toEqual([
      ["device_access_status", undefined], ["device_access_close", undefined],
    ]);
    network("connected");
    await deviceAction("downloads");
    expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_downloads", undefined);
  });

  it("does not reopen a closed window or lose downloads on a delayed callback", () => {
    const active: DeviceStatus = { platform: "macos", window: "rustdesk", revision: 1, received: 0, notice: null };
    const closed: DeviceStatus = { ...active, window: null, revision: 3, received: 1 };
    expect(latestStatus(null, active)).toEqual(active);
    expect(latestStatus(active, closed)).toEqual(closed);
    expect(latestStatus(closed, active)).toEqual(closed);
  });

  it("keeps the user in the operator after a blocked sign-in or a browser failure", () => {
    expect(deviceNotice("browserRequired")).not.toContain("Открыть в браузере");
    expect(deviceNotice("loginFailed")).toContain("Оставьте окно RustDesk открытым");
    expect(deviceNotice(null)).toBe("");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
});

describe("RustDesk on Windows", () => {
  const selected = { path: "C:/Program Files/RustDesk/RustDesk.exe", enabled: false, running: false };
  const render = (prefs: WindowsPreferences, paused = false) => renderToStaticMarkup(createElement(WindowsControls, {
    prefs, paused, pending: null, error: "", onDownload: vi.fn(), onAction: vi.fn(),
  }));
  it("requires selection and opt-in, leaves client credentials outside the form", () => {
    const empty = render({ ...selected, path: null });
    expect(empty).toContain("Выбрать RustDesk.exe");
    expect(empty).toMatch(/<input[^>]*type="checkbox"[^>]*disabled/);
    expect(empty).not.toContain("Запустить RustDesk");
    const ready = render(selected);
    expect(ready).toContain("Запускать RustDesk вместе с СБК");
    expect(ready).toContain("Запустить RustDesk");
    expect(ready).not.toMatch(/type="password"|checked=""/);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
  it("shows a running instance without a second launch button", () => {
    const active = render({ ...selected, enabled: true, running: true });
    expect(active).toContain("Клиент запущен");
    expect(active).not.toContain(">Запустить RustDesk<");
    expect(active).toContain('checked=""');
    expect(render(selected, true)).toMatch(/<button[^>]*disabled[^>]*>Запустить RustDesk/);
  });
  it("does not claim the client is running while checking or after a failed refresh", () => {
    const prefs = { ...selected, enabled: true, running: true };
    for (const [pending, error] of [["inspect", ""], [null, "Ошибка проверки"]] as const) {
      const current = renderToStaticMarkup(createElement(WindowsControls, {
        prefs, paused: false, pending, error, onDownload: vi.fn(), onAction: vi.fn(),
      }));
      expect(current).not.toContain("Клиент запущен");
      expect(current).not.toContain("devices-running");
      expect(current).toContain(pending ? "Проверяем клиент" : "Статус недоступен");
      expect(current).toContain("Обновить статус");
      expect(current).toContain('checked=""');
    }
    expect(render(prefs)).toContain("Клиент запущен");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
  it("only sends fixed operations, never an executable path or a command line", async () => {
    for (const action of ["inspect", "choose", "enable", "disable"] as const) {
      await windowsClient(action);
      expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_windows_settings", { action });
    }
    await windowsClient("open");
    expect(nativeInvoke).toHaveBeenLastCalledWith("device_access_windows_open", undefined);
  });
  it("allows disabling locally while network access is paused, but blocks launching", async () => {
    network("disconnected");
    await windowsClient("disable");
    await expect(windowsClient("open")).rejects.toThrow("приостановлена");
    expect(nativeInvoke).toHaveBeenCalledExactlyOnceWith("device_access_windows_settings", {action: "disable"});
  });
});

describe("Saved RustDesk computer", () => {
  const computer = { revision: "92d51b34-d75c-4c5c-bd14-c8360f725583", name: "Офис", suffix: "789", matches: true };
  it("only suggests actions relevant to the active server and window", () => {
    const steps = (state: Partial<Parameters<typeof MacConnectionSteps>[0]>) => renderToStaticMarkup(
      createElement(MacConnectionSteps, {
        server: { kind: "saved", profile }, saved: { supported: true, computer },
        editing: false, windowOpen: false, paused: false, ...state,
      }),
    );
    expect(steps({})).toContain("«Подключиться»");
    expect(steps({ saved: { supported: true, computer: null } })).toContain("«Сохранить и подключиться»");
    expect(steps({ windowOpen: true })).toContain("«Вернуться к окну»");
    expect(steps({ windowOpen: true, paused: true })).toContain("«Закрыть окно»");
    expect(steps({ paused: true })).not.toContain("«Подключиться»");
    expect(steps({ editing: true })).toContain("«Сохранить»");
    expect(steps({ saved: null })).toContain("«Повторить»");
    expect(steps({ saved: undefined })).not.toContain("«Подключиться»");
    expect(steps({ server: { kind: "invalid" } })).toContain("«Настроить»");
    for (const server of [{ kind: "public" }, { kind: "saved", profile }] as const) {
      const changed = steps({ server, saved: { supported: true, computer: { ...computer, matches: false } } });
      expect(changed).toContain("«Разовое подключение»");
      expect(changed).not.toContain("«Подключиться»");
      expect(changed).not.toContain("«Передать файлы»");
    }
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
  const render = (record: SavedComputerStatus["computer"], paused = false, busy = false) =>
    renderToStaticMarkup(createElement(SavedComputer, {
      computer: record, paused, busy, onSave: vi.fn(), onConnect: vi.fn(), onTransfer: vi.fn(), onForget: vi.fn(),
    })).replace(/<svg\b.*?<\/svg>/gs, "");

  it("only sends the full ID on save and adds only the mode for file transfers", async () => {
    const draft = { ...profile, password: "discard", remoteId: "discard" };
    const savedOpen = { provider: "rustdesk", target: "operator", profile, bookmarkRevision: computer.revision };
    await readSavedComputer(null);
    await readSavedComputer(draft);
    await saveComputer(draft, "  Офис ", " 123 456\u202f789 ");
    await openSavedComputer(draft, computer.revision);
    await openSavedComputer(draft, computer.revision, "fileTransfer");
    await deviceAction("operator", draft);
    await forgetComputer(computer.revision);
    expect(vi.mocked(nativeInvoke).mock.calls).toStrictEqual([
      ["device_access_saved", { profile: null }],
      ["device_access_saved", { profile }],
      ["device_access_save", { profile, name: "Офис", peerId: "123456789" }],
      ["device_access_open", savedOpen],
      ["device_access_open", { ...savedOpen, savedMode: "fileTransfer" }],
      ["device_access_open", { provider: "rustdesk", target: "operator", profile }],
      ["device_access_forget", { bookmarkRevision: computer.revision }],
    ]);
  });

  it("validates the name, numeric ID and custom server before invoking native commands", async () => {
    for (const id of ["", "12345", "0123456", "12345678901234567", "123-456", "1\t23456", "１２３４５６", "123456@host"]) {
      expect(() => saveComputer(profile, computer.name, id)).toThrow("ID RustDesk");
    }
    for (const name of ["  ", "П".repeat(49), "a\0b", "ПК\u202edoc", "ПК\u2067abc"]) {
      expect(() => saveComputer(profile, name, "123456")).toThrow("название");
    }
    const invalid = { ...profile, host: "" };
    expect(() => saveComputer(invalid, computer.name, "123456")).toThrow("домен");
    expect(() => openSavedComputer(invalid, computer.revision)).toThrow("домен");
    expect(() => openSavedComputer(invalid, computer.revision, "fileTransfer")).toThrow("домен");
    expect(nativeInvoke).not.toHaveBeenCalled();
    await saveComputer(profile, "П", "100 000");
    await saveComputer(profile, "П".repeat(48), "1234567890123456");
    expect(nativeInvoke).toHaveBeenCalledTimes(2);
  });

  it("allows local management during a pause, but saves without connecting", async () => {
    network("disconnected");
    await readSavedComputer(profile);
    await saveComputer(profile, computer.name, "123456");
    await expect(openSavedComputer(profile, computer.revision)).rejects.toThrow("приостановлена");
    await expect(openSavedComputer(profile, computer.revision, "fileTransfer")).rejects.toThrow("приостановлена");
    await forgetComputer(computer.revision);
    expect(vi.mocked(nativeInvoke).mock.calls.map(([command]) => command)).toEqual([
      "device_access_saved", "device_access_save", "device_access_forget",
    ]);
    network("connected");
    expect(nativeInvoke).toHaveBeenCalledTimes(3);
  });

  it("asks only for a name and ID, and explains how to remember a password inside RustDesk", () => {
    const form = render(null);
    expect(form.match(/<input/g)).toHaveLength(2);
    expect(form).toContain("Рабочий ПК");
    expect(form).toContain("ID RustDesk");
    expect(form).toContain("Сохранить и подключиться");
    expect(form).not.toContain("Передать файлы");
    expect(form).toContain("Запомнить пароль");
    expect(form).toContain("разблокированному Mac");
    expect(form).not.toContain('type="password"');
    const local = render(null, true);
    expect(local).toContain("data-network-offline-allowed");
    expect(local).toContain(">Сохранить<");
    expect(local).not.toContain("и подключиться");
    expect(local).not.toContain("Передать файлы");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it("offers connection and file transfer together for a saved computer with a masked ID", () => {
    const ready = render(computer);
    expect(ready).toContain("Офис");
    expect(ready).toContain("ID ••• 789");
    expect(ready).not.toContain("<input");
    expect(Array.from(ready.matchAll(/<button[^>]*>([^<]*)/g), (match) => match[1])).toEqual([
      "Подключиться", "Передать файлы", "Забыть",
    ]);
    expect(ready).not.toMatch(/<button[^>]*disabled/);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it("blocks both actions when busy, paused, damaged or mismatched", () => {
    const changed = render({ ...computer, matches: false });
    expect(changed).toContain("ключ сервера");
    const damaged = render({ ...computer, suffix: "", matches: false });
    expect(damaged).toContain("повреждена");
    expect(damaged).not.toContain("ID •••");
    const busy = render(computer, false, true);
    const canForget = [changed, damaged, render({ ...computer, suffix: "" }), render(computer, true)];
    for (const blocked of [...canForget, busy]) {
      expect(blocked).toMatch(/<button[^>]*disabled[^>]*>Подключиться/);
      expect(blocked).toMatch(/<button[^>]*disabled[^>]*>Передать файлы/);
    }
    for (const blocked of canForget) {
      expect(blocked).toMatch(/<button[^>]*data-network-offline-allowed="true">Забыть/);
    }
    expect(busy).toMatch(/<button[^>]*disabled[^>]*>Забыть/);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });
});

describe("RustDesk server profile", () => {
  it.each([false, true])("lets the workspace restore server controls after reconnect (editing=%s)", (editing) => {
    const form = renderToStaticMarkup(createElement(ServerSettings, {
      server: { kind: "saved", profile }, locked: false, editing, onEdit: vi.fn(), onSave: vi.fn(),
    }));
    expect(form).toContain(editing ? "Сохранить" : "Настроить");
    // The form's disabled state is not driven by network status in React.
    // Both disabling and restoring its controls belong to the network boundary.
    expect(form).not.toContain("data-workspace-managed-disabled");
    expect(form).not.toContain("data-network-offline-allowed");
  });

  it("shows the selected host, keeps the key collapsed and locks settings during a session", () => {
    const render = (locked: boolean, editing: boolean) => renderToStaticMarkup(createElement(ServerSettings, {
      server: { kind: "saved", profile }, locked, editing, onEdit: vi.fn(), onSave: vi.fn(),
    }));
    expect(render(false, false)).toContain("Настроить");
    const editor = render(false, true);
    expect(editor).toContain("Из файла");
    expect(editor).toContain("Сохранить");
    expect(editor).toContain("Вернуть публичный сервер");
    for (const editing of [true, false]) {
      const active = render(true, editing);
      expect(active).toContain(profile.host);
      expect(active).not.toContain(profile.key);
      expect(active).not.toContain("Только для тестов");
      expect(active).not.toContain("<button");
      expect(active).not.toContain("<input");
    }
  });

  it("fills the draft from RustDesk's reversed base64url export or raw JSON without saving", () => {
    const raw = JSON.stringify({ ...profile, host: "RD.Example.ORG", relay: "", api: "" });
    const encoded = btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").split("").reverse().join("");
    expect(importProfile(" " + encoded + "\r\n")).toEqual(profile);
    expect(importProfile(raw)).toEqual(profile);
    expect(() => importProfile("garbage")).toThrow("экспорта");
    expect(() => importProfile(JSON.stringify({ ...profile, password: "discard" }))).toThrow("экспорта");
    expect(() => importProfile(JSON.stringify({ ...profile, api: "https://example.org" }))).toThrow("API");
    expect(() => importProfile("a".repeat(4097))).toThrow("большой");
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  it.each(["", "localhost", "https://rd.example.org", "rd.example.org:21116", "x/y.org", "1.2.3.400", "010.0.0.1",
    "user@rd.example.org", ".example.org", "invalid-.example.org", "x".repeat(64) + ".org"])("rejects unsafe address %s", (host) => {
    expect(() => validateProfile({ ...profile, host })).toThrow("домен");
  });

  it.each(["", "x".repeat(44), btoa("a".repeat(31)), btoa("a".repeat(64)), "A".repeat(42) + "B="])("rejects malformed or non-public keys", (key) => {
    expect(() => validateProfile({ ...profile, key })).toThrow("ключ");
  });

  it("persists only the profile, preserves the last good value on errors and removes it explicitly", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    expect(readServer()).toEqual({ kind: "public" });
    const value = { ...profile, host: "192.0.2.123" };
    const draft = { ...value, host: " 192.0.2.123 ", password: "discard", remoteId: "discard" };
    saveServer(draft);
    expect(storage.get(serverProfileKey)).toEqual(JSON.stringify(value));
    expect(() => saveServer({ ...profile, key: "" })).toThrow("ключ");
    expect(readServer()).toEqual({ kind: "saved", profile: value });
    for (const bad of ["", "null", "{", "{}", JSON.stringify(draft), JSON.stringify({ ...value, host: "bad" })]) {
      storage.set(serverProfileKey, bad);
      expect(readServer()).toEqual({ kind: "invalid" });
      expect(storage.get(serverProfileKey)).toBe(bad);
    }
    saveServer(null);
    expect(readServer()).toEqual({ kind: "public" });
    expect(storage.size).toBe(0);
  });

  it("does not default to the public service if storage is unavailable", () => {
    vi.stubGlobal("window", { get localStorage() { throw new Error("blocked"); } });
    expect(readServer()).toEqual({ kind: "unavailable" });
    expect(() => saveServer(profile)).toThrow("хранилищу");
    expect(() => saveServer(null)).toThrow("хранилищу");
  });
});
