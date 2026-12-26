import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VersionHistory } from "./VersionHistory";
import { ConfirmDialog, Dialog } from "./Dialog";
import { Archive } from "../modules/archive/Archive";
import { TenderCalendar } from "../modules/tender-calendar/TenderCalendar";
import { emptyTenderSchedule } from "../modules/tender-calendar/types";
import type { StoredRecord } from "../lib/storage";

const runtime = vi.hoisted(() => ({
  cursor: 0, changed: false, editor: true,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
  list: vi.fn(), archiveOne: vi.fn(), archiveMany: vi.fn(), deleteOne: vi.fn(), deleteMany: vi.fn(), history: vi.fn(), restoreVersion: vi.fn(), scheduleArchive: vi.fn(),
  schedules: [] as StoredRecord<unknown>[],
}));
vi.mock("react", async (original) => {
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => { const index = runtime.cursor++, old = runtime.slots[index]; if (!old || !old.deps || !deps || old.deps.length !== deps.length || old.deps.some((value, i) => !Object.is(value, deps[i]))) runtime.slots[index] = { value: factory(), deps }; return runtime.slots[index].value; };
  return {
    ...await original<typeof import("react")>(),
    useState: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial }; return [runtime.slots[index].value, (next: unknown) => { const value = typeof next === "function" ? next(runtime.slots[index].value) : next; if (!Object.is(value, runtime.slots[index].value)) { runtime.slots[index].value = value; runtime.changed = true; } }]; },
    useRef: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } }; return runtime.slots[index].value; },
    useMemo: memo,
    useCallback: (callback: unknown, deps?: readonly unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => { const index = runtime.cursor++, old = runtime.slots[index]; if (old?.deps && deps && old.deps.length === deps.length && old.deps.every((value, i) => Object.is(value, deps[i]))) return; runtime.slots[index] = { ...old, deps }; runtime.effects.push(() => { old?.cleanup?.(); const cleanup = effect(); runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined; }); },
  };
});
vi.mock("react-dom", async (original) => ({ ...await original<typeof import("react-dom")>(), createPortal: (children: ReactNode) => children }));
vi.mock("../lib/storage", async (original) => ({ ...await original<typeof import("../lib/storage")>(), listRecords: runtime.list, archiveRecord: runtime.archiveOne, archiveRecords: runtime.archiveMany, deleteRecord: runtime.deleteOne, deleteRecords: runtime.deleteMany, recordHistory: runtime.history, restoreHistoryVersion: runtime.restoreVersion }));
vi.mock("../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: runtime.editor, message: "Тестовый доступ" }) }));
vi.mock("../hooks/useRecords", () => ({ useRecords: (module: string) => ({ records: module === "tender-calendar" ? runtime.schedules : [], loading: false, error: null, archive: runtime.scheduleArchive }) }));

type Props = { children?: ReactNode; disabled?: boolean; closeDisabled?: boolean; open?: boolean; className?: string; "aria-label"?: string; onClick?: (event: { stopPropagation: () => void }) => unknown; onChange?: (event: { target: { checked: boolean } }) => unknown; onConfirm?: () => Promise<void>; onClose?: () => void };
let tree: ReactNode;
let component: () => ReactNode;
function render() { runtime.cursor = 0; runtime.changed = false; tree = component(); for (const effect of runtime.effects.splice(0)) effect(); }
async function flush() { for (let i = 0; i < 24; i += 1) { await Promise.resolve(); if (runtime.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<Props>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (!isValidElement<Props>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode = tree): string { if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join(""); if (isValidElement<Props>(node)) return text(node.props.children ?? null); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function button(label: string) { const found = nodes().find((node) => node.type === "button" && text(node) === label); if (!found) throw new Error(`Button missing: ${label}`); return found; }
function click(label: string) { return button(label).props.onClick?.({ stopPropagation: vi.fn() }); }
const confirm = () => nodes().find((node) => node.type === ConfirmDialog);
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const record = (id: string): StoredRecord => ({ id, title: `Тест ${id}`, payload: {}, archived: true, createdAt: "2026-09-17T10:00:00Z", updatedAt: "2026-09-17T10:00:00Z" });

beforeEach(() => {
  runtime.cursor = 0; runtime.changed = false; runtime.slots = []; runtime.effects = []; runtime.editor = true; runtime.schedules = [];
  for (const fn of [runtime.list, runtime.archiveOne, runtime.archiveMany, runtime.deleteOne, runtime.deleteMany, runtime.history, runtime.restoreVersion, runtime.scheduleArchive]) fn.mockReset();
  runtime.list.mockResolvedValue([]);
  runtime.history.mockResolvedValue([{ id: 1, action: "updated", createdAt: "2026-09-17T10:00:00Z", snapshot: { name: "Прежнее" } }]);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", { body: {} });
});
afterEach(() => { for (const slot of runtime.slots) slot.cleanup?.(); vi.unstubAllGlobals(); });

describe("history and archive operation boundaries", () => {
  it("holds history confirmation open, blocks duplicate restores and surfaces failure for retry", async () => {
    const work = deferred<void>();
    const restore = vi.fn().mockReturnValueOnce(work.promise).mockResolvedValueOnce(undefined);
    component = () => VersionHistory({ module: "staff", id: "s", title: "Карточка", payload: { name: "Новое" }, onRestore: restore });
    render(); click("История"); await flush();
    click("Восстановить это состояние"); await flush();
    const pending = confirm()!;
    const outcome = pending.props.onConfirm!().catch((reason: Error) => reason);
    await pending.props.onConfirm!(); await flush();
    expect(restore).toHaveBeenCalledOnce();
    expect(confirm()).toBeDefined();
    expect(nodes().find((node) => node.type === Dialog)?.props.closeDisabled).toBe(true);
    pending.props.onClose?.(); await flush();
    expect(confirm()).toBeDefined();
    work.reject(new Error("Папка недоступна"));
    expect(await outcome).toMatchObject({ message: "Папка недоступна" }); await flush();
    expect(confirm()).toBeDefined();
    expect(text()).toContain("Папка недоступна");
    await confirm()!.props.onConfirm!(); await flush();
    expect(restore).toHaveBeenCalledTimes(2);
    expect(confirm()).toBeUndefined();
  });

  it("distinguishes archive loading/read failure from a verified empty archive", async () => {
    const loading = deferred<StoredRecord[]>();
    runtime.list.mockImplementation(() => loading.promise);
    component = Archive;
    render(); await flush();
    expect(text()).toContain("Загружаем архив");
    expect(text()).not.toContain("В архиве нет записей");
    loading.reject(new Error("Чтение не удалось")); await flush();
    expect(text()).toContain("Чтение не удалось");
    expect(text()).not.toContain("В архиве нет записей");
    runtime.list.mockResolvedValue([]);
    click("Повторить загрузку"); await flush();
    expect(text()).toContain("В архиве нет записей");
    expect(text()).not.toContain("Чтение не удалось");
    expect(text().split("В архиве нет записей")).toHaveLength(2);
    expect(nodes().filter((node) => node.type === "details")).toHaveLength(0);
  });

  it("opens only populated archive sections and keeps empty types compact", async () => {
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("one")] : []);
    component = Archive; render(); await flush();
    const sections = nodes().filter((node) => node.type === "details");
    expect(sections).toHaveLength(6); expect(sections.filter((node) => node.props.open)).toHaveLength(1);
    expect(text(sections.find((node) => node.props.open))).toContain("Тест one");
    expect(text()).not.toContain("В архиве нет записей");
  });

  it("serializes single-row restore and delete, keeping records visible on failure", async () => {
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("one"), record("two")] : []);
    const pending = deferred<void>(); runtime.archiveOne.mockReturnValueOnce(pending.promise);
    component = Archive; render(); await flush();
    const restoreClick = button("Восстановить").props.onClick!;
    restoreClick({ stopPropagation: vi.fn() }); restoreClick({ stopPropagation: vi.fn() });
    // Re-entry through a different action is also blocked by the same ref.
    click("Удалить навсегда"); await flush();
    expect(runtime.archiveOne).toHaveBeenCalledOnce();
    expect(runtime.deleteOne).not.toHaveBeenCalled();
    expect(nodes().filter((node) => node.type === "button" && text(node) === "Восстановить").every((node) => node.props.disabled)).toBe(true);
    pending.reject(new Error("Не удалось восстановить")); await flush();
    expect(text()).toContain("Тест one");
    expect(text()).toContain("Не удалось восстановить");
    runtime.archiveOne.mockResolvedValueOnce(undefined);
    click("Восстановить"); await flush();
    expect(runtime.archiveOne).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed bulk confirmation with exact checked IDs and permits a later retry", async () => {
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("one"), record("two")] : []);
    runtime.archiveMany.mockRejectedValueOnce(new Error("Отказ групповой операции")).mockResolvedValueOnce(undefined);
    component = Archive; render(); await flush();
    nodes().find((node) => node.props["aria-label"] === "Выбрать Тест one")!.props.onChange!({ target: { checked: true } }); await flush();
    click("Восстановить выбранные (1)"); await flush();
    await expect(confirm()!.props.onConfirm!()).rejects.toThrow("Отказ групповой операции"); await flush();
    expect(confirm()).toBeDefined();
    expect(runtime.archiveMany).toHaveBeenCalledWith("staff", ["one"], false);
    await confirm()!.props.onConfirm!(); await flush();
    expect(confirm()).toBeUndefined();
    expect(runtime.archiveMany).toHaveBeenCalledTimes(2);
  });

  it("returns the calendar archive promise and only closes confirmation after success", async () => {
    runtime.schedules = [{ ...record("schedule"), archived: false, payload: { ...emptyTenderSchedule(), procurementTitle: "Проверка календаря" } }];
    runtime.scheduleArchive.mockRejectedValueOnce(new Error("Не записано")).mockResolvedValueOnce(undefined);
    component = TenderCalendar; render(); await flush();
    click("Распределение"); await flush();
    nodes().find((node) => node.props["aria-label"] === "Архивировать Проверка календаря")!.props.onClick!({ stopPropagation: vi.fn() }); await flush();
    await expect(confirm()!.props.onConfirm!()).rejects.toThrow("Не записано"); await flush();
    expect(confirm()).toBeDefined();
    await confirm()!.props.onConfirm!(); await flush();
    expect(confirm()).toBeUndefined();
    expect(runtime.scheduleArchive).toHaveBeenCalledTimes(2);
  });
});

async function previewArchive() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const storage = await vi.importActual<typeof import("../lib/storage")>("../lib/storage");
  runtime.list.mockImplementation(storage.listRecords);
  runtime.archiveOne.mockImplementation(storage.archiveRecord);
  runtime.archiveMany.mockImplementation(storage.archiveRecords);
  runtime.deleteOne.mockImplementation(storage.deleteRecord);
  runtime.deleteMany.mockImplementation(storage.deleteRecords);
  component = Archive;
  return storage;
}

function check(label: string, checked = true) {
  const control = nodes().find((node) => node.props["aria-label"] === "Выбрать " + label);
  expect(control).toBeDefined();
  control!.props.onChange!({ target: { checked } });
}

describe("archive access, selection and persisted preview data", () => {
  it.each(["staff", "procurement", "calculator", "contract-experience", "commercial-proposals", "tender-calendar"] as const)(
    "restores only checked %s records, retaining attachments and linked IDs after reopening", async (module) => {
      const storage = await previewArchive();
      const payload = {
        source: { recordId: "source-id" }, procurementId: "purchase-id", staffIds: ["staff-id"],
        documents: [{ relativePath: "attachments/staff/one/file.pdf", sha256: "a".repeat(64), sizeBytes: 27 }],
      };
      for (const id of ["one", "two", "three", "active"]) {
        await storage.saveRecord(module, "Запись " + id, payload, id);
      }
      await storage.archiveRecord(module, "one");
      await storage.archiveRecords(module, ["two", "three"]);
      expect((await storage.listRecords(module)).map((row) => row.id)).toEqual(["active"]);
      render(); await flush();
      expect(text()).not.toContain("Запись active");
      expect(text()).toContain("Записей в архиве: 3");
      const all = nodes().find((node) => node.type === "input" && !node.props["aria-label"])!;
      all.props.onChange!({ target: { checked: true } }); await flush();
      check("Запись two", false); await flush();
      click("Восстановить выбранные (2)"); await flush();
      await confirm()!.props.onConfirm!(); await flush();
      expect(text()).toContain("Записей в архиве: 1");
      expect(text()).toContain("Запись two");
      expect((await storage.listRecords(module)).map((row) => row.id).sort()).toEqual(["active", "one", "three"]);
      for (const slot of runtime.slots) slot.cleanup?.();
      runtime.slots = []; runtime.effects = [];
      render(); await flush();
      click("Восстановить"); await flush();
      expect(text()).toContain("В архиве нет записей");
      const restored = await storage.listRecords(module);
      expect(restored).toHaveLength(4);
      for (const row of restored) expect(row.payload).toEqual(payload);
      expect(runtime.deleteOne).not.toHaveBeenCalled();
      expect(runtime.deleteMany).not.toHaveBeenCalled();
    },
  );

  it("distinguishes malformed preview data from an empty archive and preserves it on failed writes", async () => {
    const storage = await previewArchive();
    const key = "sbk-tools:records:staff";
    localStorage.setItem(key, "damaged");
    render(); await flush();
    expect(text()).toContain("Не удалось прочитать записи");
    expect(text()).not.toContain("В архиве нет записей");
    await expect(storage.deleteRecord("staff", "a")).rejects.toThrow("Не удалось прочитать");
    await expect(storage.archiveRecord("staff", "a", false)).rejects.toThrow("Не удалось прочитать");
    expect(localStorage.getItem(key)).toBe("damaged");
    localStorage.setItem(key, "[]");
    click("Повторить загрузку"); await flush();
    expect(text()).toContain("В архиве нет записей");
  });

  it("invalidates old callbacks after losing editor access, including after a later sign-in", async () => {
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("one")] : []);
    component = Archive;
    render(); await flush();
    const oldRestore = button("Восстановить").props.onClick!;
    check("Тест one"); await flush(); click("Удалить выбранные"); await flush();
    const oldConfirm = confirm()!.props.onConfirm!;
    runtime.editor = false; render(); await flush();
    expect(confirm()).toBeUndefined();
    expect(text()).toContain("Режим просмотра");
    expect(nodes().filter((node) => node.type === "input" || node.type === "button")).toHaveLength(0);
    for (const editor of [false, true]) {
      runtime.editor = editor; render(); await flush();
      oldRestore({ stopPropagation: vi.fn() });
      await expect(oldConfirm()).rejects.toThrow("заново выберите");
      expect(text()).not.toContain("Удалить выбранные");
    }
    expect(runtime.archiveOne).not.toHaveBeenCalled();
    expect(runtime.deleteOne).not.toHaveBeenCalled();
    expect(runtime.deleteMany).not.toHaveBeenCalled();
  });

  it("coalesces slow viewer refreshes and discards an obsolete response", async () => {
    runtime.editor = false;
    const slow = deferred<StoredRecord[]>();
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? slow.promise : []);
    component = Archive;
    render(); await flush();
    const tick = () => window.dispatchEvent(new CustomEvent("sbk-workspace-refresh", { detail: { scheduled: true } }));
    tick(); tick(); await flush();
    expect(runtime.list).toHaveBeenCalledTimes(6);
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("new")] : []);
    window.dispatchEvent(new Event("sbk-workspace-refresh")); await flush();
    slow.resolve([record("old")]); await flush();
    expect(text()).toContain("Тест new"); expect(text()).not.toContain("Тест old");
    runtime.list.mockResolvedValue([]); tick(); await flush();
    expect(text()).toContain("В архиве нет записей");
  });

  it("blocks stale deletion after cancellation, change of version and a mixed active/archived selection", async () => {
    const storage = await previewArchive();
    for (const id of ["a", "b", "c"]) await storage.saveRecord("staff", "Тест " + id, {}, id);
    await storage.archiveRecords("staff", ["a", "b"]);
    render(); await flush();
    click("Удалить навсегда"); await flush();
    const cancelled = confirm()!;
    cancelled.props.onClose!(); await flush();
    await expect(cancelled.props.onConfirm!()).rejects.toThrow("заново выберите");
    check("Тест a"); check("Тест b"); await flush();
    click("Удалить выбранные"); await flush();
    const versions = (await storage.listRecords("staff", true)).filter((row) => row.archived);
    await storage.saveRecord("staff", "Изменено", { changed: true }, "a");
    await expect(confirm()!.props.onConfirm!()).rejects.toThrow("изменилось");
    await expect(storage.deleteRecord("staff", "c")).rejects.toThrow("изменилось");
    await expect(storage.archiveRecords("staff", ["b", "missing"], false)).rejects.toThrow("изменилось");
    await expect(storage.archiveRecords("staff", ["b", "b"], false)).rejects.toThrow("изменилось");
    expect((await storage.listRecords("staff", true)).find((row) => row.id === "b")).toEqual(versions.find((row) => row.id === "b"));
    await storage.archiveRecord("staff", "a");
    await expect(storage.deleteRecords("staff", ["a", "b"], ["old", "old"])).rejects.toThrow("изменилось");
    expect(await storage.listRecords("staff", true)).toHaveLength(3);
    window.dispatchEvent(new Event("sbk-workspace-refresh")); await flush();
    expect(confirm()).toBeUndefined();
    check("Изменено"); check("Тест b"); await flush();
    click("Удалить выбранные"); await flush();
    await confirm()!.props.onConfirm!(); await flush();
    expect(text()).toContain("В архиве нет записей");
    expect((await storage.listRecords("staff", true)).map((row) => row.id)).toEqual(["c"]);
  });

  it("refuses to delete a contract referenced by payments, allowing restore instead", async () => {
    const storage = await previewArchive();
    const module = "contract-experience";
    const ledger = { revision: 3, operations: [{ id: "op-archive", allocations: [{ contractId: "a", amount: 13000 }] }], audit: [] };
    await storage.saveRecord(module, "Договор", {}, "a");
    await storage.saveDraft(module, ledger, "payments-ledger-v1");
    await storage.archiveRecord(module, "a");
    render(); await flush();
    click("Удалить навсегда"); await flush();
    await expect(confirm()!.props.onConfirm!()).rejects.toThrow("журналом оплат");
    confirm()!.props.onClose!(); await flush();
    click("Восстановить"); await flush();
    expect(await storage.listRecords(module)).toHaveLength(1);
    expect(await storage.readDraft(module, "payments-ledger-v1")).toEqual(ledger);
  });

  it("does not offer an already committed deletion a second time on cleanup or refresh failure", async () => {
    runtime.list.mockImplementation(async (module: string) => module === "staff" ? [record("one"), record("two")] : []);
    runtime.deleteOne.mockRejectedValueOnce("Записи удалены. Часть файлов осталась в хранилище.");
    component = Archive;
    render(); await flush();
    click("Удалить навсегда"); await flush();
    runtime.list.mockRejectedValue(new Error("Папка недоступна"));
    await confirm()!.props.onConfirm!(); await flush();
    expect(confirm()).toBeUndefined();
    expect(text()).toContain("Часть файлов осталась");
    expect(text()).toContain("Папка недоступна");
    expect(text()).not.toContain("Тест one");
    expect(text()).toContain("Тест two");
    expect(button("Удалить навсегда").props.disabled).toBe(true);
    click("Удалить навсегда"); await flush();
    expect(confirm()).toBeUndefined();
    expect(runtime.deleteOne).toHaveBeenCalledExactlyOnceWith("staff", "one", record("one").updatedAt);
  });
});

describe("archive row positions and large lists", () => {
  it.each([0, 1, 2])("runs single restore, selection and permanent deletion for position %i", async (index) => {
    const storage = await previewArchive();
    for (const id of ["a", "b", "c"]) await storage.saveRecord("staff", "Тест " + id, { link: id }, id);
    await storage.archiveRecords("staff", ["a", "b", "c"]);
    render(); await flush();
    const snapshot = await storage.listRecords("staff", true);
    const target = snapshot[index];
    const byPosition = (label: string) => nodes().filter((node) => node.type === "button" && text(node) === label)[index];
    check(target.title); await flush(); check(target.title, false); await flush();
    expect(text()).not.toContain("Удалить выбранные");
    const restoreOne = byPosition("Восстановить").props.onClick!;
    restoreOne({ stopPropagation: vi.fn() }); restoreOne({ stopPropagation: vi.fn() }); await flush();
    expect(runtime.archiveOne).toHaveBeenCalledOnce();
    expect((await storage.listRecords("staff")).map((row) => row.id)).toEqual([target.id]);
    await storage.archiveRecord("staff", target.id);
    window.dispatchEvent(new Event("sbk-workspace-refresh")); await flush();
    byPosition("Удалить навсегда").props.onClick!({ stopPropagation: vi.fn() }); await flush();
    const action = confirm()!.props.onConfirm!;
    await Promise.all([action(), action()]); await flush();
    expect(runtime.deleteOne).toHaveBeenCalledOnce();
    expect(await storage.listRecords("staff", true)).toEqual(snapshot.filter((item) => item.id !== target.id));
  });

  it("renders a large archive, preserving the selected Cyrillic title and rejecting oversized requests", async () => {
    const storage = await previewArchive();
    const title = "Тест № 751 «" + "ДлинноеНазвание".repeat(22) + "»\n<&>";
    const rows = Array.from({ length: 751 }, (_, index) => record(String(index)));
    rows[750].title = title;
    localStorage.setItem("sbk-tools:records:staff", JSON.stringify(rows));
    const started = performance.now();
    render(); await flush();
    const elapsed = performance.now() - started;
    expect(text()).toContain("Записей в архиве: 751");
    check(title); await flush();
    click("Восстановить выбранные (1)"); await flush();
    const save = performance.now();
    await confirm()!.props.onConfirm!(); await flush();
    console.log("Archive React handlers, 751 rows, ms, read / restore with reload", elapsed, performance.now() - save);
    expect((await storage.listRecords("staff")).map((row) => row.title)).toEqual([title]);
    await expect(storage.deleteRecords("staff", Array(50001).fill("a"))).rejects.toThrow("Слишком много");
    expect(await storage.listRecords("staff", true)).toHaveLength(751);
  });
});
