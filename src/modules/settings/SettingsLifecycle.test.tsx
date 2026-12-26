import { isValidElement, type ReactElement, type ReactNode } from "react";
// @ts-expect-error Node built-ins are provided by the test runner.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackupActivity, type BackupTask } from "./BackupActivity";
import { About, Settings } from "./Settings";
import { applicationBuild } from "../../lib/buildInfo";
import { ConfirmDialog } from "../../components/Dialog";
import { OwnerPanel } from "./OwnerPanel";
import { DeviceHub } from "../collaboration/Collaboration";
import type { BackupListItem, WorkspaceInfo } from "../../lib/storage";

const hooks = vi.hoisted(() => ({
  cursor: 0, changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
  chooseOpenPath: vi.fn(), restore: vi.fn(), verifyEncrypted: vi.fn(),
  chooseFolder: vi.fn(), setFolder: vi.fn(), pin: vi.fn(), remove: vi.fn(), audit: vi.fn(),
  rotate: vi.fn(), prune: vi.fn(), records: [] as unknown[],
  session: vi.fn(), list: vi.fn(), verify: vi.fn(), backup: vi.fn(), intelligence: vi.fn(), save: vi.fn(), reload: vi.fn(),
  readPolicy: vi.fn(), savePolicy: vi.fn(), saveTimers: vi.fn(), editor: true,
  loading: false, error: null as string | null,
  timers: { refreshSeconds: 30, backupHours: 0, retentionCount: 10, retentionDays: 180 },
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!hooks.slots[index]) hooks.slots[index] = { value: typeof initial === "function" ? initial() : initial };
    return [hooks.slots[index].value, (next: unknown) => { const value = typeof next === "function" ? next(hooks.slots[index].value) : next; if (!Object.is(value, hooks.slots[index].value)) { hooks.slots[index].value = value; hooks.changed = true; } }];
  },
  useRef: (value: unknown) => { const index = hooks.cursor++; if (!hooks.slots[index]) hooks.slots[index] = { value: { current: value } }; return hooks.slots[index].value; },
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = hooks.cursor++, previous = hooks.slots[index];
    if (previous?.deps && deps && previous.deps.length === deps.length && previous.deps.every((value, i) => Object.is(value, deps[i]))) return;
    hooks.slots[index] = { ...previous, deps };
    hooks.effects.push(() => { previous?.cleanup?.(); const cleanup = effect(); hooks.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined; });
  },
}));
vi.mock("../../hooks/useRecords", () => ({ useRecords: () => ({ records: hooks.records, loading: hooks.loading, error: hooks.error, save: hooks.save, reload: hooks.reload }) }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: hooks.editor, message: "Редактор" }) }));
vi.mock("../../lib/files", () => ({ chooseOpenPath: hooks.chooseOpenPath, chooseDirectory: hooks.chooseFolder }));
vi.mock("../../lib/storage", async (original) => ({ ...await original<typeof import("../../lib/storage")>(), setBackupSessionPassword: hooks.session, listBackups: hooks.list, restoreBackup: hooks.restore, verifyEncryptedBackup: hooks.verifyEncrypted, verifyBackup: hooks.verify, createBackup: hooks.backup,
  setWorkspaceLocation: hooks.setFolder, setBackupPinned: hooks.pin, deleteBackup: hooks.remove,
  auditAttachments: hooks.audit, rotateBackups: hooks.rotate, pruneHistory: hooks.prune,
}));
vi.mock("../intelligence/api", () => ({ getIntelligenceProviderStatus: hooks.intelligence }));
vi.mock("../../lib/sharedWorkspace", () => ({ readAccessTimers: () => hooks.timers, saveAccessTimers: hooks.saveTimers, readSharedBackupPolicy: hooks.readPolicy, saveSharedBackupPolicy: hooks.savePolicy }));

type Props = { children?: ReactNode; hidden?: boolean; disabled?: boolean; readOnly?: boolean; open?: boolean; className?: string; onClick?: () => unknown; role?: string; onChange?: (event: { target: { value: string; checked?: boolean } }) => void; value?: unknown; expanded?: boolean; onExpandedChange?: (value: boolean) => void; "aria-controls"?: string; "data-workspace-viewer-allowed"?: boolean };
let tree: ReactNode;
let showAbout = false;
const workspace: WorkspaceInfo = { root: "/tmp/sbk-settings-test", portable: false, configured: true, writable: true, editor: true, editorBusy: false, accessControlled: false, accessMessage: "Редактор", schemaVersion: 1, freeSpaceBytes: 1_000_000 };
let currentWorkspace = workspace;

function render() {
  hooks.cursor = 0; hooks.changed = false;
  tree = showAbout ? About() : Settings({ collapsed: false, onCollapsed: vi.fn(), workspace: currentWorkspace, onWorkspaceChange: vi.fn() });
  for (const effect of hooks.effects.splice(0)) effect();
}
async function flush() { for (let i = 0; i < 20; i += 1) { await Promise.resolve(); if (hooks.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<Props>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (!isValidElement<Props>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode = tree): string { if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join(""); if (isValidElement<Props>(node)) return text(node.props.children ?? null); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function button(label: string, within: ReactNode = tree) { const found = nodes(within).find((node) => node.type === "button" && text(node.props.children) === label); if (!found) throw new Error(`Button missing: ${label}`); return found; }
function section(title: string) { const found = nodes().find((node) => node.type === "section" && nodes(node).some((child) => child.type === "h2" && text(child) === title)); if (!found) throw new Error(`Section missing: ${title}`); return found; }
const interfaceFieldset = () => nodes().find((node) => node.type === "fieldset" && node.props.className?.includes("settings-interface-fields"))!;
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const copy: BackupListItem = { path: "/tmp/qa-copy.sbkbackup", fileName: "qa-copy.sbkbackup", sizeBytes: 1024, modifiedAt: "2026-09-17T09:00:00Z", pinned: false };
const sharedPolicy = { source: "shared", policy: { version: 1, backupHours: 24, retentionCount: 13, retentionDays: 75, lastSuccessAt: 0, lastAttemptAt: 0, lastError: "", lastBackupPath: "" } };

beforeEach(() => {
  hooks.cursor = 0; hooks.changed = false; hooks.slots = []; hooks.effects = []; hooks.loading = false; hooks.error = null;
  hooks.editor = true;
  showAbout = false;
  currentWorkspace = workspace;
  hooks.records = [];
  for (const fn of [hooks.chooseFolder, hooks.setFolder, hooks.pin, hooks.remove, hooks.audit, hooks.rotate, hooks.prune]) fn.mockReset();
  for (const fn of [hooks.chooseOpenPath, hooks.restore, hooks.verifyEncrypted, hooks.session, hooks.list, hooks.verify, hooks.backup, hooks.intelligence, hooks.save, hooks.reload, hooks.readPolicy, hooks.savePolicy, hooks.saveTimers]) fn.mockReset();
  hooks.list.mockResolvedValue([]); hooks.intelligence.mockResolvedValue(null); hooks.save.mockResolvedValue(undefined);
  hooks.verify.mockResolvedValue({ files: 3, unpackedBytes: 1024, sha256: "synthetic" });
  hooks.backup.mockResolvedValue(copy);
  hooks.readPolicy.mockResolvedValue(sharedPolicy); hooks.savePolicy.mockResolvedValue(sharedPolicy);
  hooks.saveTimers.mockImplementation((value) => value);
  vi.stubGlobal("window", { confirm: vi.fn(() => true), dispatchEvent: vi.fn(), setTimeout, clearTimeout });
});
afterEach(() => { for (const slot of hooks.slots) slot.cleanup?.(); vi.unstubAllGlobals(); });

describe("about build information", () => {
  it("shows the compiled identity and copies only the short support summary", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    showAbout = true; render(); await flush(); expect(text()).toContain(applicationBuild.label);
    button("Скопировать информацию о сборке").props.onClick?.(); await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(applicationBuild.supportText); expect(text()).toContain("Информация о сборке скопирована");
    expect(hooks.list).not.toHaveBeenCalled(); expect(hooks.save).not.toHaveBeenCalled();
  });
  it("keeps the summary selectable when clipboard permission is unavailable", async () => {
    vi.stubGlobal("navigator", {}); showAbout = true; render(); await flush();
    button("Скопировать информацию о сборке").props.onClick?.(); await flush();
    expect(text()).toContain("Не удалось скопировать автоматически"); expect(text()).not.toContain("Информация о сборке скопирована");
    const field = nodes().find((node) => node.type === "textarea")!;
    expect(field.props.readOnly).toBe(true); expect(field.props.value).toBe(applicationBuild.supportText);
    expect(nodes().some((node) => node.type === "details" && node.props.open)).toBe(true);
  });
});

describe("backup activity", () => {
  it.each([[0, "0 копий"], [1, "1 копия"], [2, "2 копии"], [11, "11 копий"], [21, "21 копия"]] as const)(
    "agrees the backup heading with the number of copies (%s)", async (count, label) => {
      hooks.list.mockResolvedValue(Array.from({ length: count }, (_, i) => ({ ...copy, path: `qa/${i}.sbkbackup` })));
      render(); await flush();
      button("Резервные копии").props.onClick?.(); await flush();
      const heading = nodes(section("Резервное копирование")).find(node => node.props.className === "surface-title")!;
      expect(text(heading)).toBe("Резервное копирование" + label);
    },
  );

  const activity = () => nodes().find(node => node.type === BackupActivity);
  const dialog = () => nodes().find(node => node.type === ConfirmDialog)?.props as
    { onConfirm: () => Promise<void>; pendingStatus?: ReactElement<BackupTask> } | undefined;

  it("uses elapsed time after delayed ticks, silences second-by-second announcements and stops on unmount", () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockReturnValue(2000);
    const draw = () => {
      hooks.cursor = 0;
      tree = BackupActivity({ operation: "create", startedAt: 2000 });
      for (const effect of hooks.effects.splice(0)) effect();
      return nodes().find(node => node.props.role === "timer")!;
    };
    try {
      expect(text(draw())).toBe("00:00");
      expect(nodes().filter(node => node.props.role === "status")).toHaveLength(1);
      expect(nodes().find(node => node.props.role === "status")?.props.children).toBe("Создаём резервную копию…");
      expect(nodes().some(node => node.props.className === "backup-activity-spinner")).toBe(true);
      clock.mockReturnValue(67_800);
      vi.advanceTimersByTime(1000);
      expect(text(draw())).toBe("01:05");
      expect(draw().props).toMatchObject({ "aria-live": "off" });
      clock.mockReturnValue(3_663_000);
      vi.advanceTimersByTime(1000);
      expect(text(draw())).toBe("01:01:01");
      for (const slot of hooks.slots) slot.cleanup?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["create", "verify"] as const)("shows a single %s activity only until resolution or rejection", async (operation) => {
    hooks.list.mockResolvedValue([copy]);
    render(); await flush();
    for (const success of [false, true]) {
      const job = deferred<unknown>();
      (operation === "create" ? hooks.backup : hooks.verify).mockReturnValueOnce(job.promise);
      button(operation === "create" ? "Создать резервную копию" : "Проверить").props.onClick?.();
      await flush();
      expect(nodes().filter(node => node.type === BackupActivity)).toHaveLength(1);
      expect(activity()?.props).toMatchObject({ operation, startedAt: expect.any(Number) });
      expect(text()).not.toMatch(/Создаём резервную копию|Проверяем целостность/);
      if (success) job.resolve(operation === "create" ? copy : { files: 1, unpackedBytes: 123 });
      else job.reject(new Error("Нет сети"));
      await flush();
      expect(activity()).toBeUndefined();
      expect(text()).toContain(success ? (operation === "create" ? "Резервная копия создана" : "Копия проверена") : "Нет сети");
    }
  });

  it("waits for the picker and confirmation, then reports restoration inside the modal until failure or success", async () => {
    const picker = deferred<string>();
    hooks.chooseOpenPath.mockReturnValueOnce(picker.promise);
    window.setTimeout = vi.fn() as unknown as typeof window.setTimeout;
    render(); await flush();
    button("Восстановить из файла…").props.onClick?.(); await flush();
    expect(activity()).toBeUndefined();
    picker.resolve(copy.path); await flush();
    expect(dialog()?.pendingStatus).toBeUndefined();
    for (const success of [false, true]) {
      const job = deferred<void>();
      hooks.restore.mockReturnValueOnce(job.promise);
      const result = dialog()!.onConfirm();
      await flush();
      expect(activity()).toBeUndefined();
      expect(dialog()?.pendingStatus?.type).toBe(BackupActivity);
      expect(dialog()?.pendingStatus?.props).toMatchObject({ operation: "restore", startedAt: expect.any(Number) });
      expect(text()).not.toContain("Восстанавливаем данные…");
      if (success) { job.resolve(); await result; }
      else { job.reject(new Error("Нет сети")); await expect(result).rejects.toThrow("Нет сети"); }
      await flush();
      expect(dialog()?.pendingStatus).toBeUndefined();
      expect(text()).toContain(success ? "Данные восстановлены" : "Восстановление не выполнено");
    }
    expect(dialog()).toBeUndefined();
  });
});

describe("settings navigation and backup confidence", () => {
  it("serializes the folder picker, supports cancellation and shows only a confirmed path", async () => {
    const pending = deferred<string | null>();
    hooks.chooseFolder.mockReturnValueOnce(pending.promise).mockResolvedValueOnce("/demo/Общая папка");
    hooks.setFolder.mockResolvedValue("/demo/Общая папка/ProductData");
    render(); await flush();
    const open = button("Подключить папку").props.onClick!;
    open(); open(); await flush();
    expect(hooks.chooseFolder).toHaveBeenCalledOnce();
    expect(button("Подключить папку").props.disabled).toBe(true);
    pending.resolve(null); await flush();
    expect(hooks.setFolder).not.toHaveBeenCalled();
    button("Подключить папку").props.onClick!(); await flush();
    expect(hooks.setFolder).toHaveBeenCalledExactlyOnceWith("/demo/Общая папка");
    expect(text()).toContain("/demo/Общая папка/ProductData");
  });

  it("closes administration when the user leaves the tab, without reopening it on return", async () => {
    render(); await flush();
    const panel = () => nodes().find((node) => node.type === OwnerPanel)!;
    panel().props.onExpandedChange!(true); await flush();
    expect(panel().props.expanded).toBe(true);
    button("Мои устройства").props.onClick!(); await flush();
    button("Рабочая папка").props.onClick!(); await flush();
    expect(panel().props.expanded).toBe(false);
  });

  it("stores each local refresh interval independently and changes shared backup frequency only on save", async () => {
    render(); await flush();
    for (const refreshSeconds of [0, 15, 30, 60, 300, 30]) {
      const select = nodes(section("Обновление данных")).find((node) => node.type === "select")!;
      select.props.onChange!({ target: { value: String(refreshSeconds) } }); await flush();
      expect(hooks.saveTimers).toHaveBeenLastCalledWith({ ...hooks.timers, refreshSeconds }, workspace.root);
    }
    expect(hooks.savePolicy).not.toHaveBeenCalled();
    button("Резервные копии").props.onClick!(); await flush();
    for (const backupHours of [0, 6, 12, 24, 168]) {
      const select = nodes(section("Создание и защита копий")).find((node) => node.type === "select")!;
      select.props.onChange!({ target: { value: String(backupHours) } }); await flush();
      button("Сохранить общую политику").props.onClick!(); await flush();
      expect(hooks.savePolicy).toHaveBeenLastCalledWith(workspace.root, expect.objectContaining({ backupHours }));
    }
  });

  it("preserves version checks on all interface changes and never prunes after a conflict or cancellation", async () => {
    hooks.records = [{ id: "original", title: "application", updatedAt: "snapshot-A", payload: { expiryDays: 60, historyLimit: 100 } }];
    render(); await flush();
    button("Интерфейс").props.onClick!(); await flush();
    const selectors = () => nodes(interfaceFieldset()).filter(node => node.type === "select");
    for (const expiryDays of [30, 60, 90]) {
      selectors()[0].props.onChange!({ target: { value: String(expiryDays) } }); await flush();
      expect(hooks.save).toHaveBeenLastCalledWith("application", expect.objectContaining({ expiryDays }), "original", "snapshot-A");
    }
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    selectors()[1].props.onChange!({ target: { value: "25" } }); await flush();
    expect(hooks.save).toHaveBeenCalledTimes(3);
    hooks.save.mockRejectedValueOnce(new Error("Конфликт версий"));
    selectors()[1].props.onChange!({ target: { value: "25" } }); await flush();
    expect(text()).toContain("Конфликт версий");
    expect(hooks.prune).not.toHaveBeenCalled();
    for (const historyLimit of [25, 50, 100, 200]) {
      selectors()[1].props.onChange!({ target: { value: String(historyLimit) } }); await flush();
      expect(hooks.save).toHaveBeenLastCalledWith("application", expect.objectContaining({ historyLimit }), "original", "snapshot-A");
      expect(hooks.prune).toHaveBeenLastCalledWith(historyLimit);
    }
    hooks.editor = false; render(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(true);
  });

  it("targets the correct backup on first, middle and last actions and blocks deletion of a pinned item", async () => {
    const copies = [1, 2, 3].map((id) => ({...copy, path: "/demo/" + id, fileName: "Копия " + id, pinned: id === 2 }));
    hooks.list.mockResolvedValue(copies);
    render(); await flush();
    button("Резервные копии").props.onClick!(); await flush();
    const action = (name: string, index: number) => nodes(section("Резервное копирование")).filter(node => node.type === "button" && text(node) === name)[index];
    for (const [index, item] of copies.entries()) {
      action("Проверить", index).props.onClick!(); await flush();
      expect(hooks.verify).toHaveBeenLastCalledWith(item.path);
      action(item.pinned ? "Открепить" : "Закрепить", index === 2 ? 1 : 0).props.onClick!(); await flush();
      expect(hooks.pin).toHaveBeenLastCalledWith(item.fileName, !item.pinned);
      expect(action("Удалить", index).props.disabled).toBe(item.pinned);
      if (!item.pinned) {
        vi.mocked(window.confirm).mockReturnValueOnce(false);
        action("Удалить", index).props.onClick!(); await flush();
        expect(hooks.remove).not.toHaveBeenCalledWith(item.fileName);
        action("Удалить", index).props.onClick!(); await flush();
        expect(hooks.remove).toHaveBeenLastCalledWith(item.fileName);
      }
    }
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    button("Очистить старые копии").props.onClick!(); await flush();
    expect(hooks.rotate).not.toHaveBeenCalled();
    button("Очистить старые копии").props.onClick!(); await flush();
    expect(hooks.rotate).toHaveBeenCalledExactlyOnceWith(13, 75);
    hooks.editor = false; render(); await flush();
    for (const name of ["Закрепить", "Открепить", "Удалить", "Очистить старые копии"]) expect(action(name, 0).props.disabled).toBe(true);
  });

  it("separates inspecting attachments from clearing unlinked files, including cancellation", async () => {
    hooks.audit.mockResolvedValue({storedFiles: 8, orphanedFiles: 2, orphanedBytes: 512, removedFiles: 2});
    render(); await flush();
    button("Обслуживание").props.onClick!(); await flush();
    button("Проверить", section("Контроль вложений")).props.onClick!(); await flush();
    expect(hooks.audit).toHaveBeenCalledExactlyOnceWith(false);
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    button("Очистить неподключённые").props.onClick!(); await flush();
    expect(hooks.audit).toHaveBeenCalledTimes(1);
    button("Очистить неподключённые").props.onClick!(); await flush();
    expect(hooks.audit).toHaveBeenLastCalledWith(true);
    hooks.editor = false; render(); await flush();
    expect(button("Очистить неподключённые").props.disabled).toBe(true);
    expect(button("Проверить", section("Контроль вложений")).props.disabled).toBe(false);
  });

  it("loads shared backup fields without mount writes and saves only after an explicit click", async () => {
    render(); await flush();
    const select = nodes(section("Создание и защита копий")).find((node) => node.type === "select")!;
    expect(select.props.value).toBe(24);
    expect(hooks.saveTimers).not.toHaveBeenCalled();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
    select.props.onChange?.({ target: { value: "6" } }); await flush();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
    const save = button("Сохранить общую политику").props.onClick!;
    save(); save(); await flush();
    expect(hooks.savePolicy).toHaveBeenCalledOnce();
    expect(hooks.savePolicy).toHaveBeenCalledWith(workspace.root, { backupHours: 6, retentionCount: 13, retentionDays: 75 });
    expect(hooks.saveTimers).not.toHaveBeenCalled();
  });

  it("blocks policy overwrite after a shared read error and exposes an explicit retry", async () => {
    hooks.readPolicy.mockRejectedValueOnce(new Error("SMB unavailable"));
    render(); await flush();
    expect(text()).toContain("Не удалось прочитать общую политику");
    expect(button("Сохранить общую политику").props.disabled).toBe(true);
    button("Сохранить общую политику").props.onClick?.(); await flush();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
    button("Повторить чтение политики").props.onClick?.(); await flush();
    expect(button("Сохранить общую политику").props.disabled).toBe(false);
  });

  it("shows local fallback distinctly and keeps viewers read-only", async () => {
    hooks.readPolicy.mockResolvedValue({ ...sharedPolicy, source: "local-fallback" }); hooks.editor = false;
    render(); await flush();
    expect(text()).toContain("прежние настройки только этого компьютера");
    expect(button("Сохранить общую политику").props.disabled).toBe(true);
    button("Сохранить общую политику").props.onClick?.(); await flush();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
    expect(hooks.saveTimers).not.toHaveBeenCalled();
  });

  it("shows only the selected settings group and enforces hidden in scoped CSS", async () => {
    render(); await flush();
    const groups: Array<[string, string[]]> = [
      ["Рабочая папка", ["Общая рабочая папка", "Обновление данных"]],
      ["Резервные копии", ["Создание и защита копий", "Резервное копирование"]],
      ["Интерфейс", ["Интерфейс и история"]],
      ["Обслуживание", ["Подключения ИИ", "Изоляция данных", "Контроль вложений"]],
    ];
    for (const [label, expected] of groups) {
      button(label).props.onClick?.(); await flush();
      const visible = nodes().filter((node) => node.type === "section" && node.props.hidden === false).map((node) => text(nodes(node).find((child) => child.type === "h2")));
      expect(visible).toEqual(expected);
    }
    const css = readFileSync(new URL("./settings.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.settings-module \[hidden\]\s*\{\s*display:\s*none\s*!important/);
  });

  it("opens devices for viewers without sharing the workspace grid or admin controls", async () => {
    hooks.editor = false;
    currentWorkspace = { ...workspace, editor: false, writable: false };
    render(); await flush();
    const devices = () => nodes().find((node) => node.type === DeviceHub);
    const grid = () => nodes().find((node) => node.props.className === "settings-grid")!;
    const admin = () => nodes().find((node) => node.type === "div" && isValidElement(node.props.children) && node.props.children.type === OwnerPanel)!;
    expect(devices()).toBeUndefined();
    const tab = button("Мои устройства");
    expect(tab.props.disabled).not.toBe(true);
    expect(tab.props).toMatchObject({ "aria-pressed": false, title: "RustDesk, EnotDesk и совместная работа" });
    tab.props.onClick?.(); await flush();
    expect(button("Мои устройства").props).toMatchObject({ "aria-pressed": true });
    expect(devices()).toBeDefined();
    expect(grid().props.hidden).toBe(true);
    expect(admin().props.hidden).toBe(true);
    button("Рабочая папка").props.onClick?.(); await flush();
    expect(devices()).toBeUndefined();
    expect(grid().props.hidden).toBe(false);
    expect(admin().props.hidden).toBe(false);
    expect(hooks.save).not.toHaveBeenCalled();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
  });

  it("does not call a loading or failed backup list empty; explicit retry can confirm emptiness", async () => {
    const listing = deferred<BackupListItem[]>();
    hooks.list.mockReturnValueOnce(listing.promise).mockResolvedValueOnce([]);
    render(); await flush();
    expect(text(section("Резервное копирование"))).toContain("Проверяем список копий");
    expect(text()).not.toContain("Резервных копий пока нет");
    listing.reject(new Error("Нет сети")); await flush();
    expect(text()).toContain("Состояние резервных копий не подтверждено");
    expect(text()).not.toContain("Резервных копий пока нет");
    button("Повторить загрузку").props.onClick?.(); await flush();
    expect(text()).toContain("Резервных копий пока нет");
    expect(text()).not.toContain("Состояние резервных копий не подтверждено");
  });

  it("reports the latest known backup and limits verification claims to the current session", async () => {
    const listed = [{ ...copy, modifiedAt: "2026-01-01T10:00:00Z" }, { ...copy, path: "/tmp/new.sbkbackup", fileName: "new.sbkbackup" }];
    hooks.list.mockResolvedValue(listed);
    render(); await flush();
    expect(text()).toContain(`Последняя копия: ${new Date(copy.modifiedAt).toLocaleString("ru-RU")}`);
    expect(text()).toContain("Целостность существующих копий в этом сеансе не проверялась");
    expect(listed[0].modifiedAt).toBe("2026-01-01T10:00:00Z");
    button("Проверить", section("Резервное копирование")).props.onClick?.(); await flush();
    expect(hooks.verify).toHaveBeenCalledWith(copy.path);
    expect(text()).toContain("Проверена в этом сеансе: qa-copy.sbkbackup");
    expect(text()).toContain("Повреждений не обнаружено");
    hooks.verify.mockRejectedValueOnce(new Error("Нарушена целостность"));
    button("Проверить", section("Резервное копирование")).props.onClick?.(); await flush();
    expect(text()).not.toContain("Проверена в этом сеансе:");
    expect(text()).toContain("Ошибка проверки");
  });

  it("does not display verification of the previous file under the new backup", async () => {
    hooks.list.mockResolvedValue([copy]);
    render(); await flush();
    button("Проверить", section("Резервное копирование")).props.onClick?.(); await flush();
    expect(text()).toContain("Проверена в этом сеансе:");
    hooks.backup.mockResolvedValue({ ...copy, fileName: "second.sbkbackup", sizeBytes: 132688 * 1024 });
    button("Создать резервную копию").props.onClick?.(); await flush();
    expect(text()).toContain("second.sbkbackup (129,6 МБ)");
    expect(text()).not.toContain("Проверена в этом сеансе:");
    expect(text()).not.toContain("Повреждений не обнаружено");
  });

  it("verifies an external encrypted file without requesting a restore, including in viewer mode", async () => {
    hooks.editor = false;
    hooks.chooseOpenPath.mockResolvedValue("/demo/archive.sbkbackup.ENC");
    hooks.verifyEncrypted.mockResolvedValue({ files: 9, unpackedBytes: 8040 });
    render(); await flush();
    button("Проверить файл").props.onClick?.(); await flush();
    expect(hooks.verifyEncrypted).toHaveBeenCalledWith("/demo/archive.sbkbackup.ENC", "");
    expect(text()).toContain("В режиме просмотра результат не записывается в общий журнал.");
    expect(text()).toContain("после распаковки 7,9 КБ");
    expect(text(section("Резервное копирование"))).toContain("Повреждений не обнаружено");
    expect(nodes().some(node => node.type === ConfirmDialog)).toBe(false);
    expect(hooks.restore).not.toHaveBeenCalled();
  });

  it("shows a safety warning with the selected filename and discards pending restoration on role change", async () => {
    hooks.chooseOpenPath.mockResolvedValue("C:\\Test\\База 304.sbkbackup");
    render(); await flush();
    button("Восстановить из файла…").props.onClick?.(); await flush();
    const dialog = () => nodes().find(node => node.type === ConfirmDialog);
    expect(dialog()?.props).toMatchObject({ message: expect.stringContaining("«База 304.sbkbackup»") });
    expect(dialog()?.props).toMatchObject({ message: expect.stringContaining("без шифрования") });
    hooks.editor = false; render(); await flush();
    hooks.editor = true; render(); await flush();
    expect(dialog()).toBeUndefined();
    expect(hooks.restore).not.toHaveBeenCalled();
  });

  it("disables interface writes while maintenance runs and serializes repeated backup clicks", async () => {
    const work = deferred<BackupListItem>();
    hooks.backup.mockReturnValueOnce(work.promise);
    render(); await flush();
    const create = button("Создать резервную копию").props.onClick!;
    create(); create(); await flush();
    expect(hooks.backup).toHaveBeenCalledOnce();
    button("Интерфейс").props.onClick?.(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(true);
    work.resolve(copy); await flush();
    expect(interfaceFieldset().props.disabled).toBe(false);
  });

  it("waits for settings to load before permitting a default-value overwrite", async () => {
    hooks.loading = true;
    render(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(true);
    expect(hooks.save).not.toHaveBeenCalled();
    hooks.loading = false; render(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(false);
  });

  it("keeps interface writes disabled after a read failure until a retry establishes saved settings", async () => {
    hooks.error = "Папка недоступна";
    render(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(true);
    expect(text()).toContain("Настройки не прочитаны: Папка недоступна");
    expect(hooks.save).not.toHaveBeenCalled();
    button("Повторить загрузку настроек").props.onClick?.(); await flush();
    expect(hooks.reload).toHaveBeenCalledOnce();
    expect(interfaceFieldset().props.disabled).toBe(true);
    hooks.error = null; render(); await flush();
    expect(interfaceFieldset().props.disabled).toBe(false);
  });

  it("returns controls after a failed maintenance operation without claiming success", async () => {
    hooks.backup.mockRejectedValueOnce(new Error("Папка недоступна"));
    render(); await flush();
    button("Создать резервную копию").props.onClick?.(); await flush();
    expect(text()).toContain("Ошибка: Error: Папка недоступна");
    expect(text()).not.toContain("Резервная копия создана");
    expect(interfaceFieldset().props.disabled).toBe(false);
  });

  it("opens and closes the existing compact owner panel from blocked viewer guidance without an access mutation", async () => {
    hooks.editor = false;
    currentWorkspace = { ...workspace, editor: false, editorBusy: true, ownerConfigured: true, editorOwner: { displayName: "QA user", userName: "qa", deviceName: "", startedAt: "2000-01-01T00:00:00Z" } };
    render(); await flush();
    const panel = () => nodes().find((node) => node.type === OwnerPanel)!;
    expect(panel().props.expanded).toBe(false);
    const open = button("Открыть управление сеансом");
    expect(open.props.disabled).not.toBe(true);
    expect(open.props["data-workspace-viewer-allowed"]).toBe(true);
    expect(open.props["aria-controls"]).toBe("workspace-owner-panel");
    expect(text()).toContain("Активность этого сеанса не подтверждена");
    open.props.onClick?.(); await flush();
    expect(panel().props.expanded).toBe(true);
    panel().props.onExpandedChange?.(false); await flush();
    expect(panel().props.expanded).toBe(false);
    button("Открыть управление сеансом").props.onClick?.(); await flush();
    expect(panel().props.expanded).toBe(true);
    currentWorkspace = { ...currentWorkspace, root: "/tmp/sbk-settings-other-test" };
    render(); await flush();
    expect(panel().props.expanded).toBe(false);
    expect(hooks.save).not.toHaveBeenCalled();
    expect(hooks.savePolicy).not.toHaveBeenCalled();
  });
});

it("validates the session password locally and saves no secret in the shared policy", async () => {
  render(); await flush();
  const field = (label: string) => {
    const row = nodes().find((node) => node.type === "label" && text(node).includes(label));
    if (!row) throw new Error(label);
    return nodes(row).find((node) => node.type === "input")!;
  };
  field("Защитить расписание").props.onChange?.({ target: { checked: true, value: "" } }); await flush();
  const key = "synthetic-password";
  field("Пароль этого сеанса").props.onChange?.({target:{ value:key }}); await flush();
  button("Сохранить общую политику").props.onClick?.(); await flush();
  expect(hooks.session).not.toHaveBeenCalled();
  expect(hooks.savePolicy).not.toHaveBeenCalled();
  field("Повторите пароль").props.onChange?.({target:{ value:key }}); await flush();
  button("Сохранить общую политику").props.onClick?.(); await flush();
  expect(hooks.session).toHaveBeenCalledExactlyOnceWith(key, "");
  expect(hooks.savePolicy.mock.calls[0][1].protection).toBe("session-password");
  expect(JSON.stringify(hooks.savePolicy.mock.calls)).not.toContain(key);
  expect(field("Пароль этого сеанса").props.value).toBe("");
});
