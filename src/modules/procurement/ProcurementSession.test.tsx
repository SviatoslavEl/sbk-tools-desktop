import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/Dialog";
import { chooseSavePath } from "../../lib/files";
import { listRecords, writeTextFile, writeXlsx, type StoredRecord } from "../../lib/storage";
import { procurementWorkflow } from "./workflow";
import { ProcurementProposalSource } from "../proposals/ProcurementProposalSource";
import { ProcurementEditor, ProcurementRegistry } from "./Procurement";
import { Stage2Workspace } from "./Stage2Workspace";
import { emptyChecklist, emptyRequirement, emptyProcurement, type ProcurementData, type SnapshotLink } from "./types";

const runtime = vi.hoisted(() => ({
  cursor: 0, changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
}));
vi.mock("react", async (original) => {
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => {
    const index = runtime.cursor++, old = runtime.slots[index];
    if (!old || !old.deps || !deps || old.deps.length !== deps.length || old.deps.some((value, i) => !Object.is(value, deps[i]))) runtime.slots[index] = { value: factory(), deps };
    return runtime.slots[index].value;
  };
  return {
    ...await original<typeof import("react")>(),
    useState: (initial: unknown) => {
      const index = runtime.cursor++;
      if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial };
      return [runtime.slots[index].value, (next: unknown) => {
        const value = typeof next === "function" ? next(runtime.slots[index].value) : next;
        if (!Object.is(value, runtime.slots[index].value)) { runtime.slots[index].value = value; runtime.changed = true; }
      }];
    },
    useRef: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } }; return runtime.slots[index].value; },
    useMemo: memo,
    useCallback: (callback: unknown, deps?: readonly unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = runtime.cursor++, old = runtime.slots[index];
      if (old?.deps && deps && old.deps.length === deps.length && old.deps.every((value, i) => Object.is(value, deps[i]))) return;
      runtime.slots[index] = { ...old, deps };
      runtime.effects.push(() => { old?.cleanup?.(); const cleanup = effect(); runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined; });
    },
  };
});
const registry = vi.hoisted(() => ({ records: [] as StoredRecord<ProcurementData>[], editor: true, archive: vi.fn() }));
vi.mock("../../hooks/useRecords", () => ({
  useRecords: (module: string) => ({ records: module === "procurement" ? registry.records : [], archive: registry.archive, loading: false, error: null }),
}));
vi.mock("../../lib/workspaceAccess", async original => ({
  ...await original<typeof import("../../lib/workspaceAccess")>(), useWorkspaceAccess: () => ({ editor: registry.editor, message: "" }),
}));

vi.mock("../../lib/files", async original => ({
  ...await original<typeof import("../../lib/files")>(), chooseSavePath: vi.fn(),
}));
vi.mock("../../lib/storage", async original => ({
  ...await original<typeof import("../../lib/storage")>(), listRecords: vi.fn(), writeTextFile: vi.fn(), writeXlsx: vi.fn(),
}));

type Props = {
  children?: ReactNode; disabled?: boolean; value?: string; className?: string; id?: string; role?: string;
  "aria-label"?: string; "aria-invalid"?: boolean; "aria-required"?: string; "aria-describedby"?: string;
  ref?: ((element: unknown) => void) | { current: unknown };
  onClick?: () => unknown; onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
  onConfirm?: () => unknown; onClose?: () => void;
};
type EditorProps = Parameters<typeof ProcurementEditor>[0];
let props: EditorProps;
let tree: ReactNode;
let target: EventTarget;
const saved = vi.fn(), closed = vi.fn();
const hostElements = new Map<string, { focus: ReturnType<typeof vi.fn>; scrollIntoView: ReturnType<typeof vi.fn> }>();
function render() {
  runtime.cursor = 0; runtime.changed = false; tree = ProcurementEditor(props);
  for (const node of nodes()) {
    const key = node.props.id || node.props["aria-label"];
    if (!node.props.ref || !key) continue;
    if (!hostElements.has(key)) hostElements.set(key, { focus: vi.fn(), scrollIntoView: vi.fn() });
    if (typeof node.props.ref === "function") node.props.ref(hostElements.get(key));
    else node.props.ref.current = hostElements.get(key);
  }
  for (const effect of runtime.effects.splice(0)) effect();
}
async function flush() { for (let i = 0; i < 24; i += 1) { await Promise.resolve(); if (runtime.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<Props>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (!isValidElement<Props>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode = tree): string { if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join(""); if (isValidElement<Props>(node)) return text(node.props.children ?? null); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function button(label: string) { const result = nodes().find((node) => node.type === "button" && text(node) === label); if (!result) throw new Error(`Button missing: ${label}`); return result; }
function fieldInput(labelText: string) { const label = nodes().find((node) => node.type === "label" && text(node).startsWith(labelText))!; return nodes(label).find((node) => node.type === "input" || node.type === "textarea" || node.type === GroupedNumberInput)!; }
function nameInput() { return fieldInput("Название *"); }
function fieldHost(label: string) { return hostElements.get(fieldInput(label).props.id!)!; }
function validationSummary() { return nodes().find((node) => node.props["aria-label"] === "Ошибки сохранения закупки"); }
function recommendations() { return nodes().find((node) => node.props["aria-label"] === "Рекомендации по закупке"); }
function stage() { return nodes().find((node) => node.type === Stage2Workspace) as unknown as ReactElement<{ item: ProcurementData; onChange: (next: ProcurementData) => void }>; }
function confirm() { return nodes().find((node) => node.type === ConfirmDialog); }
function escape() { const event = new Event("keydown", { cancelable: true }); Object.defineProperty(event, "key", { value: "Escape" }); target.dispatchEvent(event); return event; }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const link: SnapshotLink = { id: "snapshot", sourceModule: "calculator", sourceId: "calculation", title: "Зафиксированная цена", capturedAt: "2026-09-17T10:00:00Z", snapshot: { cost: 10 } };

beforeEach(() => {
  runtime.cursor = 0; runtime.changed = false; runtime.slots = []; runtime.effects = [];
  hostElements.clear();
  registry.records = []; registry.editor = true; registry.archive.mockReset();
  vi.mocked(chooseSavePath).mockReset().mockResolvedValue(null);
  vi.mocked(listRecords).mockReset().mockResolvedValue([]);
  vi.mocked(writeXlsx).mockReset().mockResolvedValue(undefined);
  vi.mocked(writeTextFile).mockReset().mockResolvedValue(undefined);
  saved.mockReset().mockResolvedValue(undefined); closed.mockReset();
  const record: StoredRecord<ProcurementData> = { id: "procurement", title: "Закупка", archived: false, createdAt: "2026-09-17T10:00:00Z", updatedAt: "2026-09-17T10:00:00Z", payload: { ...emptyProcurement(), name: "Закупка", customer: "Заказчик", subject: "Работы", nmc: 100, calculations: [structuredClone(link)] } };
  props = { record, onSave: saved, onClose: closed, readOnly: false };
  target = new EventTarget();
  vi.stubGlobal("window", { addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) });
});
afterEach(() => { for (const slot of runtime.slots) slot.cleanup?.(); vi.unstubAllGlobals(); });

describe("compact procurement workspace", () => {
  it("keeps the three required fields first and moves optional advice into a toggle", async () => {
    props = { initialValue: emptyProcurement(), onSave: saved, onClose: closed };
    render(); await flush();
    const fields = nodes().filter(node => node.type === "input" || node.type === "textarea");
    expect(fields.slice(0, 3).map(node => node.props.id)).toEqual(
      ["Название *", "Заказчик *", "Предмет *"].map(label => fieldInput(label).props.id),
    );
    const review = () => nodes().find(node => node.props.className === "bid-review")!.props as Props & { hidden: boolean };
    const toggle = () => nodes().find(node => node.props.className?.includes("bid-review-toggle"))!;
    expect(review().hidden).toBe(true);
    toggle().props.onClick!(); await flush();
    expect(review().hidden).toBe(false);
    expect(text(recommendations())).toContain("НМЦ не указана");
    button("3 Цена").props.onClick!(); await flush();
    expect(review().hidden).toBe(true);
    expect(saved).not.toHaveBeenCalled();
  });

  it("uses the same stage and section state in the compact selector and full navigation", async () => {
    render(); await flush();
    const chooseStage = () => nodes().find(node => node.props["aria-label"] === "Этап подготовки закупки")!;
    const chooseSection = () => nodes().find(node => node.props["aria-label"]?.startsWith("Раздел этапа"))!;
    chooseStage().props.onChange!({ target: { value: "price" } }); await flush();
    expect(chooseSection().props.value).toBe("calculations");
    chooseSection().props.onChange!({ target: { value: "rebid" } }); await flush();
    expect(chooseStage().props.value).toBe("price");
    expect(text()).toContain("Мастер переторжки");
    button("7 Результат").props.onClick!(); await flush();
    expect(chooseStage().props.value).toBe("result");
    expect(chooseSection()).toBeUndefined();
    expect(saved).not.toHaveBeenCalled();
  });
});

describe("procurement save and close lifecycle", () => {
  it("explains the lifetime of rebid steps in the wizard and retains the linked VAT default", async () => {
    props.record!.payload.calculations[0].snapshot.priceVatRate = 22;
    render(); await flush();
    expect(text()).not.toContain("Настройки мастера действуют до закрытия карточки");
    button("3 Цена").props.onClick!(); await flush();
    const section = nodes().find(node => node.props.className === "procurement-section-select");
    nodes(section).find(node => node.type === "select")!.props.onChange!({ target: { value: "rebid" } });
    await flush();
    expect(text()).toContain("Настройки мастера действуют до закрытия карточки");
    expect(text()).toContain("Чтобы сохранить шаги в Excel, нажмите «Экспорт таблицы»");
    expect(button("Экспорт таблицы").props.disabled).toBe(true);
    const vat = nodes().find(node => node.type === "label" && text(node).startsWith("НДС в цене предложения"));
    expect(nodes(vat).find(node => node.type === "select")!.props.value).toBe(22);
    props = { ...props, readOnly: true }; render(); await flush();
    expect(text()).toContain("Рассчитать и выгрузить шаги можно в режиме редактора");
    expect(text()).not.toContain("нажмите «Экспорт таблицы»");
    expect(saved).not.toHaveBeenCalled();
  });

  it("blocks saving a procurement with an out-of-range participation weight", async () => {
    const seed = { ...emptyProcurement(), name: "Аудит", customer: "Заказчик", subject: "Аудит", nmc: 250_000 };
    seed.goNoGoCriteria[0].weight = 500;
    props = { initialValue: seed, onSave: saved, onClose: closed };
    render(); await flush();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).not.toHaveBeenCalled();
    expect(text(validationSummary())).toContain("вес критерия");
  });

  it("saves an unknown-NMC draft without converting it to a known price", async () => {
    props = { initialValue: { ...emptyProcurement(), name: "Извещение без НМЦ", customer: "Заказчик", subject: "Аудит", notes: "НМЦ в источнике не указана" }, onSave: saved, onClose: closed };
    render(); await flush();
    const nmcLabel = nodes().find((node) => node.type === "label" && text(node).trim() === "НМЦ")!;
    expect(nodes(nmcLabel).find((node) => node.type === GroupedNumberInput)!.props.value).toBe("");
    expect(text(recommendations())).toContain("НМЦ не указана");
    expect(text(recommendations())).toContain("не блокируют сохранение");
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0][0]).toMatchObject({ status: "Черновик", nmc: 0, notes: "НМЦ в источнике не указана" });
  });

  it.each([[-1, "Черновик"], [Number.NaN, "Черновик"], [0, "Подготовка"], [0, "Подана"]] as const)("does not waive invalid/required NMC for %s and %s", async (nmc, status) => {
    props = { initialValue: { ...emptyProcurement(), name: "Закупка", customer: "Заказчик", subject: "Аудит", nmc, status }, onSave: saved, onClose: closed };
    render(); await flush(); button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).not.toHaveBeenCalled(); expect(validationSummary()).toBeDefined();
    expect(text(validationSummary())).toContain("НМЦ");
  });
  it("saves a commercial request in preparation after marking that the customer did not set an NMC", async () => {
    props = { initialValue: { ...emptyProcurement(), name: "Запрос цены", customer: "Заказчик", subject: "Аудит", status: "Подготовка" }, onSave: saved, onClose: closed };
    render(); await flush();
    const choice = fieldInput("Заказчик не установил НМЦ");
    choice.props.onChange!({ target: { value: "", checked: true } }); await flush();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0][0]).toMatchObject({ status: "Подготовка", nmcNotRequired: true, nmc: 0 });
  });
  it("opens an intelligence result as an unsaved new card and saves only on the normal action", async () => {
    const seed = { ...emptyProcurement(), name: "Закупка из ИИ", customer: "Заказчик", subject: "Услуги", nmc: 250_000, notes: "Источник: тестовый документ" };
    props = { initialValue: seed, onSave: saved, onClose: closed };
    render(); await flush();
    expect(nameInput().props.value).toBe("Закупка из ИИ");
    expect(stage().props.item.notes).toBe("Источник: тестовый документ");
    expect(saved).not.toHaveBeenCalled();
    nameInput().props.onChange!({ target: { value: "Проверенная закупка" } }); await flush();
    expect(seed.name).toBe("Закупка из ИИ");
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0][0]).toMatchObject({ name: "Проверенная закупка", nmc: 250_000, notes: seed.notes });
    expect(saved.mock.calls[0][1]).toBeUndefined();
  });

  it("does not let an intelligence seed replace the payload of an existing record", async () => {
    props = { ...props, initialValue: { ...emptyProcurement(), name: "Чужой ответ ИИ", nmc: 999 } };
    render(); await flush();
    expect(nameInput().props.value).toBe("Закупка");
    expect(stage().props.item.nmc).toBe(100);
    expect(saved).not.toHaveBeenCalled();
  });

  it("blocks same-tick duplicate saves and stale mutation handlers until the write finishes", async () => {
    const writing = deferred<void>(); saved.mockReturnValueOnce(writing.promise);
    render();
    const save = button("Сохранить закупку").props.onClick!;
    const changeName = nameInput().props.onChange!;
    const previousStage = stage().props;
    save(); save();
    changeName({ target: { value: "Не должно попасть в запись" } });
    previousStage.onChange({ ...previousStage.item, notes: "Отложенный результат" });
    await flush();
    expect(saved).toHaveBeenCalledOnce();
    expect(nameInput().props.value).toBe("Закупка");
    expect(stage().props.item.notes).toBe("");
    expect(button("Сохраняем…").props.disabled).toBe(true);
    writing.resolve(); await flush();
    expect(text()).toContain("Закупка сохранена в рабочей папке");
    expect(button("Сохранить закупку").props.disabled).toBe(false);
  });

  it("preserves dirty form data after a failure and permits one explicit retry", async () => {
    saved.mockRejectedValueOnce(new Error("Сеть недоступна"));
    render(); nameInput().props.onChange!({ target: { value: "Исправленная закупка" } }); await flush();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(text()).toContain("Закупка не сохранена");
    expect(text()).toContain("Сеть недоступна");
    expect(text()).toContain("есть несохранённые изменения");
    expect(nameInput().props.value).toBe("Исправленная закупка");
    expect(closed).not.toHaveBeenCalled();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).toHaveBeenCalledTimes(2);
    expect(saved.mock.calls[1][0].name).toBe("Исправленная закупка");
    expect(saved.mock.calls[1][0].calculations).toEqual([link]);
    expect(text()).not.toContain("есть несохранённые изменения");
  });

  it("does not let the hook's internal Escape close a clean form during a pending save", async () => {
    const writing = deferred<void>(); saved.mockReturnValueOnce(writing.promise);
    render(); button("Сохранить закупку").props.onClick!();
    expect(escape().defaultPrevented).toBe(true); await flush();
    escape(); button("Закрыть").props.onClick!(); await flush();
    expect(closed).not.toHaveBeenCalled();
    writing.resolve(); await flush(); escape();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("protects an already-open discard callback if saving starts before confirmation", async () => {
    const writing = deferred<void>(); saved.mockReturnValueOnce(writing.promise);
    render(); nameInput().props.onChange!({ target: { value: "Несохранённое" } }); await flush();
    escape(); await flush();
    const discard = confirm()!.props.onConfirm!;
    button("Сохранить закупку").props.onClick!();
    discard(); await flush(); escape();
    expect(closed).not.toHaveBeenCalled();
    const unload = new Event("beforeunload", { cancelable: true });
    target.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    writing.reject(new Error("Сеть недоступна")); await flush();
    escape(); await flush();
    expect(confirm()).toBeDefined();
    confirm()!.props.onConfirm!();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("rejects stale field, snapshot, expert and save callbacks after edit rights are lost", async () => {
    render();
    const changeName = nameInput().props.onChange!;
    const save = button("Сохранить закупку").props.onClick!;
    const expert = stage().props;
    button("3 Цена").props.onClick!(); await flush();
    const selection = nodes().find((node) => typeof node.type === "function" && node.type.name === "LinkSelection") as ReactElement<{
      addLink: (key: "calculations", value: SnapshotLink) => void;
      remove: (key: "calculations", id: string) => void;
    }>;
    props = { ...props, readOnly: true }; render();
    changeName({ target: { value: "Запрещённая правка" } });
    selection.props.addLink("calculations", { ...link, id: "new", sourceId: "new" });
    selection.props.remove("calculations", link.id);
    expert.onChange({ ...expert.item, notes: "Запоздалая обработка документа" });
    save(); await flush();
    expect(saved).not.toHaveBeenCalled();
    expect(stage().props.item.name).toBe("Закупка");
    expect(stage().props.item.notes).toBe("");
    expect(stage().props.item.calculations).toEqual([link]);
    expect(text()).toContain("Режим просмотра");
  });
});

describe("procurement required-field feedback", () => {
  beforeEach(() => {
    props = { initialValue: emptyProcurement(), onSave: saved, onClose: closed };
  });

  it("marks each missing required field after Save and separates errors from optional NMC advice", async () => {
    render(); await flush();
    expect(nameInput().props["aria-invalid"]).toBe(false);
    expect(validationSummary()).toBeUndefined();
    expect(fieldHost("Название *").focus).not.toHaveBeenCalled();
    button("Сохранить закупку").props.onClick!(); await flush();
    for (const [label, message] of [["Название *", "Укажите название закупки."], ["Заказчик *", "Укажите заказчика."], ["Предмет *", "Укажите предмет закупки."]]) {
      const input = fieldInput(label);
      expect(input.props["aria-required"]).toBe("true");
      expect(input.props["aria-invalid"]).toBe(true);
      const hint = nodes().find((node) => node.props.id === input.props["aria-describedby"]);
      expect(text(hint)).toBe(message);
      expect(hint?.props.className).toContain("procurement-field-error");
    }
    expect(validationSummary()?.props.role).toBe("alert");
    expect(text(validationSummary())).toContain("Укажите название закупки.");
    expect(text(validationSummary())).not.toContain("НМЦ");
    expect(text(recommendations())).toContain("НМЦ не указана");
    expect(text(recommendations())).not.toContain("Укажите название");
    expect(text()).not.toContain("Черновик можно сохранить");
    expect(fieldHost("Название *").focus).toHaveBeenCalledOnce();
    expect(fieldHost("Название *").scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(saved).not.toHaveBeenCalled();
  });

  it.each(["name", "customer", "subject"] as const)("focuses the first missing %s field, including whitespace-only input", async (missing) => {
    const labels = { name: "Название *", customer: "Заказчик *", subject: "Предмет *" };
    props = { ...props, initialValue: { ...emptyProcurement(), name: "Закупка", customer: "Заказчик", subject: "Услуги", [missing]: " \n\t " } };
    render(); await flush(); button("Сохранить закупку").props.onClick!(); await flush();
    expect(fieldInput(labels[missing]).props["aria-invalid"]).toBe(true);
    expect(fieldHost(labels[missing]).focus).toHaveBeenCalledOnce();
    for (const key of ["name", "customer", "subject"] as const) {
      if (key !== missing) {
        expect(fieldInput(labels[key]).props["aria-invalid"]).toBe(false);
        expect(fieldHost(labels[key]).focus).not.toHaveBeenCalled();
      }
    }
    expect(saved).not.toHaveBeenCalled();
  });

  it("returns from another workflow stage before focusing the required card field", async () => {
    render(); await flush(); button("3 Цена").props.onClick!(); await flush();
    expect(nodes().some((node) => node.props.id?.endsWith("-name"))).toBe(false);
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(nameInput()).toBeDefined();
    expect(fieldHost("Название *").focus).toHaveBeenCalledOnce();
    expect(saved).not.toHaveBeenCalled();
  });

  it("clears corrected field hints without stealing focus and permits a normal unknown-NMC draft save", async () => {
    render(); await flush(); button("Сохранить закупку").props.onClick!(); await flush();
    nameInput().props.onChange!({ target: { value: "Новая закупка" } }); await flush();
    expect(nameInput().props["aria-invalid"]).toBe(false);
    expect(nameInput().props["aria-describedby"]).toBeUndefined();
    expect(nodes().filter((node) => node.props.className?.includes("procurement-field-error"))).toHaveLength(2);
    expect(fieldHost("Заказчик *").focus).not.toHaveBeenCalled();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(fieldHost("Заказчик *").focus).toHaveBeenCalledOnce();
    fieldInput("Заказчик *").props.onChange!({ target: { value: "Заказчик" } }); await flush();
    fieldInput("Предмет *").props.onChange!({ target: { value: "Услуги" } }); await flush();
    expect(validationSummary()).toBeUndefined();
    expect(fieldInput("НМЦ").props["aria-required"]).toBeUndefined();
    button("Сохранить закупку").props.onClick!(); await flush();
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0][0]).toMatchObject({ name: "Новая закупка", customer: "Заказчик", subject: "Услуги", status: "Черновик", nmc: 0 });
    expect(text()).toContain("Закупка сохранена в рабочей папке");
  });

  it("keeps existing non-required validation blocking and focuses its error summary", async () => {
    props = { ...props, initialValue: { ...emptyProcurement(), name: "Закупка", customer: "Заказчик", subject: "Услуги", nmc: -1 } };
    render(); await flush(); button("Сохранить закупку").props.onClick!(); await flush();
    expect(text(validationSummary())).toContain("НМЦ");
    expect(recommendations()).toBeUndefined();
    expect(hostElements.get("Ошибки сохранения закупки")?.focus).toHaveBeenCalledOnce();
    expect(nameInput().props["aria-invalid"]).toBe(false);
    expect(saved).not.toHaveBeenCalled();
  });

  it("does not focus or expose editor validation when a stale Save callback loses editing rights", async () => {
    render(); await flush(); const save = button("Сохранить закупку").props.onClick!;
    props = { ...props, readOnly: true }; render(); await flush(); save(); await flush();
    expect(validationSummary()).toBeUndefined();
    expect(nameInput().props["aria-invalid"]).toBe(false);
    expect(fieldHost("Название *").focus).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
  });
});

describe.each([true, false])("procurement navigation and exports, readOnly=%s", (readOnly) => {
  const section = () => nodes().find(node => node.props["aria-label"]?.startsWith("Раздел этапа"));
  async function openExports() {
    props.readOnly = readOnly;
    render(); await flush();
    button("5 Документы").props.onClick!(); await flush();
    section()!.props.onChange!({ target: { value: "exports" } }); await flush();
    expect(nodes().find(n => n.type === "fieldset")!.props.disabled).toBe(false);
  }

  it("routes every stage and section without mutating the record", async () => {
    props.readOnly = readOnly;
    const before = structuredClone(props.record);
    render(); await flush();
    for (const [index, group] of procurementWorkflow.entries()) {
      button(`${index + 1} ${group.label}`).props.onClick!(); await flush();
      expect(nodes().find(n => n.props["aria-label"] === "Этап подготовки закупки")!.props.value).toBe(group.id);
      for (const [id] of group.sections) {
        if (group.sections.length > 1) {
          section()!.props.onChange!({ target: { value: id } }); await flush();
          expect(section()!.props.value).toBe(id);
        } else expect(section()).toBeUndefined();
        if (id.startsWith("s2:")) expect(stage().props).toMatchObject({ section: id.slice(3), readOnly });
      }
    }
    expect(props.record).toEqual(before);
    expect(saved).not.toHaveBeenCalled();
  });

  it("rechecks the matrix only after path selection and retries after a registry fault", async () => {
    const item = props.record!.payload;
    item.nmc = 0;
    item.nmcNotRequired = true;
    item.requirements = [
      { ...emptyRequirement(), text: "Сертификат", source: "ТЗ <1>", evidenceKind: "Сотрудник", status: "Подтверждено" },
      { ...emptyRequirement(), text: "Опыт", source: "ТЗ 2", evidenceKind: "Опыт", status: "Подтверждено" },
      { ...emptyRequirement(), text: "Лицензия", status: "Неприменимо" },
    ];
    await openExports();
    const click = () => button("Сводка и матрица HTML").props.onClick!();
    click(); await flush();
    expect(listRecords).not.toHaveBeenCalled();
    expect(writeTextFile).not.toHaveBeenCalled();
    vi.mocked(chooseSavePath).mockResolvedValue("qa.html");
    vi.mocked(listRecords).mockRejectedValueOnce(new Error("Нет связи с реестром"));
    click(); await flush();
    expect(text()).toContain("Нет связи с реестром");
    expect(writeTextFile).not.toHaveBeenCalled();
    click(); click(); await flush();
    expect(text()).not.toContain("Нет связи с реестром");
    expect(listRecords).toHaveBeenCalledWith("staff");
    expect(listRecords).toHaveBeenCalledWith("contract-experience");
    expect(writeTextFile).toHaveBeenCalledOnce();
    const [path, content] = vi.mocked(writeTextFile).mock.calls[0];
    expect(path).toBe("qa.html");
    expect(content).toContain("Заказчик не установил");
    expect(content).toContain("<td>ТЗ &lt;1&gt;</td><td>Сотрудник</td><td>Требует уточнения</td>");
    expect(content).not.toContain("<td>Подтверждено</td>");
    expect(content).not.toContain("Лицензия: Неприменимо");
    expect(item.requirements[0].status).toBe("Подтверждено");
    expect(saved).not.toHaveBeenCalled();
  });

  it("allows cancellation, blocks overlapping XLSX writes and recovers after failure", async () => {
    props.record!.payload.checklist = [{ ...emptyChecklist(), text: "Проверка", responsible: "QA", done: true, dueDate: "2028-02-29" }];
    await openExports();
    const click = () => button("Чек-лист XLSX").props.onClick!();
    click(); await flush();
    expect(writeXlsx).not.toHaveBeenCalled();
    const pending = deferred<void>();
    vi.mocked(chooseSavePath).mockResolvedValue("qa.xlsx");
    vi.mocked(writeXlsx).mockReturnValueOnce(pending.promise);
    click(); click(); await flush();
    expect(writeXlsx).toHaveBeenCalledOnce();
    expect(button("Чек-лист XLSX").props.disabled).toBe(true);
    expect(text()).toContain("Подготовка документа");
    pending.reject(new Error("Файл занят")); await flush();
    expect(text()).toContain("Файл занят");
    expect(button("Чек-лист XLSX").props.disabled).toBe(false);
    click(); await flush();
    expect(text()).not.toContain("Файл занят");
    expect(writeXlsx).toHaveBeenCalledTimes(2);
    expect(vi.mocked(writeXlsx).mock.calls[1][1].rows[1]).toEqual(["Да", "Проверка", "QA", "2028-02-29"]);
    expect(saved).not.toHaveBeenCalled();
  });
});

describe.each([true, false])("procurement list, editor=%s", editor => {
  it("keeps first, middle and last actions attached to their own rows before and after filtering", async () => {
    registry.editor = editor;
    const show = () => { runtime.cursor = 0; tree = ProcurementRegistry({ onCreateProposal: vi.fn() }); };
    const byLabel = (label: string) => nodes().find(node => node.props["aria-label"] === label);
    const change = (label: string, value: string) => { byLabel(label)!.props.onChange!({ target: { value } }); show(); };
    show();
    expect(text()).toContain(editor ? "Создайте первую закупку" : "В реестре пока нет закупок");
    expect(text().includes("Добавить закупку")).toBe(editor);
    registry.records = Array.from({ length: 7 }, (_, i) => ({
      ...props.record!, id: String(i + 1), payload: { ...props.record!.payload, name: "QA-" + (i + 1),
        platform: i === 6 ? "Тест" : "Стенд", status: i % 2 ? "Подготовка" : "Черновик" },
    }));
    show();
    for (const filtered of [false, true]) {
      if (filtered) {
        change("Поиск по закупкам", "  сТеНд  ");
        change("Статус закупки", "Подготовка");
      }
      const rows = nodes().filter(n => n.type === "tr" && n.key !== null);
      expect(rows.map(row => row.key)).toEqual(filtered ? ["2", "4", "6"] : ["1", "2", "3", "4", "5", "6", "7"]);
      for (const position of [0, Math.floor(rows.length / 2), rows.length - 1]) {
        const id = rows[position].key!;
        const label = "QA-" + id;
        for (const action of [nodes(rows[position]).find(n => n.type === "button")!, byLabel("Открыть закупку " + label)!]) {
          action.props.onClick!(); show();
          const card = nodes().find(n => n.type === ProcurementEditor)!;
          expect(card.props).toMatchObject({ record: { id }, readOnly: !editor });
          card.props.onClose!(); show();
        }
        byLabel("Создать КП из закупки " + label)!.props.onClick!(); show();
        const proposal = nodes().find(n => n.type === ProcurementProposalSource)!;
        expect(proposal.props).toMatchObject({ recordId: id, data: { name: label } });
        proposal.props.onClose!(); show();
        const archive = () => byLabel("Архивировать " + label);
        if (!editor) { expect(archive()).toBeUndefined(); continue; }
        registry.archive.mockClear();
        archive()!.props.onClick!(); show();
        expect(confirm()!.props).toMatchObject({ message: label });
        confirm()!.props.onClose!(); show();
        expect(registry.archive).not.toHaveBeenCalled();
        archive()!.props.onClick!(); show();
        await confirm()!.props.onConfirm!(); show();
        expect(registry.archive).toHaveBeenCalledExactlyOnceWith(id);
      }
    }
    change("Поиск по закупкам", "QA-7");
    expect(text()).toContain("у них другой статус");
    byLabel("Снять ограничение по статусу")!.props.onClick!(); show();
    expect(byLabel("Открыть закупку QA-7")).toBeDefined();
    button("Сбросить все").props.onClick!(); show();
    expect(nodes().filter(n => n.type === "tr" && n.key !== null)).toHaveLength(7);
  });
});
