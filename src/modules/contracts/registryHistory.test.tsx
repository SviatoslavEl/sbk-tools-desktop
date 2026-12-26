import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContractEditor } from "./Contracts";
import { StaffEditor } from "../staff/Staff";
import { emptyStaff } from "../staff/types";
import { emptyContract } from "./types";
import { ensureUiListSnapshot, resetUiListCacheForTests } from "../../lib/uiListCache";
import { refreshRestoredRegistry } from "./useRegistryHistory";

const ui = vi.hoisted(() => ({
  editor: true, cursor: 0, slots: [] as unknown[], effects: [] as (() => void)[],
  history: vi.fn(), restore: vi.fn(), confirm: vi.fn(), close: vi.fn(), save: vi.fn(), reload: vi.fn(),
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useCallback: (fn: unknown, deps: unknown[]) => {
    const index = ui.cursor++;
    const previous = ui.slots[index] as { deps: unknown[]; fn: unknown } | undefined;
    if (previous && deps.every((v,i) => v === previous.deps[i])) return previous.fn;
    ui.slots[index] = { deps, fn };
    return fn;
  },
  useId: () => "history-test",
  useState: (initial: unknown) => {
    const index = ui.cursor++;
    if (!(index in ui.slots)) ui.slots[index] = typeof initial === "function" ? initial() : initial;
    return [ui.slots[index], (next: unknown) => {
      ui.slots[index] = typeof next === "function" ? next(ui.slots[index]) : next;
    }];
  },
  useRef: (initial: unknown) => ui.slots[ui.cursor++] ??= { current: initial },
  useEffect: (run: () => void, deps: unknown[]) => {
    const index = ui.cursor++;
    const previous = ui.slots[index] as unknown[] | undefined;
    if (!previous || deps.some((v,i) => v !== previous[i])) ui.effects.push(run);
    ui.slots[index] = deps;
  },
}));
vi.mock("../../lib/workspaceAccess", async original => ({
  ...await original<typeof import("../../lib/workspaceAccess")>(),
  useWorkspaceAccess: () => ({ editor: ui.editor, message: "" }),
}));
vi.mock("../../lib/confirmAction", () => ({ confirmAction: ui.confirm }));
vi.mock("../../lib/storage", async original => ({
  ...await original<typeof import("../../lib/storage")>(),
  recordHistory: ui.history, restoreHistoryVersion: ui.restore,
  getWorkspaceInfo: async () => ({ root: "" }), discardStagedAttachments: async () => {},
}));

type Props = {
  children?: ReactNode; disabled?: boolean; value?: string; "aria-label"?: string;
  onClick?: () => Promise<void> | void; onClose?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};
function text(value: ReactNode): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (isValidElement<Props>(value)) return text(value.props.children);
  return typeof value === "string" ? value : "";
}
function find(value: ReactNode, predicate: (type: unknown, props: Props) => boolean): Props | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const match = find(child, predicate);
      if (match) return match;
    }
  } else if (isValidElement<Props>(value)) {
    return predicate(value.type, value.props) ? value.props : find(value.props.children, predicate);
  }
}

const restore = "Вернуть эту версию";
const refresh = "Обновить список и историю";
const version = { id: 8, snapshot: { notes: "Прежняя версия" }, action: "updated", createdAt: "2026-03-01" };
const base = { id: "card", title: "Тест", archived: false, createdAt: "2026-01-01", updatedAt: "2026-03-01" };

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  ui.slots = []; ui.effects = []; ui.editor = true;
  ui.history.mockReset().mockResolvedValue([version]);
  ui.confirm.mockReset().mockResolvedValue(true);
  ui.reload.mockReset().mockResolvedValue(undefined);
  ui.restore.mockReset(); ui.close.mockReset(); ui.save.mockReset();
});
afterEach(() => { resetUiListCacheForTests(); vi.unstubAllGlobals(); });

describe.each(["staff", "contract-experience"] as const)("История карточки %s", module => {
  const staff = module === "staff";
  const save = staff ? "Сохранить карточку" : "Сохранить договор";
  const current = staff
    ? { ...emptyStaff(), fullName: "Сотрудник", notes: "Текущая версия" }
    : { ...emptyContract(), number: "QA-1", performingLegalEntity: "Тест", subject: "Проект", customer: "Клиент", notes: "Текущая версия" };
  const restored = { ...base, payload: { ...current, notes: "Прежняя версия" }, updatedAt: "2026-04-02" };
  const render = () => {
    ui.cursor = 0;
    const props = { onSave: ui.save, onRestored: ui.reload, onClose: ui.close };
    const tree = "fullName" in current
      ? StaffEditor({ ...props, record: { ...base, payload: current } })
      : ContractEditor({ ...props, record: { ...base, payload: current }, companies: [] });
    ui.effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const button = (label: string) => find(render(), (kind, props) => kind === "button" && text(props.children) === label);
  const notes = () => {
    const label = find(render(), (kind, props) => kind === "label" && text(props.children).trim() === "Примечания")!;
    return find(label.children, kind => kind === "textarea")!;
  };
  const open = async () => {
    ui.restore.mockResolvedValue(restored);
    render();
    if (staff) button("Примечания")!.onClick!();
    await Promise.resolve();
    expect(ui.history).toHaveBeenCalledExactlyOnceWith(module, base.id);
    return button(restore)!.onClick!;
  };

  it("отмена и утрата прав при открытом вопросе не записывают версию", async () => {
    const click = await open();
    ui.confirm.mockResolvedValueOnce(false);
    await click();
    const inProgress = click();
    ui.editor = false;
    render();
    await inProgress;
    await click();
    expect(ui.restore).not.toHaveBeenCalled();
    expect(ui.confirm).toHaveBeenCalledTimes(2);
    expect(notes().value).toBe("Текущая версия");
  });

  it("сохраняет черновик при отказе восстановления и разрешает повтор", async () => {
    const click = await open();
    notes().onChange!({ target: { value: "Черновик" } });
    ui.restore.mockRejectedValueOnce(new Error("Отказ записи"));
    await button(restore)!.onClick!();
    expect(ui.confirm).toHaveBeenCalledWith(expect.stringContaining("Несохранённые изменения"));
    expect(text(render())).toContain("Не удалось восстановить версию");
    expect(text(render())).toContain("Отказ записи");
    expect(notes().value).toBe("Черновик");
    expect(button(refresh)).toBeUndefined();
    expect(ui.reload).not.toHaveBeenCalled();
    await click();
    expect(notes().value).toBe("Прежняя версия");
    expect(ui.restore).toHaveBeenCalledTimes(2);
    expect(text(render())).toContain("Карточка без несохранённых изменений");
  });

  it.each(["список", "историю"])("после записи повторно читает %s без второй записи", async failed => {
    const click = await open();
    const read = failed === "список" ? ui.reload : ui.history;
    read.mockRejectedValueOnce(new Error("Нет связи"));
    await click();
    expect(text(render())).toContain("Версия восстановлена. Не удалось обновить " + failed);
    expect(notes().value).toBe("Прежняя версия");
    expect(button(restore)).toBeUndefined();
    expect(button(save)!.disabled).toBe(true);
    await click();
    await button(save)!.onClick!();
    expect(ui.save).not.toHaveBeenCalled();
    await button(refresh)!.onClick!();
    expect(ui.reload).toHaveBeenCalledWith(restored);
    expect(ui.reload).toHaveBeenCalledTimes(failed === "список" ? 2 : 1);
    expect(ui.restore).toHaveBeenCalledExactlyOnceWith(module, base.id, version.id);
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(button(refresh)).toBeUndefined();
    expect(button(restore)!.disabled).toBe(false);
    expect(button(save)!.disabled).toBe(false);
    expect(text(render())).not.toContain("Нет связи");
    expect(text(render())).toContain("Карточка без несохранённых изменений");
  });

  it.each(["вопрос", "запись", "обновление"])("блокирует второе действие и выход, пока выполняется %s", async phase => {
    const click = await open();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    if (phase === "вопрос") ui.confirm.mockImplementationOnce(async () => { await gate; return true; });
    if (phase === "запись") ui.restore.mockImplementationOnce(async () => { await gate; return restored; });
    if (phase === "обновление") ui.reload.mockImplementationOnce(() => gate);
    const request = click();
    await vi.waitFor(() => expect(text(render())).toContain(phase === "вопрос" ? "Ожидаем подтверждения" :
      phase === "запись" ? "Восстанавливаем версию" : "Обновляем список и историю"));
    await click();
    expect(button(save)!.disabled).toBe(true);
    await button(save)!.onClick!();
    expect(button("Отмена")!.disabled).toBe(true);
    button("Отмена")!.onClick!();
    find(render(), (_, props) => !!props.onClose)!.onClose!();
    window.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }));
    await Promise.resolve();
    expect(ui.save).not.toHaveBeenCalled();
    expect(ui.close).not.toHaveBeenCalled();
    finish();
    await request;
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.restore).toHaveBeenCalledExactlyOnceWith(module, base.id, version.id);
    expect(notes().value).toBe("Прежняя версия");
    expect(button("Отмена")!.disabled).toBe(false);
  });

  it("обнаруживает отказ чтения, даже если reload вернул предыдущий снимок", async () => {
    await ensureUiListSnapshot(module, async () => ({ records: [] }), true);
    await expect(refreshRestoredRegistry(module, async () => {
      await ensureUiListSnapshot(module, async () => { throw Error("Нет подключения"); }, true);
    })).rejects.toThrow("Нет подключения");
  });
});
