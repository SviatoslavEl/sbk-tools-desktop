import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredRecord } from "../../lib/storage";
import { Calculator } from "./Calculator";
import { initialCalculatorData, type CalculatorData } from "./types";
import { calculate } from "./engine";
import { sourcePrice } from "../proposals/sources";

// Run the real component's event handlers and effects, preserving hook slots
// across renders. This intentionally does not simulate DOM layout or children.
const runtime = vi.hoisted(() => ({
  cursor: 0,
  changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
  editor: true,
  store: { records: [] as StoredRecord<CalculatorData>[], loading: false, error: null as string | null, save: vi.fn(), archive: vi.fn(), reload: vi.fn() },
  readDraft: vi.fn(), saveDraft: vi.fn(), clearDraft: vi.fn(), importText: vi.fn(), exportText: vi.fn(), confirm: vi.fn(),
}));

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const same = (left?: readonly unknown[], right?: readonly unknown[]) => left !== undefined && right !== undefined && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.slots[index];
    if (!slot || !same(slot.deps, deps)) runtime.slots[index] = { value: factory(), deps };
    return runtime.slots[index].value;
  };
  return {
    ...react,
    useState: (initial: unknown) => {
      const index = runtime.cursor++;
      if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial };
      return [runtime.slots[index].value, (next: unknown) => {
        const value = typeof next === "function" ? next(runtime.slots[index].value) : next;
        if (!Object.is(value, runtime.slots[index].value)) { runtime.slots[index].value = value; runtime.changed = true; }
      }];
    },
    useRef: (initial: unknown) => {
      const index = runtime.cursor++;
      if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } };
      return runtime.slots[index].value;
    },
    useMemo: memo,
    useCallback: (callback: unknown, deps?: readonly unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = runtime.cursor++;
      const previous = runtime.slots[index];
      if (previous && same(previous.deps, deps)) return;
      runtime.slots[index] = { ...previous, deps };
      runtime.effects.push(() => {
        previous?.cleanup?.();
        const cleanup = effect();
        runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined;
      });
    },
  };
});
vi.mock("../../hooks/useRecords", () => ({ useRecords: () => runtime.store }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: runtime.editor, message: "Тестовый доступ" }) }));
vi.mock("../../lib/storage", () => ({ listRecords: async () => runtime.store.records, readDraft: runtime.readDraft, saveDraft: runtime.saveDraft, clearDraft: runtime.clearDraft }));
vi.mock("../../lib/files", () => ({ importText: runtime.importText, exportText: runtime.exportText }));

type Props = Parameters<typeof Calculator>[0];
type ElementProps = { children?: ReactNode; onClick?: () => unknown; onChange?: (event: { target: { value: string } }) => unknown; value?: unknown; disabled?: boolean; className?: string };
let tree: ReactNode;
let props: Props;

function render(next = props) {
  props = next;
  runtime.cursor = 0;
  runtime.changed = false;
  tree = Calculator(props);
  const effects = runtime.effects.splice(0);
  for (const effect of effects) effect();
}

async function flush() {
  // Chains include draft queue -> storage -> setState -> effect -> status.
  // Keep microtasks progressing even when an intermediate link has no update.
  for (let turn = 0; turn < 24; turn += 1) {
    await Promise.resolve();
    if (runtime.changed) render();
  }
}

function nodes(node: ReactNode = tree): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<ElementProps>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}

function text(node: ReactNode = tree): string {
  if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join("");
  if (isValidElement<ElementProps>(node)) return text(node.props.children ?? null);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

function button(label: string) {
  const value = nodes().find((node) => node.type === "button" && text(node.props.children) === label);
  if (!value) throw new Error(`Button missing: ${label}`);
  return value;
}

function nameInput() {
  const label = nodes().find((node) => node.type === "label" && text(node.props.children).startsWith("Название расчёта"));
  const input = nodes(label).find((node) => node.type === "input");
  if (!input) throw new Error("Calculation name input missing");
  return input;
}

function sessionDisabled() {
  return nodes().find((node) => node.type === "fieldset" && node.props.className?.includes("calculator-session"))?.props.disabled;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const payload = (name: string): CalculatorData => ({ ...structuredClone(initialCalculatorData), name });
const record = (id: string, name = id): StoredRecord<CalculatorData> => ({ id, title: name, payload: payload(name), archived: false, createdAt: "2026-09-17T10:00:00Z", updatedAt: "2026-09-17T10:00:00Z" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-17T10:00:00Z"));
  runtime.cursor = 0; runtime.changed = false; runtime.slots = []; runtime.effects = []; runtime.editor = true;
  runtime.store.records = []; runtime.store.loading = false; runtime.store.error = null;
  for (const mock of [runtime.store.save, runtime.store.archive, runtime.store.reload, runtime.readDraft, runtime.saveDraft, runtime.clearDraft, runtime.importText, runtime.exportText, runtime.confirm]) mock.mockReset();
  runtime.readDraft.mockResolvedValue(null);
  runtime.saveDraft.mockResolvedValue(undefined);
  runtime.clearDraft.mockResolvedValue(undefined);
  runtime.store.save.mockImplementation(async (title: string, data: CalculatorData, id?: string) => ({ ...record(id || "created", title), payload: structuredClone(data) }));
  runtime.store.archive.mockResolvedValue(undefined);
  runtime.confirm.mockReturnValue(true);
  vi.stubGlobal("window", { confirm: runtime.confirm, setTimeout, clearTimeout });
  props = {};
});

afterEach(() => {
  for (const slot of runtime.slots) slot.cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("calculator session data safety", () => {
  it("only updates a restored shared draft after an edit, even after changing tools", async () => {
    runtime.readDraft.mockResolvedValue(payload("Черновик 3.0.4"));
    render(); await flush();
    render({ active: false }); await flush();
    await vi.advanceTimersByTimeAsync(1_500); await flush();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    render({ active: true }); await flush();
    nameInput().props.onChange?.({ target: { value: "Новая правка" } }); await flush();
    await vi.advanceTimersByTimeAsync(500); await flush();
    expect(runtime.saveDraft).toHaveBeenCalledExactlyOnceWith("calculator", expect.objectContaining({ name: "Новая правка" }), "new");
  });

  it("leaves a colleague's new draft intact until the returning editor explicitly opens it", async () => {
    runtime.editor = false;
    runtime.readDraft.mockResolvedValue(payload("Черновик 3.0.4"));
    render(); await flush();
    render({ active: false }); await flush();
    runtime.readDraft.mockResolvedValue(payload("Новая версия коллеги"));
    runtime.editor = true; render(); await flush();
    await vi.advanceTimersByTimeAsync(1_500); await flush();
    render({ active: true }); await flush();
    expect(nameInput().props.value).toBe("Черновик 3.0.4");
    button("Открыть из базы").props.onClick?.(); await flush();
    expect(nameInput().props.value).toBe("Новая версия коллеги");
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
  });

  it.each([undefined, "first"])("keeps viewer calculations separate after editor handoff (%s)", async (id) => {
    runtime.store.records = [record("first"), record("second")];
    runtime.readDraft.mockResolvedValue(payload("Черновик коллеги"));
    runtime.editor = false;
    render({ openRecordId: id }); await flush();
    nameInput().props.onChange?.({ target: { value: "Локальный расчёт" } }); await flush();
    render({ active: false }); await flush();
    runtime.editor = true; render(); await flush();
    await vi.advanceTimersByTimeAsync(1_500); await flush();
    render({ active: true }); await flush();
    expect(nameInput().props.value).toBe("Локальный расчёт");
    expect(runtime.store.save).not.toHaveBeenCalled();
    button("Сохранить как копию").props.onClick?.(); await flush();
    expect(runtime.store.save).toHaveBeenCalledExactlyOnceWith("Локальный расчёт", expect.objectContaining({ name: "Локальный расчёт" }), undefined);
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
  });

  it("does not preserve an old editor's draft over a colleague's draft on record switch", async () => {
    runtime.store.records = [record("first"), record("second")];
    render({ openRecordId: "first" }); await flush();
    nameInput().props.onChange?.({ target: { value: "Локальная правка" } }); await flush();
    runtime.editor = false; render({ active: false }); await flush();
    runtime.editor = true; render({ active: true }); await flush();
    runtime.store.records = [record("first"), record("second", "Актуальный второй")];
    const switcher = nodes().find((node) => node.type === "select" && node.props.value === "first");
    switcher?.props.onChange?.({ target: { value: "second" } }); await flush();
    expect(runtime.confirm).toHaveBeenCalledOnce();
    expect(nameInput().props.value).toBe("Актуальный второй");
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps the chat calculation isolated and returns the checked result (editor=%s)", async (editor) => {
    runtime.editor = editor;
    const onReturn = vi.fn(async () => {});
    const input: CalculatorData = { ...payload("Расчёт из чата"), cost: 1_100_000, expenses: [], mode: "price-to-margin", proposedPrice: 1_220_000, priceVatRate: 22 };
    render({ chatSession: { input, onReturn } });
    await flush();
    nameInput().props.onChange!({ target: { value: "Проверка" } });
    await flush(); await vi.advanceTimersByTimeAsync(1_000); await flush();
    expect(sessionDisabled()).toBe(false);
    expect(text()).not.toContain("Сохранить в базу");
    expect(text()).not.toContain("Текущий расчёт");
    button("Вставить результат в чат").props.onClick!();
    await flush();
    expect(onReturn).toHaveBeenCalledWith(expect.objectContaining({ priceGross: 1_220_000, profit: -100_000 }), 22);
    expect(runtime.readDraft).not.toHaveBeenCalled();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    expect(runtime.store.save).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
  });

  it("показывает десятичную запятую в марже и сохраняет точность расчёта", async () => {
    runtime.readDraft.mockResolvedValue({ ...payload("Доли"), mode: "price-to-margin", priceAmountType: "with-vat",
      priceVatRate:22, proposedPrice:1_220_000, cost:795_000, expenses:[], minMargin:15, warningMargin:20 });
    render({}); await flush();
    expect(text()).toContain("20,5%");
    expect(text()).not.toContain("20.5%");
  });

  it("test.98 #19 · показывает недобор копейки у минимальной маржи, даже если процент округляется до 15%", async () => {
    runtime.readDraft.mockResolvedValue({ ...payload("Граница"), mode: "price-to-margin", priceAmountType: "with-vat",
      priceVatRate:22, proposedPrice:1_220_003.66, cost:850_002.56, expenses:[], minMargin:15, warningMargin:20 });
    render({}); await flush();
    expect(text()).toContain("До маржи 15% не хватает 0,01");
    expect(text()).toContain("< 15%");
  });

  it("requires explicit confirmation before handing a loss-making price to КП", async () => {
    const data = { ...payload("Убыточный расчёт"), mode: "price-to-margin" as const, proposedPrice: 500_000, expenses: [] };
    runtime.readDraft.mockResolvedValue(data);
    const create = vi.fn(); render({ onCreateProposal: create }); await flush();
    expect(calculate(data).profit).toBeLessThan(0);
    button("Создать КП").props.onClick?.(); await flush();
    expect(create).not.toHaveBeenCalled(); expect(text()).toContain("Расчёт показывает убыток");
    button("Вернуться к расчёту").props.onClick?.(); await flush();
    expect(create).not.toHaveBeenCalled(); expect(nameInput().props.value).toBe(data.name);
    button("Создать КП").props.onClick?.(); await flush();
    button("Создать черновик с этой ценой").props.onClick?.(); await flush();
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0].lines[0].unitPrice).toBe(sourcePrice(calculate(data).priceGross));
    expect(create.mock.calls[0][0].source.wasUnsaved).toBe(true);
    expect(runtime.store.save).not.toHaveBeenCalled();
  });

  it("uses the computed margin-mode price, not the stale proposed-price field", async () => {
    const data = { ...payload("Положительная маржа"), proposedPrice: 1, expenses: [] };
    runtime.readDraft.mockResolvedValue(data);
    const create = vi.fn(); render({ onCreateProposal: create }); await flush();
    button("Создать КП").props.onClick?.(); await flush();
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0].lines[0].unitPrice).toBe(sourcePrice(calculate(data).priceGross));
    expect(create.mock.calls[0][0].lines[0].unitPrice).not.toBe("1.00");
    expect(create.mock.calls[0][0]).not.toHaveProperty("cost");
  });

  it("never overwrites the new draft while a deep-linked registry loads slowly", async () => {
    runtime.store.loading = true;
    const consumed = vi.fn();
    render({ openRecordId: "linked", onRecordOpened: consumed });
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(sessionDisabled()).toBe(true);
    expect(runtime.readDraft).not.toHaveBeenCalled();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    runtime.store.records = [record("linked", "Запрошенный расчёт")];
    runtime.store.loading = false;
    render();
    await flush();
    expect(nameInput().props.value).toBe("Запрошенный расчёт");
    expect(runtime.readDraft).toHaveBeenCalledWith("calculator", "linked");
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(sessionDisabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.saveDraft).not.toHaveBeenCalled();
  });

  it("blocks writes after an initial draft read failure and recovers only by explicit retry", async () => {
    runtime.readDraft.mockRejectedValueOnce(new Error("Сеть недоступна")).mockResolvedValueOnce(payload("Не потерять"));
    render(); await flush();
    expect(sessionDisabled()).toBe(true);
    expect(text()).toContain("Запись поверх него остановлена");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    button("Повторить загрузку черновика").props.onClick?.();
    await flush();
    expect(nameInput().props.value).toBe("Не потерять");
    expect(sessionDisabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(450); await flush();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    nameInput().props.onChange?.({ target: { value: "Проверка после повтора" } }); await flush();
    await vi.advanceTimersByTimeAsync(450); await flush();
    expect(runtime.saveDraft).toHaveBeenCalledWith("calculator", expect.objectContaining({ name: "Проверка после повтора" }), "new");
  });

  it("does not let a late initial new-draft read replace a newly requested saved record", async () => {
    const oldRead = deferred<CalculatorData | null>();
    runtime.readDraft.mockImplementation((_module: string, id: string) => id === "new" ? oldRead.promise : Promise.resolve(null));
    runtime.store.records = [record("linked", "Нужная сохранённая запись")];
    render(); await flush();
    expect(sessionDisabled()).toBe(true);
    // The app keeps Calculator mounted while another tool is visible; a later
    // dashboard task can therefore target it before its initial read returns.
    render({ active: false }); await flush();
    render({ active: true, openRecordId: "linked" }); await flush();
    expect(nameInput().props.value).toBe("Нужная сохранённая запись");
    oldRead.resolve(payload("Старый отдельный черновик")); await flush();
    expect(nameInput().props.value).toBe("Нужная сохранённая запись");
    await vi.advanceTimersByTimeAsync(450); await flush();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
  });

  it("honours the latest record request when the previous record's draft is still loading", async () => {
    const firstRead = deferred<CalculatorData | null>();
    runtime.store.records = [record("first", "Первый расчёт"), record("second", "Второй расчёт")];
    runtime.readDraft.mockImplementation((_module: string, id: string) => id === "first" ? firstRead.promise : Promise.resolve(null));
    const firstConsumed = vi.fn();
    const secondConsumed = vi.fn();
    render({ openRecordId: "first", onRecordOpened: firstConsumed }); await flush();
    expect(sessionDisabled()).toBe(true);
    render({ openRecordId: "second", onRecordOpened: secondConsumed }); await flush();
    firstRead.resolve(null); await flush();
    expect(nameInput().props.value).toBe("Второй расчёт");
    expect(firstConsumed).not.toHaveBeenCalled();
    expect(secondConsumed).toHaveBeenCalledOnce();
    expect(runtime.readDraft).toHaveBeenLastCalledWith("calculator", "second");
  });

  it("does not consume a failed deep link and retries the same record without overwriting any draft", async () => {
    runtime.store.records = [record("linked", "Нужный расчёт")];
    runtime.readDraft.mockRejectedValueOnce(new Error("Не удалось прочитать файл")).mockResolvedValueOnce(null);
    const consumed = vi.fn();
    render({ openRecordId: "linked", onRecordOpened: consumed }); await flush();
    expect(sessionDisabled()).toBe(true);
    expect(consumed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    button("Повторить загрузку черновика").props.onClick?.(); await flush();
    expect(nameInput().props.value).toBe("Нужный расчёт");
    expect(consumed).toHaveBeenCalledOnce();
    expect(runtime.readDraft).toHaveBeenNthCalledWith(2, "calculator", "linked");
  });

  it("retains the same typed session while hidden and resumes without reading an older draft", async () => {
    render(); await flush();
    nameInput().props.onChange?.({ target: { value: "Последнее изменение" } });
    await flush();
    render({ active: false }); await flush();
    expect(nameInput().props.value).toBe("Последнее изменение");
    await vi.advanceTimersByTimeAsync(450); await flush();
    expect(runtime.saveDraft).toHaveBeenLastCalledWith("calculator", expect.objectContaining({ name: "Последнее изменение" }), "new");
    render({ active: true }); await flush();
    expect(nameInput().props.value).toBe("Последнее изменение");
    expect(runtime.readDraft).toHaveBeenCalledTimes(1);
  });

  it("requires explicit replacement consent for New and Import and preserves data when cancelled", async () => {
    runtime.readDraft.mockResolvedValue(payload("Рабочий черновик"));
    runtime.confirm.mockReturnValue(false);
    runtime.importText.mockResolvedValue({ content: JSON.stringify({ data: payload("Импортированный") }) });
    render(); await flush();
    button("Новый").props.onClick?.(); await flush();
    expect(runtime.confirm).toHaveBeenCalledWith(expect.stringContaining("Его черновик будет заменён"));
    expect(nameInput().props.value).toBe("Рабочий черновик");
    button("Импорт").props.onClick?.(); await flush();
    expect(runtime.confirm).toHaveBeenCalledTimes(2);
    expect(nameInput().props.value).toBe("Рабочий черновик");
    expect(text()).toContain("Замена черновика отменена");
  });

  it("serializes manual save after an already running draft and clears the draft only after database success", async () => {
    const draft = deferred<void>();
    runtime.saveDraft.mockReturnValueOnce(draft.promise);
    render(); await flush();
    nameInput().props.onChange?.({ target: { value: "Сохранить точно это" } }); await flush();
    await vi.advanceTimersByTimeAsync(450); await flush();
    const save = button("Сохранить в базу").props.onClick!;
    save(); save(); await flush();
    expect(sessionDisabled()).toBe(true);
    expect(runtime.store.save).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
    draft.resolve(); await flush();
    expect(runtime.store.save).toHaveBeenCalledTimes(1);
    expect(runtime.store.save).toHaveBeenCalledWith("Сохранить точно это", expect.objectContaining({ name: "Сохранить точно это" }), undefined);
    expect(runtime.clearDraft).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Совпадает с сохранённой записью");
    expect(sessionDisabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000); await flush();
    expect(runtime.saveDraft).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Все изменения сохранены в общей базе");
  });

  it("leaves entered data and its draft intact after a failed database write and allows retry", async () => {
    runtime.store.save.mockRejectedValueOnce(new Error("Отказ записи в общую папку")).mockImplementationOnce(async (title: string, data: CalculatorData) => ({ ...record("created", title), payload: data }));
    render(); await flush();
    nameInput().props.onChange?.({ target: { value: "Важные данные" } }); await flush();
    button("Сохранить в базу").props.onClick?.(); await flush();
    expect(text()).toContain("Отказ записи в общую папку");
    expect(nameInput().props.value).toBe("Важные данные");
    expect(runtime.clearDraft).not.toHaveBeenCalled();
    expect(sessionDisabled()).toBe(false);
    button("Сохранить в базу").props.onClick?.(); await flush();
    expect(runtime.store.save).toHaveBeenCalledTimes(2);
    expect(runtime.clearDraft).toHaveBeenCalledOnce();
  });

  it("preserves the previous named draft before loading another saved calculation", async () => {
    runtime.store.records = [record("first"), record("second")];
    render({ openRecordId: "first" }); await flush();
    render({}); await flush();
    nameInput().props.onChange?.({ target: { value: "Изменения первого" } }); await flush();
    const switcher = nodes().find((node) => node.type === "select" && node.props.value === "first");
    switcher?.props.onChange?.({ target: { value: "second" } }); await flush();
    expect(runtime.saveDraft).toHaveBeenCalledWith("calculator", expect.objectContaining({ name: "Изменения первого" }), "first");
    expect(nameInput().props.value).toBe("second");
    expect(runtime.readDraft).toHaveBeenLastCalledWith("calculator", "second");
    expect(runtime.store.save).not.toHaveBeenCalled();
  });

  it("cancels a record switch if preserving the previous edited draft fails", async () => {
    runtime.store.records = [record("first"), record("second")];
    render({ openRecordId: "first" }); await flush();
    render({}); await flush();
    nameInput().props.onChange?.({ target: { value: "Несохранённая правка" } }); await flush();
    runtime.saveDraft.mockRejectedValueOnce(new Error("Черновик не записан"));
    const switcher = nodes().find((node) => node.type === "select" && node.props.value === "first");
    switcher?.props.onChange?.({ target: { value: "second" } }); await flush();
    expect(nameInput().props.value).toBe("Несохранённая правка");
    expect(text()).toContain("Черновик не записан");
    expect(runtime.readDraft).not.toHaveBeenCalledWith("calculator", "second");
    expect(sessionDisabled()).toBe(false);
  });

  it.each([true, false])("preserves the price through the guided steps, expert mode, JSON export and import for editor=%s", async editor => {
    runtime.editor = editor;
    runtime.readDraft.mockResolvedValue({ ...payload("Сверка"), cost: 800, targetValue: 20, expenses: [] });
    render(); await flush();
    for (const action of ["Далее", "Далее", "Далее", "Получить итог", "Экспортировать результат", "Экспертный режим", "Экспорт"]) {
      const current = button(action);
      expect(current.props.disabled).not.toBe(true);
      current.props.onClick?.(); await flush();
    }
    const [guided, expert] = runtime.exportText.mock.calls.map(args => args[3]);
    expect(JSON.parse(guided).result).toMatchObject({ priceGross: 1220, profit: 200, margin: 20 });
    expect(guided).toBe(expert);
    button("Новый").props.onClick?.(); await flush();
    const imported = JSON.parse(expert);
    imported.result.profit = 777;
    runtime.importText.mockResolvedValue({ content: JSON.stringify(imported) });
    button("Импорт").props.onClick?.(); await flush();
    button("Пошаговый расчёт").props.onClick?.(); await flush();
    button("Экспорт").props.onClick?.(); await flush();
    expect(JSON.parse(runtime.exportText.mock.calls[2][3]).result.profit).toBe(200);
    expect(button("Сохранить в базу").props.disabled).toBe(!editor);
    await vi.advanceTimersByTimeAsync(500); await flush();
    expect(runtime.saveDraft).toHaveBeenCalledTimes(editor ? 1 : 0);
    expect(runtime.store.save).not.toHaveBeenCalled();
  });

  it.each([{}, { cost: "ошибка", expenses: [] }, { cost: 1, expenses: [null] },
    { cost: 1, expenses: [], subcontractors: [{ amount: -10 }] }, { cost: 1, expenses: [], priceVatRate: 14 }])(
    "keeps the active draft intact on invalid import %j", async invalid => {
      runtime.readDraft.mockResolvedValue(payload("Мой черновик"));
      runtime.importText.mockResolvedValue({ content: JSON.stringify({ data: invalid }) });
      render(); await flush();
      button("Импорт").props.onClick?.(); await flush();
      await vi.advanceTimersByTimeAsync(1_000); await flush();
      expect(nameInput().props.value).toBe("Мой черновик");
      expect(text()).toContain("Введённые данные остаются в форме.");
      expect(runtime.confirm).not.toHaveBeenCalled();
      expect(runtime.saveDraft).not.toHaveBeenCalled();
      expect(runtime.clearDraft).not.toHaveBeenCalled();
    });

  it("keeps local viewer parameters and export available without any database or draft write", async () => {
    runtime.editor = false;
    runtime.exportText.mockResolvedValue(undefined);
    render(); await flush();
    nameInput().props.onChange?.({ target: { value: "Только локально" } }); await flush();
    render({ active: false }); await flush();
    await vi.advanceTimersByTimeAsync(1_000); await flush();
    expect(nameInput().props.value).toBe("Только локально");
    expect(button("Сохранить в базу").props.disabled).toBe(true);
    expect(button("Экспорт").props.disabled).toBe(false);
    button("Экспорт").props.onClick?.(); await flush();
    expect(runtime.exportText).toHaveBeenCalledOnce();
    expect(runtime.saveDraft).not.toHaveBeenCalled();
    expect(runtime.store.save).not.toHaveBeenCalled();
    expect(runtime.clearDraft).not.toHaveBeenCalled();
  });
});

describe("isolated calculator storage", () => {
  async function connect() {
    // Exercise storage.ts (including optimistic concurrency) with a fresh
    // preview store per case. No Tauri session or global user data.
    const storage = await vi.importActual<typeof import("../../lib/storage")>("../../lib/storage");
    const rows = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => rows.get(key) ?? null,
      setItem: (key: string, value: string) => rows.set(key, value),
      removeItem: (key: string) => rows.delete(key),
    });
    runtime.readDraft.mockImplementation(storage.readDraft);
    runtime.saveDraft.mockImplementation(storage.saveDraft);
    runtime.clearDraft.mockImplementation(storage.clearDraft);
    runtime.store.save.mockImplementation((title, data, id, revision) => storage.saveRecord("calculator", title, data, id, revision));
    runtime.store.archive.mockImplementation(id => storage.archiveRecord("calculator", id, true));
    return storage;
  }

  async function reopen(id: string, onCreateProposal?: NonNullable<Props>["onCreateProposal"]) {
    for (const slot of runtime.slots) slot.cleanup?.();
    runtime.slots = [];
    const storage = await vi.importActual<typeof import("../../lib/storage")>("../../lib/storage");
    runtime.store.records = await storage.listRecords<CalculatorData>("calculator");
    render({ openRecordId: id, onCreateProposal }); await flush();
    expect(sessionDisabled()).toBe(false);
  }

  it.each(["changed", "archived"])("protects the newer record when another action has %s it", async action => {
    const storage = await connect();
    const first = await storage.saveRecord("calculator", "Исходная", payload("Исходная"));
    await reopen(first.id);
    nameInput().props.onChange?.({ target: { value: "Локальная версия" } }); await flush();
    await vi.advanceTimersByTimeAsync(500); await flush();
    if (action === "archived") await storage.archiveRecord("calculator", first.id);
    else await storage.saveRecord("calculator", "Последняя версия", payload("Последняя версия"), first.id);
    runtime.store.records = await storage.listRecords<CalculatorData>("calculator");
    render(); await flush();
    button("Сохранить в базу").props.onClick?.(); await flush();
    const records = await storage.listRecords<CalculatorData>("calculator", true);
    expect(records).toHaveLength(1);
    expect(records[0].archived).toBe(action === "archived");
    expect(records[0].title).toBe(action === "archived" ? "Исходная" : "Последняя версия");
    expect(nameInput().props.value).toBe("Локальная версия");
    expect(text()).toContain("изменилась");
    expect(runtime.clearDraft).not.toHaveBeenCalled();
    button("Сохранить как копию").props.onClick?.(); await flush();
    const all = await storage.listRecords<CalculatorData>("calculator", true);
    expect(all).toHaveLength(2);
    expect(all.find(item => item.id !== first.id)?.payload.name).toBe("Локальная версия");
    if (action === "changed") {
      await reopen(first.id);
      expect(text()).toContain("Устаревший черновик");
      expect(nameInput().props.value).toBe("Локальная версия");
      button("Открыть из базы").props.onClick?.(); await flush();
      expect(nameInput().props.value).toBe("Последняя версия");
    }
  });

  it("does not revive a discarded intermediate draft on reopening", async () => {
    const storage = await connect();
    const first = await storage.saveRecord("calculator", "Исходная", payload("Исходная"));
    await reopen(first.id);
    for (const name of ["Промежуточная", "Исходная"]) {
      nameInput().props.onChange?.({ target: { value: name } }); await flush();
      await vi.advanceTimersByTimeAsync(500); await flush();
    }
    await reopen(first.id);
    expect(nameInput().props.value).toBe("Исходная");
    expect(button("Сохранить в базу").props.disabled).toBe(true);
    expect(runtime.store.save).not.toHaveBeenCalled();
  });

  it("carries the exact price from both calculator modes to КП after saving and reopening", async () => {
    const storage = await connect();
    const create = vi.fn();
    const original = { ...payload("Первый расчёт"), cost: 800, targetValue: 20, expenses: [] };
    await storage.saveDraft("calculator", original, "new");
    render({ onCreateProposal: create }); await flush();
    button("Сохранить в базу").props.onClick?.(); await flush();
    const [saved] = await storage.listRecords<CalculatorData>("calculator");
    expect(await storage.readDraft("calculator", "new")).toBeNull();
    const longName = "Расчёт «А & Б» № 1 • " + "Объект / ".repeat(35);
    await reopen(saved.id, create);
    for (const name of [longName, "Исправлено"]) {
      await vi.advanceTimersByTimeAsync(1);
      nameInput().props.onChange?.({ target: { value: name } }); await flush();
      button("Сохранить в базу").props.onClick?.(); await flush();
      expect((await storage.listRecords<CalculatorData>("calculator"))[0].title).toBe(name.trim());
    }
    await reopen(saved.id, create);
    expect(nameInput().props.value).toBe("Исправлено");
    button("Создать КП").props.onClick?.(); await flush();
    button("Экспертный режим").props.onClick?.(); await flush();
    const expert = nodes().filter(node => node.type === "button" && text(node.props.children) === "Создать КП");
    expect(expert).toHaveLength(1);
    expert[0].props.onClick?.(); await flush();
    expect(create).toHaveBeenCalledTimes(2);
    for (const [proposal] of create.mock.calls) {
      expect(proposal.lines[0].unitPrice).toBe("1220.00");
      expect(proposal.source.wasUnsaved).toBe(false);
      expect(proposal).not.toHaveProperty("cost");
    }
    expect(await storage.listRecords("calculator")).toHaveLength(1);
  });
});
