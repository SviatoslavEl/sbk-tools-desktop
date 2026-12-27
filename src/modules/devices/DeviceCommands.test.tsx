import { isValidElement, type ReactElement, type ReactNode } from "react";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyNetworkAccessStatus } from "../../lib/networkDiagnostics";
import { ConfirmDialog } from "../../components/Dialog";
import { JointNotes } from "../remote/JointNotes";
import { RemotePanel } from "../remote/RemotePanel";
import { EnotDeskControls } from "../remote/EnotDeskPanel";
import { MyDevices } from "./MyDevices";
import { SavedComputer } from "./SavedComputer";
import { WindowsClient, WindowsControls } from "./WindowsClient";
import { ServerSettings } from "./ServerSettings";
import { serverProfileKey } from "./serverProfile";
import type { DeviceStatus } from "./deviceAccess";

const hooks = vi.hoisted(() => ({
  cursor: 0, changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useId: () => "qa",
  useState(initial: unknown) {
    const index = hooks.cursor++;
    const slot = hooks.slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
    return [slot.value, (next: unknown) => {
      const value = typeof next === "function" ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) { slot.value = value; hooks.changed = true; }
    }];
  },
  useRef(initial: unknown) {
    const slot = hooks.slots[hooks.cursor++] ??= { value: { current: initial } };
    return slot.value;
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const index = hooks.cursor++, old = hooks.slots[index];
    if (deps && old?.deps?.length === deps.length && deps.every((v, i) => Object.is(v, old.deps![i]))) return;
    const slot = hooks.slots[index] = { deps, cleanup: old?.cleanup };
    hooks.effects.push(() => {
      slot.cleanup?.();
      const cleanup = effect();
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    });
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main" }) }));

type Props = {
  children?: ReactNode; disabled?: boolean; checked?: boolean; value?: string; placeholder?: string;
  onClick?: () => unknown; onChange?: (e: { target: { checked?: boolean; value?: string } }) => void;
  onSubmit?: (e: { preventDefault: () => void }) => void;
};
let tree: ReactNode;
let component: () => ReactNode;
const storage = new Map<string, string>();
const invoke = vi.mocked(nativeInvoke);
const closed: DeviceStatus = { platform: "macos", revision: 1, window: null, received: 0, notice: null };
const opened: DeviceStatus = { ...closed, revision: 2, window: "rustdesk", received: 3 };
const profile = { host: "rd.example.org", key: btoa("x".repeat(32)) };
const saved = { supported: true, computer: { name: "Офис", suffix: "123", revision: "qa", matches: true } };
function render() {
  hooks.changed = false;
  hooks.cursor = 0;
  tree = component();
  for (const effect of hooks.effects.splice(0)) effect();
}
async function flush() {
  for (let i = 0; i < 16; ++i) {
    await Promise.resolve();
    if (hooks.changed) render();
  }
}
function nodes(node: ReactNode = tree): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(item => nodes(item ?? null));
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function text(node: ReactNode = tree): string {
  if (Array.isArray(node)) return node.map(item => text(item ?? null)).join("");
  if (isValidElement<Props>(node)) return text(node.props.children ?? null);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function button(label: string) {
  const match = nodes().find(node => node.type === "button" && text(node) === label);
  if (!match) throw new Error("Missing button " + label);
  return match.props;
}
function card() {
  return nodes().find(node => node.type === SavedComputer)?.props as Parameters<typeof SavedComputer>[0] | undefined;
}
function event(payload: DeviceStatus) {
  const calls = vi.mocked(listen).mock.calls;
  const change = calls[calls.length - 1][1];
  change({ payload, id: 1, event: "device-access-changed" });
}
function pause(disconnected: boolean) {
  applyNetworkAccessStatus({ phase: disconnected ? "disconnected" : "connected", activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}
beforeEach(() => {
  hooks.slots = []; hooks.effects = [];
  component = MyDevices;
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: {}, setTimeout, clearTimeout, localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  }));
  vi.mocked(listen).mockResolvedValue(vi.fn());
});
afterEach(() => {
  for (const slot of hooks.slots) slot.cleanup?.();
  pause(false);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  storage.clear();
});

describe("RustDesk window", () => {
  it("only refreshes the current check and ignores a failure older than a window event", async () => {
    let reject!: () => void;
    invoke.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce(saved);
    render(); await flush();
    expect(text()).toContain("Проверяем состояние окна");
    event(opened); await flush();
    reject(); await flush();
    expect(text()).toContain("Окно RustDesk открыто");
    expect(text()).toContain("Получено на Mac — 3");
    expect(text()).not.toContain("Не удалось обновить");
  });

  it("does not discard a current focus response when an older event arrives first", async () => {
    invoke.mockResolvedValueOnce(opened).mockResolvedValueOnce(saved);
    render(); await flush();
    invoke.mockResolvedValueOnce({ ...closed, revision: 3, received: 4 }).mockResolvedValueOnce(saved);
    window.dispatchEvent(new Event("focus"));
    event(closed); await flush();
    expect(text()).not.toContain("Вернуться к окну");
    expect(text()).toContain("Получено на Mac — 4");
  });

  it("keeps local close available but does not reopen a window after a failed focus check", async () => {
    invoke.mockResolvedValueOnce(opened).mockResolvedValueOnce(saved);
    render(); await flush();
    invoke.mockRejectedValueOnce("offline");
    window.dispatchEvent(new Event("focus")); await flush();
    expect(text()).toContain("Не удалось обновить");
    expect(text()).not.toContain("Окно RustDesk открыто");
    expect(text()).not.toContain("Вернуться к окну");
    expect(button("Закрыть окно").disabled).toBeFalsy();
    pause(true); await flush();
    invoke.mockResolvedValueOnce({ ...closed, revision: 3 }).mockResolvedValueOnce(saved);
    const close = button("Закрыть окно").onClick!;
    close(); close(); await flush();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "device_access_close")).toHaveLength(1);
    expect(text()).not.toContain("Не удалось обновить");
  });

  it("retries an initial read error, then a saved device error without automatically opening a session", async () => {
    storage.set(serverProfileKey, JSON.stringify(profile));
    invoke.mockRejectedValueOnce("status");
    render(); await flush();
    expect(text()).toContain("Не удалось обновить");
    invoke.mockResolvedValueOnce(closed).mockRejectedValueOnce("computer");
    button("Повторить").onClick!(); await flush();
    expect(text()).toContain("Не удалось проверить сохранённый ПК");
    invoke.mockResolvedValueOnce(saved);
    button("Повторить").onClick!(); await flush();
    expect(card()?.computer).toEqual(saved.computer);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "device_access_status", "device_access_status", "device_access_saved", "device_access_saved",
    ]);
  });

  it("saves a named PC offline, then sends one file transfer after reconnect", async () => {
    storage.set(serverProfileKey, JSON.stringify(profile));
    pause(true);
    invoke.mockResolvedValueOnce(closed).mockResolvedValueOnce({ supported: true, computer: null });
    render(); await flush();
    expect(card()?.computer).toBeNull();
    card()!.onSave("   ", "123456"); await flush();
    expect(text()).toContain("название ПК");
    invoke.mockResolvedValueOnce(saved);
    card()!.onSave(" Офис ", "123 123"); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_save", { profile, name: "Офис", peerId: "123123" });
    card()!.onTransfer(); await flush();
    expect(invoke).toHaveBeenCalledTimes(3);
    pause(false); await flush();
    invoke.mockResolvedValueOnce(opened);
    const transfer = card()!.onTransfer;
    transfer(); transfer(); await flush();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(invoke).toHaveBeenLastCalledWith("device_access_open", {
      profile, provider: "rustdesk", target: "operator", bookmarkRevision: "qa", savedMode: "fileTransfer",
    });
    invoke.mockResolvedValueOnce(opened);
    button("Открыть загрузки").onClick!(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_downloads", undefined);
    invoke.mockResolvedValueOnce(opened);
    button("Вернуться к окну").onClick!(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target: "operator", profile });
  });

  it("separates the browser, one-time window, saved desktop and local forget operations", async () => {
    storage.set(serverProfileKey, JSON.stringify(profile));
    invoke.mockResolvedValueOnce(closed).mockResolvedValueOnce(saved);
    render(); await flush();
    invoke.mockResolvedValueOnce(closed);
    button("Отдельный сеанс в браузере").onClick!(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target: "browser" });
    invoke.mockRejectedValueOnce("Окно недоступно");
    button("Разовое подключение").onClick!(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target: "operator", profile });
    expect(text()).toContain("Окно недоступно");
    invoke.mockRejectedValueOnce("Отказ");
    card()!.onConnect(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_open", { provider: "rustdesk", target: "operator", profile, bookmarkRevision: "qa" });
    invoke.mockRejectedValueOnce("Не удалось удалить");
    await card()!.onForget(); await flush();
    expect(card()?.computer).toEqual(saved.computer);
    invoke.mockResolvedValueOnce({ supported: true, computer: null });
    await card()!.onForget(); await flush();
    expect(invoke).toHaveBeenLastCalledWith("device_access_forget", { bookmarkRevision: "qa" });
    expect(card()?.computer).toBeNull();
    expect(text()).toContain("удалены с этого Mac");
  });
});

describe("Windows client controls", () => {
  it("selects a client, opts in and out, retries a failed check and launches only once", async () => {
    const download = vi.fn();
    const empty = { path: null, running: false, enabled: false };
    const selected = { ...empty, path: "C:/QA/RustDesk.exe" };
    component = () => WindowsControls(WindowsClient({ paused: false, onDownload: download }).props);
    invoke.mockResolvedValueOnce(empty);
    render(); await flush();
    const checkbox = () => nodes().find(n => n.type === "input")!.props;
    expect(checkbox().disabled).toBe(true);
    button("Открыть сайт RustDesk").onClick!();
    expect(download).toHaveBeenCalledOnce();
    invoke.mockResolvedValueOnce(empty);
    button("Выбрать RustDesk.exe").onClick!(); await flush();
    expect(text()).not.toContain(selected.path);
    invoke.mockResolvedValueOnce(selected);
    button("Выбрать RustDesk.exe").onClick!(); await flush();
    expect(text()).toContain(selected.path);
    invoke.mockResolvedValueOnce({ ...selected, enabled: true });
    checkbox().onChange!({ target: { checked: true } }); await flush();
    expect(checkbox().checked).toBe(true);
    invoke.mockResolvedValueOnce(selected);
    checkbox().onChange!({ target: { checked: false } }); await flush();
    invoke.mockRejectedValueOnce("Не удалось проверить файл");
    window.dispatchEvent(new Event("focus")); await flush();
    expect(text()).toContain("Статус недоступен");
    expect(text()).not.toContain("Запустить RustDesk");
    expect(checkbox().disabled).toBe(true);
    invoke.mockResolvedValueOnce(selected);
    button("Обновить статус").onClick!(); await flush();
    invoke.mockResolvedValueOnce({ ...selected, running: true });
    const launch = button("Запустить RustDesk").onClick!;
    launch(); launch(); await flush();
    expect(text()).toContain("Клиент запущен");
    expect(invoke.mock.calls.map(([command, args]) => (args as {action?: string})?.action ?? command)).toEqual([
      "inspect", "choose", "choose", "enable", "disable", "inspect", "inspect", "device_access_windows_open",
    ]);
  });
});

it("keeps the previous server when editing is cancelled, then saves a corrected import", async () => {
  let editing = false;
  const onSave = vi.fn();
  component = () => ServerSettings({ server: { kind: "saved", profile }, locked: false, editing,
    onEdit(value) { editing = value; }, onSave });
  render(); button("Настроить").onClick!(); render();
  const field = (placeholder: string) => nodes().find(n => n.props.placeholder === placeholder)!.props;
  const change = (placeholder: string, value: string) => field(placeholder).onChange!({ target: { value } });
  const host = "Домен или IPv4 без порта";
  const code = "Вставьте строку экспорта";
  change(host, "qa.example.org"); await flush();
  button("Отмена").onClick!(); render();
  expect(onSave).not.toHaveBeenCalled();
  button("Настроить").onClick!(); render();
  expect(field(host).value).toBe(profile.host);
  change(code, "broken"); await flush();
  expect(text()).toContain("Не удалось прочитать");
  expect(field(host).value).toBe(profile.host);
  const updated = { ...profile, host: "new.example.org" };
  change(code, JSON.stringify(updated)); await flush();
  expect(field(host).value).toBe(updated.host);
  nodes().find(n => n.type === "form")!.props.onSubmit!({ preventDefault: vi.fn() });
  expect(onSave).toHaveBeenCalledWith({ kind: "saved", profile: updated });
  expect(storage.get(serverProfileKey)).toBe(JSON.stringify(updated));
  button("Вернуть публичный сервер").onClick!();
  expect(onSave).toHaveBeenLastCalledWith({ kind: "public" });
  expect(storage.has(serverProfileKey)).toBe(false);
});

it("allows revoking startup permission after a failed Windows check, even offline", async () => {
  component = () => WindowsControls(WindowsClient({ paused: true, onDownload: vi.fn() }).props);
  pause(true);
  const selected = { path: "C:/QA/RustDesk.exe", enabled: true, running: true };
  invoke.mockResolvedValueOnce(selected);
  render(); await flush();
  invoke.mockRejectedValueOnce("");
  button("Обновить статус").onClick!(); await flush();
  expect(text()).toContain("Статус недоступен");
  const checkbox = nodes().find(node => node.type === "input")!.props;
  expect(checkbox.disabled).toBeFalsy();
  invoke.mockResolvedValueOnce({ ...selected, enabled: false });
  checkbox.onChange!({ target: { checked: false } }); await flush();
  expect(invoke).toHaveBeenLastCalledWith("device_access_windows_settings", { action: "disable" });
  expect(nodes().find(node => node.type === "input")?.props.checked).toBe(false);
  invoke.mockResolvedValueOnce({ ...selected, path: "C:/QA2/RustDesk.exe", enabled: false });
  button("Изменить файл").onClick!(); await flush();
  expect(text()).toContain("C:/QA2/RustDesk.exe");
});

it("uses the chosen server file only as a draft and preserves fields on failure or cancel", async () => {
  const onSave = vi.fn();
  component = () => ServerSettings({ server: { kind: "public" }, locked: false, editing: true, onEdit: vi.fn(), onSave });
  render();
  const file = nodes().find(n => n.type === "input")!.props as unknown as {
    ref: { current: { click: () => void } };
    onChange: (event: { currentTarget: { files: File[]; value: string } }) => void;
  };
  const click = vi.fn();
  file.ref.current = { click };
  button("Из файла").onClick!();
  expect(click).toHaveBeenCalledOnce();
  async function pick(files: File[]) {
    const currentTarget = { files, value: "temporary" };
    file.onChange({ currentTarget }); await flush();
    expect(currentTarget.value).toBe("");
  }
  const fixture = new File([JSON.stringify(profile)], "Настройки.json");
  await pick([fixture]);
  const host = () => nodes().find(n => n.props.placeholder === "Домен или IPv4 без порта")!.props.value;
  expect(host()).toBe(profile.host);
  await pick([]);
  await pick([new File(["x".repeat(4097)], "Тест.txt")]);
  expect(text()).toContain("до 4 КБ");
  await pick([{ size: 64, text: () => Promise.reject(new Error("offline")) } as File]);
  expect(text()).toContain("Не удалось открыть файл");
  expect(host()).toBe(profile.host);
  await pick([fixture]);
  expect(text()).not.toContain("Не удалось открыть файл");
  expect(onSave).not.toHaveBeenCalled();
  expect(storage.size).toBe(0);
});

it("requires confirmation to forget the saved computer and keeps cancel harmless", async () => {
  const onForget = vi.fn().mockResolvedValue(undefined);
  const onConnect = vi.fn(), onTransfer = vi.fn();
  component = () => SavedComputer({ computer: saved.computer, onSave: vi.fn(), paused: false, busy: false, onForget, onConnect, onTransfer });
  const confirmation = () => nodes().find(node => node.type === ConfirmDialog)?.props as Parameters<typeof ConfirmDialog>[0] | undefined;
  render();
  button("Подключиться").onClick!();
  button("Передать файлы").onClick!();
  expect(onConnect).toHaveBeenCalledOnce();
  expect(onTransfer).toHaveBeenCalledOnce();
  button("Забыть").onClick!(); await flush();
  confirmation()!.onClose(); await flush();
  expect(onForget).not.toHaveBeenCalled();
  expect(confirmation()).toBeUndefined();
  button("Забыть").onClick!(); await flush();
  await confirmation()!.onConfirm(); await flush();
  expect(onForget).toHaveBeenCalledOnce();
  expect(confirmation()).toBeUndefined();
});

const remoteView = { phase: "", code: "", remote: { platform: "QA", device: "000000000000", text: "" } };
vi.mock("../remote/useRemote", () => ({ useRemote: () => ({ view: remoteView }) }));

describe("remote clipboard controls", () => {
  function child(parent: ReactNode, prop: string) {
    const node = nodes(parent).find(item => typeof item.type === "function" && prop in item.props)!;
    return (node.type as (props: Props) => ReactNode)(node.props);
  }
  it.each([
    ["code", "Скопировать код"],
    ["incoming", "Скопировать текст"],
    ["summary", "Скопировать итог"],
  ])("ignores a late result while copying %s after the value changed twice", async (prop, label) => {
    let reject!: () => void, resolve!: () => void;
    const first = new Promise<void>((_, fail) => { reject = () => fail("unavailable"); });
    const second = new Promise<void>(ok => { resolve = ok; });
    const writeText = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second).mockRejectedValueOnce("unavailable");
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", { getItem: () => "000000000000" });
    const field = { focus: vi.fn(), select: vi.fn() };
    let value = "AAA";
    component = () => {
      remoteView.phase = prop === "code" ? "inviting" : "active";
      remoteView.code = value; remoteView.remote.text = value;
      const parent = prop === "summary"
        ? JointNotes({ value: { note: value, items: [] }, editable: false, onChange: vi.fn() })
        : child(RemotePanel(), "view");
      const control = child(parent, prop);
      for (const node of nodes(control)) {
        const input = node.props as { ref?: { current: unknown } };
        if (input.ref) input.ref.current = field;
      }
      return control;
    };
    render();
    const copy = button(label).onClick!;
    copy(); copy(); await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("AAA");
    expect(button(label).disabled).toBe(true);
    for (value of ["BBB", "AAA"]) {
      render(); await flush();
      expect(button(label).disabled).toBe(false);
    }
    button(label).onClick!(); await flush();
    reject(); await flush();
    expect(field.select).not.toHaveBeenCalled();
    expect(field.focus).not.toHaveBeenCalled();
    expect(text()).not.toContain("вручную");
    if (prop === "code") expect(text()).toContain("Показать");
    expect(button(label).disabled).toBe(true);
    resolve(); await flush();
    expect(text()).toMatch(/скопирован/i);
    await button(label).onClick!(); await flush();
    expect(text()).toContain("вручную");
    if (prop === "code") expect(text()).toContain("Скрыть");
    if (prop !== "summary") expect(field.select).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledTimes(3);
  });
});

it.each([true, false])("ignores an obsolete EnotDesk address result (success %s) even after switching back", async ok => {
  let finish!: () => void;
  const first = new Promise<void>((resolve, reject) => { finish = () => ok ? resolve() : reject("unavailable"); });
  const writeText = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const status = { platform: "windows", operatorOpen: false, operatorOrigin: null, helpAvailable: true, helpRunning: true };
  const address = "https://first.example.org";
  const view = { status, stale: false, pending: null, error: "", helpAddress: address };
  component = () => EnotDeskControls({ paused: false, view, act: vi.fn(), refresh: vi.fn() });
  render();
  const copy = button("Скопировать адрес").onClick!;
  const pending = copy(); copy(); await flush();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(address);
  expect(button("Скопировать адрес").disabled).toBe(true);
  for (const helpAddress of ["https://second.example.org", address]) {
    view.helpAddress = helpAddress; render(); await flush();
    expect(button("Скопировать адрес").disabled).toBe(false);
  }
  finish(); await pending; await flush();
  expect(text()).not.toContain("Адрес скопирован");
  expect(text()).not.toContain("Не удалось скопировать адрес");
  await button("Скопировать адрес").onClick!(); await flush();
  expect(text()).toContain("Адрес скопирован");
  expect(writeText).toHaveBeenCalledTimes(2);
});

it("edits, copies, stores and clears a local EnotDesk address without opening the helper", async () => {
  const writeText = vi.fn().mockRejectedValueOnce("denied").mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const status = { platform: "windows", operatorOpen: false, operatorOrigin: null, helpAvailable: true, helpRunning: false };
  const view = { status, stale: false, pending: null, error: "", helpAddress: "" };
  const act = vi.fn();
  component = () => EnotDeskControls({ paused: false, view, act, refresh: vi.fn() });
  render();
  const input = () => nodes().find(n => n.type === "input")!.props as unknown as {
    value: string; onChange: (e: { currentTarget: { value: string } }) => void;
    onBlur: () => void; "aria-invalid": boolean;
  };
  const type = async (value: string) => { input().onChange({ currentTarget: { value } }); input().onBlur(); await flush(); };
  for (const address of ["", "   ", "https://bad.example.org/path", "не адрес"]) {
    await type(address);
    for (const label of ["Сохранить адрес", "Скопировать адрес", "Открыть консоль", "Получить помощь на этом ПК"]) {
      expect(button(label).disabled).toBe(true);
    }
    expect(input()["aria-invalid"]).toBe(!!address.trim());
  }
  const address = "https://support.example.org";
  await type(" HTTPS://SUPPORT.example.org:443/ ");
  await button("Скопировать адрес").onClick!(); await flush();
  expect(text()).toContain("скопируйте вручную");
  await button("Скопировать адрес").onClick!(); await flush();
  expect(text()).toContain("Адрес скопирован");
  expect(writeText).toHaveBeenLastCalledWith(address);
  button("Сохранить адрес").onClick!(); await flush();
  expect([...storage.values()]).toEqual([address]);
  expect(act).not.toHaveBeenCalled();
  button("Открыть консоль").onClick!();
  button("Получить помощь на этом ПК").onClick!();
  expect(act.mock.calls).toEqual([["operator", address], ["help", address]]);
  button("Забыть адрес").onClick!(); await flush();
  expect(storage.size).toBe(0);
  expect(input().value).toBe("");
});
