import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { applyNetworkAccessStatus } from "../../lib/networkDiagnostics";
import { GlobalSearch } from "../search/GlobalSearch";
import { CollaborationProvider, DeviceHub, SessionStrip } from "./Collaboration";
import { contentOf, Session, type Content, type SessionView } from "./session";

// Separate hook state per mounted component. No system clipboard, browser storage or Tauri calls.
type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: () => void };
const hooks = vi.hoisted(() => ({
  slots: [] as Slot[], cursor: 0, context: null as unknown, dirty: false,
  effects: [] as Array<() => void>,
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useContext: () => hooks.context,
  useState(initial: unknown) {
    const index = hooks.cursor++;
    const slot = hooks.slots[index] ??= { value: typeof initial === "function" ? initial() : initial };
    return [slot.value, (next: unknown) => {
      const value = typeof next === "function" ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) { slot.value = value; hooks.dirty = true; }
    }];
  },
  useRef(initial: unknown) {
    return (hooks.slots[hooks.cursor++] ??= { value: { current: initial } }).value;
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

type Props = {
  children?: ReactNode; value?: string; disabled?: boolean; readOnly?: boolean; checked?: boolean;
  type?: string; placeholder?: string; "aria-label"?: string; "aria-pressed"?: boolean;
  "data-workspace-viewer-allowed"?: boolean; ref?: { current: unknown };
  onClick?: (event: { detail: number }) => void; onClose?: () => void;
  onFocus?: (event: { currentTarget: { select: () => void } }) => void;
  onChange?: (event: { target: { value?: string; checked?: boolean } }) => void;
  onKeyDown?: (event: { key: string; shiftKey: boolean; preventDefault: () => void; nativeEvent: { isComposing: boolean } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};
function nodes(element: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return isValidElement<Props>(element) ? [element, ...nodes(element.props.children)] : [];
}
function text(element: ReactNode): string {
  if (Array.isArray(element)) return element.map(text).join("");
  if (isValidElement<Props>(element)) return text(element.props.children);
  return typeof element === "string" || typeof element === "number" ? String(element) : "";
}
const state = new Map<string, Slot[]>();
const onOpen = vi.fn(), onSettings = vi.fn(), writeText = vi.fn();
const storage = new Map<string, string>();
let tree: ReactNode;
let current: string;
function mount<T>(name: string, render: () => T) {
  hooks.slots = state.get(name) ?? [];
  state.set(name, hooks.slots);
  hooks.cursor = 0;
  return render();
}
function unmount(name: string) {
  state.get(name)?.forEach(slot => slot.cleanup?.());
  state.delete(name);
}
function child(parent: ReactNode, name: string) {
  const match = nodes(parent).find(node => typeof node.type === "function" && node.type.name === name);
  if (!match) { unmount(name); return null; }
  const component = match.type as (props: Props) => ReactNode;
  return mount(name, () => component(match.props));
}
function render() {
  hooks.dirty = false;
  hooks.context = mount("provider", () => CollaborationProvider({ children: null })).props.value;
  const hub = mount("hub", DeviceHub);
  const strip = mount("strip", () => SessionStrip({ current, onOpen, onSettings }));
  tree = [hub, child(hub, "PairPanel"), strip, child(strip, "Discussion")];
  for (const effect of hooks.effects.splice(0)) effect();
}
async function flush() {
  for (let i = 0; i < 12; ++i) {
    await Promise.resolve();
    if (hooks.dirty) render();
  }
}
function find(type: string, label = "") {
  const match = nodes(tree).find(n => n.type === type && (!label || text(n) === label || n.props.placeholder === label || n.props["aria-label"] === label));
  if (!match) throw new Error("Missing " + type + " " + label);
  return match.props;
}
const button = (label: string) => find("button", label);
const click = async (label: string, detail = 1) => {
  const control = button(label);
  expect(control.disabled).toBeFalsy();
  control.onClick!({ detail }); await flush();
};
const name = "Как вас увидит коллега", code = "Вставьте код коллеги", address = "https://example.org";
async function change(label: string, value: string) {
  const field = find(label ? "input" : "textarea", label);
  expect(field.disabled || field.readOnly).toBeFalsy();
  field.onChange!({ target: { value } }); await flush();
}
function pause(disconnected: boolean) {
  applyNetworkAccessStatus({ phase: disconnected ? "disconnected" : "connected", activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}
const view: SessionView = { online: false, peer: "Участник", verification: "123ABC", code: "", phase: "active", mine: [], theirs: [], done: [], peerDone: [] };
function session(initial: SessionView = view) {
  const fake = {
    view: () => initial,
    tick: vi.fn().mockResolvedValue(initial),
    close: vi.fn().mockResolvedValue(undefined),
    accept: vi.fn().mockResolvedValue({ ...view, phase: "confirming" }),
    complete: vi.fn().mockResolvedValue(initial),
    send: vi.fn(async (content: Content) => { contentOf(content); return initial; }),
  };
  vi.spyOn(Session, "invite").mockResolvedValue(fake as unknown as Session);
  vi.spyOn(Session, "join").mockResolvedValue(fake as unknown as Session);
  return fake;
}
async function start(initial: SessionView = view) {
  const fake = session(initial);
  await change(name, "Проверка");
  await click("Создать приглашение");
  return fake;
}
beforeEach(async () => {
  current = "staff";
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: {}, setTimeout, clearTimeout, localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  }));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.mocked(invoke).mockResolvedValue(null);
  render(); await click("Совместная работа");
});
afterEach(() => {
  for (const name of state.keys()) unmount(name);
  pause(false); storage.clear();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks();
});

it("keeps blank inputs disabled and recovers from a refused join without clearing the form", async () => {
  expect(button("Общая папка")["aria-pressed"]).toBe(true);
  await change(name, "   "); await change(code, " ");
  expect(button("Создать приглашение").disabled).toBe(true);
  expect(button("Запросить доступ").disabled).toBe(true);
  await change(name, "Иван");
  expect(button("Запросить доступ").disabled).toBe(true);
  await change(code, "ошибочный");
  await click("Запросить доступ");
  expect(text(tree)).toContain("Вставьте код приглашения целиком");
  expect(find("input", name).value).toBe("Иван");
  expect(find("input", code).value).toBe("ошибочный");
  await click("Закрыть");
  expect(text(tree)).not.toContain("целиком");
  const guest = session({ ...view, phase: "waiting" });
  await change(code, "другой");
  const request = button("Запросить доступ").onClick!;
  request({ detail: 1 }); request({ detail: 2 }); await flush();
  expect(Session.join).toHaveBeenCalledExactlyOnceWith("Иван", "другой", undefined);
  expect(text(tree)).toContain("123ABC");
  await click("Отменить");
  expect(guest.close).toHaveBeenCalledOnce();
  expect(find("input", code).value).toBe("");
  expect(invoke).not.toHaveBeenCalled();
});

it("handles an unavailable origin, validates before saving, normalizes and forgets locally", async () => {
  vi.mocked(invoke).mockRejectedValueOnce("отказ");
  await click("Через интернет");
  expect(text(tree)).toContain("Укажите адрес");
  await change(name, "Иван");
  expect(button("Создать приглашение").disabled).toBe(true);
  for (const invalid of ["http://test.org", "https://localhost", "https://127.0.0.1", "https://bad..org", "https://host.org/abc"]) {
    await change(address, invalid);
    expect(button("Создать приглашение").disabled).toBe(true);
    expect(button("Запомнить адрес").disabled).toBe(true);
    expect(text(tree)).toContain("https://example.org");
  }
  await change(address, " https://Relay.example.org:443/ ");
  await click("Запомнить адрес");
  expect([...storage.values()]).toEqual(["https://relay.example.org"]);
  expect(find("input", address).value).toBe("https://relay.example.org");
  expect(button("Адрес сохранён").disabled).toBe(true);
  await change(address, "   "); await click("Забыть адрес");
  expect(storage.size).toBe(0);
  expect(invoke).toHaveBeenCalledOnce();
});

it("keeps an unsaved origin across connection methods, pause and reconnect", async () => {
  vi.mocked(invoke).mockResolvedValue("https://default.example.org");
  await click("Через интернет");
  await change(address, "https://draft.example.org");
  await click("Общая папка"); await click("Через интернет");
  expect(find("input", address).value).toBe("https://draft.example.org");
  pause(true); await flush();
  expect(find("input", address).disabled).toBe(true);
  expect(find("input", name).disabled).toBe(true);
  pause(false); await flush();
  expect(find("input", address).value).toBe("https://draft.example.org");
  expect(storage.size).toBe(0);
});

it("waits for one clipboard write, selects the code when denied and ignores a late result", async () => {
  const fake = await start({ ...view, phase: "inviting", code: "QA" });
  await click("К приглашению");
  expect(onSettings).toHaveBeenCalledOnce();
  const field = find("input", "Код приглашения");
  const select = vi.fn();
  field.ref!.current = { select };
  expect(field.readOnly).toBe(true);
  field.onFocus!({ currentTarget: { select } });
  expect(select).toHaveBeenCalledOnce();
  writeText.mockRejectedValueOnce("denied");
  await click("Скопировать");
  expect(select).toHaveBeenCalledTimes(2);
  expect(text(tree)).toContain("вручную");
  writeText.mockResolvedValueOnce(undefined);
  await click("Скопировать");
  expect(text(tree)).toContain("Код скопирован");
  writeText.mockClear();
  let resolve!: () => void;
  writeText.mockReturnValue(new Promise<void>(done => { resolve = done; }));
  const copy = button("Скопировать").onClick!;
  copy({ detail: 1 }); copy({ detail: 0 }); await flush();
  expect(writeText).toHaveBeenCalledExactlyOnceWith("QA");
  expect(button("Скопировать").disabled).toBe(true);
  await click("Отменить");
  expect(fake.close).toHaveBeenCalledOnce();
  await start({ ...view, phase: "inviting", code: "QA2" });
  resolve(); await flush();
  expect(text(tree)).not.toContain("Код скопирован");
});

it("requires the host decision and updates after the peer confirms", async () => {
  const fake = await start({ ...view, phase: "request" });
  expect(text(tree)).toContain("123ABC");
  const accept = button("Принять").onClick!;
  accept({ detail: 1 }); accept({ detail: 2 }); await flush();
  expect(fake.accept).toHaveBeenCalledOnce();
  expect(text(tree)).toContain("Ожидаем подтверждения");
  fake.tick.mockResolvedValueOnce(view);
  await vi.advanceTimersByTimeAsync(800); await flush();
  expect(text(tree)).toContain("На связи");
  fake.tick.mockRejectedValueOnce("Не удалось проверить данные сеанса.");
  await vi.advanceTimersByTimeAsync(1500); await flush();
  expect(text(tree)).toContain("Не удалось проверить");
  expect(fake.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3000);
  expect(fake.tick).toHaveBeenCalledTimes(2);
});

it("reports refusal and a failed cleanup, then never restores an old session on reconnect", async () => {
  const fake = await start({ ...view, phase: "request" });
  fake.close.mockRejectedValueOnce("отказ");
  await click("Отклонить");
  expect(text(tree)).toContain("Запрос отклонён");
  expect(text(tree)).toContain("Проверьте доступ");
  const next = await start();
  pause(true); await flush();
  expect(next.close).toHaveBeenCalledOnce();
  expect(text(tree)).toContain("отключении сети");
  pause(false); await flush();
  expect(text(tree)).not.toContain("Обсуждение");
  expect(button("Создать приглашение").disabled).toBe(false);
});

it("keeps draft and task choice on close, prevents invalid messages from ending a session", async () => {
  const fake = await start();
  await click("Обсуждение");
  expect(text(tree)).toContain("последние 24");
  expect(nodes(tree).filter(n => n.props["data-workspace-viewer-allowed"])).toHaveLength(2);
  await change("", "   ");
  expect(button("Отправить").disabled).toBe(true);
  await change("", "Текст\u0007");
  find("form").onSubmit!({ preventDefault: vi.fn() }); await flush();
  expect(fake.send).not.toHaveBeenCalled();
  expect(fake.close).not.toHaveBeenCalled();
  expect(text(tree)).toContain("управляющ");
  const draft = "Я".repeat(496) + "\n«&»";
  await change("", draft);
  find("input").onChange!({ target: { checked: true } }); await flush();
  nodes(tree).find(n => n.props.onClose)!.props.onClose!(); await flush();
  await click("Обсуждение");
  expect(find("textarea").value).toBe(draft);
  expect(find("input").checked).toBe(true);
  const enter = (shiftKey: boolean, isComposing: boolean) => find("textarea").onKeyDown!({
    key: "Enter", shiftKey, nativeEvent: { isComposing }, preventDefault: vi.fn(),
  });
  enter(true, false); enter(false, true); await flush();
  expect(fake.send).not.toHaveBeenCalled();
  enter(false, false); enter(false, false); await flush();
  expect(fake.send).toHaveBeenCalledExactlyOnceWith({ kind: "task", text: draft });
  expect(find("textarea").value).toBe("");
  expect(find("input").checked).toBe(false);
  await change("", "сообщение");
  find("form").onSubmit!({ preventDefault: vi.fn() }); await flush();
  expect(fake.send).toHaveBeenLastCalledWith({ kind: "message", text: "сообщение" });
});

it("updates the unread badge and opens the correct task, section or record", async () => {
  const fake = await start();
  const next: SessionView = { ...view,
    mine: [{ seq: 5, time: 1, kind: "task", text: "Для коллеги" }],
    theirs: [{ seq: 7, time: 2, kind: "task", text: "Для меня" },
      { seq: 8, time: 3, kind: "section", tool: "contracts" },
      { seq: 9, time: 4, kind: "record", tool: "procurement", id: "qa-1" }],
  };
  fake.tick.mockResolvedValueOnce(next);
  await vi.advanceTimersByTimeAsync(800); await flush();
  await click("Обсуждение 3");
  const boxes = () => nodes(tree).filter(n => n.props.type === "checkbox").map(n => n.props);
  expect(boxes()[0].disabled).toBe(true);
  expect(boxes()[1].disabled).toBe(false);
  fake.complete.mockResolvedValueOnce({ ...next, done: [7], peerDone: [5] });
  boxes()[1].onChange!({ target: { checked: true } }); await flush();
  expect(fake.complete).toHaveBeenCalledExactlyOnceWith(7);
  expect(boxes().map(b => b.checked)).toEqual([true, true, false]);
  await click("Открыть раздел · Реестр договоров");
  expect(onOpen).toHaveBeenLastCalledWith("contracts", undefined);
  await click("Обсуждение");
  await click("Открыть карточку · Закупки");
  expect(onOpen).toHaveBeenLastCalledWith("procurement", "qa-1");
  await click("Завершить");
  expect(fake.close).toHaveBeenCalledOnce();
});

it("shares only a section or a local record, hides private tools and web record sharing", async () => {
  const fake = await start();
  await click("Обсуждение");
  await click("Отправить ссылку · Кадры");
  expect(fake.send).toHaveBeenCalledExactlyOnceWith({ kind: "section", tool: "staff" });
  await click("Поделиться карточкой");
  const picker = nodes(tree).find(n => n.type === GlobalSearch)!.props as Parameters<typeof GlobalSearch>[0];
  expect(await picker.onShareRecord!("contracts", "qa-2")).toBe(true);
  expect(fake.send).toHaveBeenLastCalledWith({ kind: "record", tool: "contracts", id: "qa-2" });
  picker.onClose(); await flush();
  current = "settings"; render();
  expect(text(tree)).not.toContain("Отправить ссылку");
  await click("Завершить");
  await start({ ...view, online: true });
  await click("Обсуждение");
  expect(text(tree)).not.toContain("Поделиться карточкой");
});

it("keeps a failed message locally for copying without exposing it in a new session", async () => {
  const fake = await start();
  fake.send.mockRejectedValueOnce(new Error("Связь потеряна"));
  await click("Обсуждение");
  await change("", "Неотправленное сообщение");
  find("form").onSubmit!({ preventDefault: vi.fn() }); await flush();
  expect(fake.close).toHaveBeenCalledOnce();
  expect(text(tree)).toContain("Связь потеряна");
  const recover = find("textarea");
  expect(recover.value).toBe("Неотправленное сообщение");
  expect(recover.readOnly).toBe(true);
  const select = vi.fn();
  recover.onFocus!({ currentTarget: { select } });
  expect(select).toHaveBeenCalledOnce();
  expect(storage.size).toBe(0);
  expect(writeText).not.toHaveBeenCalled();
  await click("Закрыть");
  expect(nodes(tree).some(n => n.type === "textarea")).toBe(false);
  await start(); await click("Обсуждение");
  expect(find("textarea").value).toBe("");
  await change("", "Ещё один черновик");
  await click("Завершить");
  expect(nodes(tree).some(n => n.type === "textarea")).toBe(false);
  await start(); await click("Обсуждение");
  expect(find("textarea").value).toBe("");
});

it("discards a late origin read and checks a long Cyrillic name before sending one web invitation", async () => {
  let reply!: (origin: string) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise<string>(resolve => { reply = resolve; }))
    .mockResolvedValueOnce("https://correct.example.org");
  await click("Через интернет");
  expect(text(tree)).toContain("Проверяем настройки");
  expect(find("input", address).disabled).toBe(true);
  await click("Общая папка"); await click("Через интернет");
  reply("https://late.example.org"); await flush();
  expect(find("input", address).value).toBe("https://correct.example.org");
  for (const invalid of ["Я".repeat(41), "Сотрудник\u202e"]) {
    await change(name, invalid);
    expect(button("Создать приглашение").disabled).toBe(true);
    expect(button("Запросить доступ").disabled).toBe(true);
  }
  const valid = "Я".repeat(40);
  await change(name, valid);
  const fake = session({ ...view, online: true, phase: "inviting", code: "QA" });
  let release!: () => void;
  vi.mocked(Session.invite).mockReturnValueOnce(new Promise<Session>(resolve => { release = () => resolve(fake as unknown as Session); }));
  const invite = button("Создать приглашение").onClick!;
  invite({ detail: 1 }); invite({ detail: 2 }); await flush();
  expect(Session.invite).toHaveBeenCalledExactlyOnceWith(valid, "https://correct.example.org");
  expect(button("Общая папка").disabled).toBe(true);
  expect(text(tree)).toContain("Устанавливаем связь");
  pause(true); await flush(); release(); await flush();
  expect(fake.close).toHaveBeenCalledOnce();
  expect(text(tree)).not.toContain("Скопировать");
});

it("rejects stale server data locally, retains a one-time address on a storage failure", async () => {
  storage.set("sbk-tools:cowork:origin-v1", "https://invalid.example.org/?private");
  vi.mocked(invoke).mockResolvedValue("https://also.invalid");
  await click("Через интернет");
  expect(find("input", address).value).toBe("");
  await change(address, "https://once.example.org");
  vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(() => { throw new Error("private"); });
  await click("Запомнить адрес");
  expect(text(tree)).toContain("Проверьте доступ к настройкам");
  expect(text(tree)).not.toContain("private");
  expect(find("input", address).value).toBe("https://once.example.org");
  await click("Запомнить адрес");
  expect([...storage.values()]).toEqual(["https://once.example.org"]);
});

it("opens only the selected tool and shows a desktop hint outside Tauri", async () => {
  await click("RustDesk");
  expect(button("RustDesk")["aria-pressed"]).toBe(true);
  await click("EnotDesk");
  expect(button("EnotDesk")["aria-pressed"]).toBe(true);
  await click("Совместная работа");
  expect(button("Совместная работа")["aria-pressed"]).toBe(true);
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); render();
  expect(text(tree)).toContain("настольном приложении");
  expect(text(tree)).not.toContain("Создать приглашение");
  expect(text(tree)).not.toContain("EnotDesk");
  expect(invoke).not.toHaveBeenCalled();
});
