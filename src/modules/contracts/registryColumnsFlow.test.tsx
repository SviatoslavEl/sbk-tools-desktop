import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ContractEditor, ContractsRegistry } from "./Contracts";
import { contractUpdateLookup } from "./importUpdates";
import { ContractReadCard } from "./RegistryReadCard";
import { ExperienceFilters, initialFilters } from "./ExperienceControls";
import { RegistryExportMenu } from "./RegistryExportMenu";
import { ConfirmDialog } from "../../components/Dialog";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { VersionHistory } from "../../components/VersionHistory";
import { ProcurementRegistry, ProcurementEditor } from "../procurement/Procurement";
import { emptyProcurement } from "../procurement/types";
import { StaffRegistry } from "../staff/Staff";
import { RegistryTableView } from "./RegistryTableView";
import { SortableHeader } from "../../components/SortableHeader";
import { emptyContract } from "./types";
import { emptyStaff } from "../staff/types";

const state = vi.hoisted(() => ({ cursor: 0, editor: true, archive: vi.fn(), slots: [] as unknown[], storage: new Map<string, string>(), filters:new Map<string,unknown>(), records: {} as Record<string, unknown[]> }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => { const i = state.cursor++; if (!(i in state.slots)) state.slots[i] = typeof initial === "function" ? initial() : initial; return [state.slots[i], (value: unknown) => { state.slots[i] = typeof value === "function" ? value(state.slots[i]) : value; }]; },
  useRef: (initial: unknown) => { const i = state.cursor++; if (!(i in state.slots)) state.slots[i] = { current: initial }; return state.slots[i]; },
  useMemo: (factory: () => unknown) => factory(), useEffect: () => undefined,
}));
vi.mock("../../hooks/useRecords", () => ({ useRecords: (module: string) => ({ records: state.records[module] || [], archive: state.archive, loading: false, error: null, reload: vi.fn() }) }));
vi.mock("../../hooks/useViewState", () => ({ useViewState: (key: string, initial: unknown) => [state.filters.get(key)??initial, (value:unknown)=>state.filters.set(key,typeof value === "function" ? value(state.filters.get(key) ?? initial) : value)] }));
vi.mock("../../hooks/useUnsavedChanges", () => ({ useUnsavedChanges: () => ({ requestClose: vi.fn(), confirmation: null }) }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: state.editor, message: "QA" }) }));
const csv = vi.hoisted(() => ({ text: "", save: vi.fn(), add: vi.fn() }));
vi.mock("../../lib/files", async (original) => ({ ...await original<typeof import("../../lib/files")>(), chooseOpenPath: async () => "sample.csv" }));
vi.mock("../../lib/storage", async (original) => ({ ...await original<typeof import("../../lib/storage")>(), readTextFile: async () => csv.text }));
vi.mock("./CompanyDirectory", async (original) => ({ ...await original<typeof import("./CompanyDirectory")>(), useCompanyDirectory: () => ({
  companies: [], editor: state.editor, loading: false, accessMessage: "QA",
  persistContractUpdatesThenDirectory: csv.save, persistContractsThenDirectory: csv.add,
}) }));

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
let tree: ReactNode;
function nodes(value: ReactNode = tree): Node[] { if (Array.isArray(value)) return value.flatMap((entry) => nodes(entry ?? null)); if (!isValidElement<Record<string, unknown> & { children?: ReactNode }>(value)) return []; if (value.type === RegistryTableView) return nodes(RegistryTableView(value.props as Parameters<typeof RegistryTableView>[0])); return [value, ...nodes(value.props.children ?? null)]; }
function text(value: ReactNode): string { if (Array.isArray(value)) return value.map((entry) => text(entry ?? null)).join(""); if (isValidElement<{ children?: ReactNode }>(value)) return text(value.props.children ?? null); return typeof value === "string" || typeof value === "number" ? String(value) : ""; }
function render(component: typeof ContractsRegistry | typeof StaffRegistry | typeof ProcurementRegistry) { state.cursor = 0; tree = component({}); }
const table = () => nodes().find((entry) => entry.type === "table" && String(entry.props.className).includes("registry-overview-table"))!;
const headings = () => nodes(table()).filter((entry) => entry.type === SortableHeader).map((entry) => entry.props.label);
const press = (label: string) => { const node = nodes().find((entry) => entry.type === "button" && text(entry) === label)!; (node.props.onClick as () => void)(); };
const fixture = <T,>(payload: T) => ({ id: "qa-record", title: "QA", payload, archived: false, createdAt: "2026-10-16", updatedAt: "2026-10-16" });
beforeEach(() => { state.editor = true; state.archive.mockReset(); state.cursor = 0; state.slots = []; state.storage.clear(); state.filters.clear(); state.records = {}; vi.stubGlobal("localStorage", { getItem: (key: string) => state.storage.get(key) ?? null, setItem: (key: string, value: string) => state.storage.set(key, value) }); });

describe("registry column choices render actual cells without inline style injection", () => {
  it("contracts: compact → detailed → custom checkbox → remount keeps headers/cells/count in sync", () => {
    state.records["contract-experience"] = [fixture({ ...emptyContract(), number: "QA-COLUMN", performingLegalEntity: "QA performer" })];
    state.storage.set("sbk-registry-columns-contracts-v1", JSON.stringify(["number", "performer", "customer", "subject", "period", "payment"]));
    render(ContractsRegistry); expect(headings()).toHaveLength(6);
    press("Кратко"); render(ContractsRegistry);
    expect(headings()).toEqual(["Номер и дата", "Заказчик", "Сумма", "Стадия"]);
    expect(nodes(table()).filter((entry) => entry.type === "td")).toHaveLength(6);
    expect(nodes().some((entry) => entry.type === "style")).toBe(false);
    expect(nodes(table()).find((entry) => entry.type === "input" && entry.props["aria-label"] === "Выбрать договор QA-COLUMN")).toBeDefined();
    expect(nodes(table()).find((entry) => entry.type === "button" && entry.props["aria-label"] === "Архивировать QA-COLUMN")).toBeDefined();
    press("Подробно"); render(ContractsRegistry); expect(headings()).toHaveLength(11);
    const label = nodes().find((entry) => entry.type === "label" && text(entry) === "Оплата")!;
    const checkbox = nodes(label).find((entry) => entry.type === "input")!;
    (checkbox.props.onChange as (event: unknown) => void)({ target: { checked: false } }); render(ContractsRegistry);
    expect(headings()).not.toContain("Оплата"); expect(headings()).toHaveLength(10);
    state.slots = []; render(ContractsRegistry); expect(headings()).not.toContain("Оплата"); expect(headings()).toHaveLength(10);
    const number = nodes().find((entry) => entry.type === "label" && text(entry) === "Номер и дата")!;
    expect(nodes(number).find((entry) => entry.type === "input")?.props.disabled).toBe(true);
  });

  it("staff: four columns really hide optional cells, but retain grouping, selection and actions", () => {
    state.records.staff = [fixture({ ...emptyStaff(), fullName: "QA сотрудник" })];
    render(StaffRegistry);
    expect(headings()).toEqual(["ФИО", "Должность / роль", "Основание", "Полнота карточки"]);
    expect(nodes(table()).filter((entry) => entry.type === "td" && !entry.props.colSpan)).toHaveLength(6);
    expect(nodes(table()).find((entry) => entry.type === "td" && entry.props.colSpan)?.props.colSpan).toBe(6);
    expect(nodes(table()).some((entry) => entry.type === "input" && entry.props["aria-label"] === "Выбрать сотрудника QA сотрудник")).toBe(true);
    press("Подробно"); render(StaffRegistry); expect(headings()).toHaveLength(9);
    expect(nodes(table()).find((entry) => entry.type === "td" && entry.props.colSpan)?.props.colSpan).toBe(11);
    press("Кратко"); render(StaffRegistry); expect(headings()).toHaveLength(4);
    expect(nodes().some((entry) => entry.type === "style")).toBe(false);
  });
});

describe("Проверка обновления из CSV", () => {
  const contract = { ...emptyContract(), number: "Д-1", performingLegalEntity: "СБК", customer: "Клиент", subject: "Исходный предмет" };
  const submit = () => nodes().find(entry => entry.type === "button" && text(entry).startsWith("Импортировать "))!;
  const success = async (result: string) => {
    await vi.waitFor(() => {
      render(ContractsRegistry);
      expect(submit()).toBeUndefined();
      expect(nodes().filter(entry => entry.props.role === "status" && text(entry).includes(result))).toHaveLength(1);
      expect(text(tree)).not.toContain("Не удалось завершить импорт");
    });
  };
  async function preview(content: string, records = [fixture(contract)], mode = "Обновить из файла") {
    csv.save.mockReset();
    csv.add.mockReset();
    csv.text = content;
    state.records["contract-experience"] = records;
    render(ContractsRegistry);
    press(mode);
    await vi.waitFor(() => {
      render(ContractsRegistry);
      expect(submit()).toBeDefined();
    });
  }
  it("предупреждает о неизвестном номере до записи и применяет исправление к найденной карточке", async () => {
    await preview("Номер;Ответственный\nД-404;Группа 2");
    expect(text(submit())).toBe("Импортировать (1)");
    expect(text(tree)).toContain("Договор не найден.");
    expect(submit().props.disabled).toBe(true);
    press("Импортировать (1)");
    expect(csv.save).not.toHaveBeenCalled();
    const number = nodes().find(entry => entry.type === "input" && entry.props.value === "Д-404")!;
    (number.props.onChange as (e: unknown) => void)({ target: { value: "Д-1" } });
    render(ContractsRegistry);
    expect(text(tree)).not.toContain("Договор не найден.");
    press("Сохранить и перейти дальше");
    render(ContractsRegistry);
    expect(submit().props.disabled).toBe(false);
    press("Импортировать (1)");
    expect(csv.save).toHaveBeenCalledOnce();
    expect(csv.save.mock.calls[0][0]).toMatchObject([{ id: "qa-record", payload: { number: "Д-1", subject: "Исходный предмет", responsible: "Группа 2" } }]);
    await success("Обновлено договоров: 1");
  });
  it("не выбирает первый договор при совпадении номеров", async () => {
    await preview("Номер;Сумма\nд-1;150", [fixture(contract), { ...fixture({ ...contract, customer: "Второй" }), id: "other" }]);
    expect(text(tree)).toContain("Найдено несколько договоров.");
    expect(submit().props.disabled).toBe(true);
    expect(csv.save).not.toHaveBeenCalled();
  });
  it("блокирует весь пакет при повторном обновлении той же записи", async () => {
    await preview("Номер;Предмет\nД-1;Первый\nд-1;Второй");
    expect(text(submit())).toBe("Импортировать (2)");
    expect(text(tree)).toContain("Договор повторяется");
    expect(submit().props.disabled).toBe(true);
    expect(csv.save).not.toHaveBeenCalled();
  });
  it("при добавлении не требует совпадения с реестром", async () => {
    await preview("Номер;Юрлицо;Заказчик;Предмет\nД-2;СБК;Клиент;Проект", [], "Добавить из файла");
    expect(submit().props.disabled).toBe(false);
    expect(text(tree)).toContain("Все строки готовы к импорту.");
    csv.add.mockRejectedValueOnce(new Error("Отказ записи"));
    press("Импортировать (1)");
    await vi.waitFor(() => {
      render(ContractsRegistry);
      expect(text(tree)).toContain("Отказ записи");
      expect(text(tree)).not.toContain("Пакет принят полностью");
    });
    press("Импортировать (1)");
    await success("Пакет принят полностью. Добавлено договоров: 1");
    const hide = nodes().find(n => n.props["aria-label"] === "Скрыть результат импорта")!;
    (hide.props.onClick as () => void)();
    render(ContractsRegistry);
    expect(text(tree)).not.toContain("Пакет принят полностью");
  });
  it("при одинаковых номерах выбирает договор по дате, введённой в форме", async () => {
    await preview("Номер;Сумма\nД-1;150", [
      fixture({ ...contract, date: "2026-02-01" }),
      { ...fixture({ ...contract, date: "2026-02-03" }), id: "other" },
    ]);
    expect(submit().props.disabled).toBe(true);
    const field = nodes().find(n => n.type === "input" && n.props.type === "date")!;
    (field.props.onChange as (e: unknown) => void)({ target: { value: "2026-02-03" } });
    render(ContractsRegistry);
    expect(submit().props.disabled).toBe(false);
    press("Импортировать (1)");
    expect(csv.save.mock.calls[0][0]).toMatchObject([{ id: "other", payload: { amount: 150, date: "2026-02-03" } }]);
    await success("Обновлено договоров: 1");
  });
  it.each([true, false])("пустой заказчик сохраняет прежнюю карточку, первая строка %s", async first => {
    const records = [
      { ...fixture({ ...contract, number: "24-П", customer: "Второй заказчик", customerCompanyId: "d" }), id: "24" },
      { ...fixture({ ...contract, number: "23-П", customer: "Первый заказчик", customerCompanyId: "b" }), id: "23" },
    ];
    await preview("Номер;Заказчик;Ответственный\n" + (first ? "24-П;;А" : "24-П;Второй заказчик;А\n23-П;;Б"), records);
    expect(submit().props.disabled).toBe(false);
    const count = first ? 1 : 2;
    press("Импортировать (" + count + ")");
    expect(csv.save.mock.calls[0][0]).toMatchObject([
      { id: "24", payload: { customer: "Второй заказчик", customerCompanyId: "d", responsible: "А" } },
      { id: "23", payload: { customer: "Первый заказчик", customerCompanyId: "b", responsible: "Б" } },
    ].slice(0, count));
    await success("Обновлено договоров: " + count);
  });
  it.each(["customerCompanyId", "performingLegalEntityId"] as const)("выбор филиала по %s разрешает совпадение названий, номеров и дат", field => {
    const original = { ...contract, date: "2026-02-01" };
    const first = fixture({ ...original, [field]: "branch-b" });
    const second = { ...fixture({ ...original, [field]: "branch-c" }), id: "second" };
    const lookup = contractUpdateLookup([first, second]);
    expect(lookup(original)).toHaveProperty("issue");
    expect(lookup(second.payload)).toEqual({ record: second });
    expect(lookup({ ...original, [field]: "unknown" })).toHaveProperty("issue");
  });
  it("выявляет дубль при добавлении независимо от регистра", async () => {
    await preview("Номер;Юрлицо;Заказчик;Предмет;Дата\nд-1;СБК;КЛИЕНТ;исходный предмет;01.02.2026",
      [fixture({ ...contract, date: "2026-02-01" })], "Добавить из файла");
    expect(submit().props.disabled).toBe(true);
    expect(text(tree)).toContain("Такой договор уже есть в реестре");
    expect(csv.add).not.toHaveBeenCalled();
  });
  it("не отправляет пакет дважды при повторном нажатии до завершения записи", async () => {
    await preview("Номер;Юрлицо;Заказчик;Предмет\nД-2;СБК;Клиент;Проект", [], "Добавить из файла");
    let done!: () => void;
    csv.add.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
    const commit = submit().props.onClick as () => void;
    commit();
    commit();
    render(ContractsRegistry);
    expect(csv.add).toHaveBeenCalledOnce();
    expect(nodes().find(n => n.type === "button" && text(n) === "Импортируем…")?.props.disabled).toBe(true);
    done();
    await success("Пакет принят полностью. Добавлено договоров: 1");
  });
  const choose = (label: string, value: string) => {
    const field = nodes().reverse().find(n => n.type === "label" && text(n).startsWith(label)
      && nodes(n).some(child => child.type === "select"))!;
    const select = nodes(field).find(child => child.type === "select")!;
    (select.props.onChange as (event: unknown) => void)({ target: { value } });
  };
  function editImport() {
    press("Исправить в карточке");
    render(ContractsRegistry);
    const props = nodes().find(n => n.type === ContractEditor)!.props as Parameters<typeof ContractEditor>[0];
    expect(props.importMode).toBe(true);
    // Keep parent and child hooks in separate slots while dispatching both callbacks.
    const start = state.cursor;
    state.slots.length = start;
    const refresh = () => { state.cursor = start; tree = ContractEditor(props); };
    refresh();
    return {
      initial: props.initialValue!,
      price(value: string) {
        refresh();
        const price = nodes().find(n => n.type === GroupedNumberInput)!;
        (price.props.onValueChange as (value: string) => void)(value);
        refresh();
      },
      date(value: string) {
        const field = nodes().find(n => n.type === "input" && n.props.type === "date")!;
        (field.props.onChange as (event: unknown) => void)({ target: { value } });
        refresh();
      },
      select(label: string, value: string) { choose(label, value); refresh(); },
      save() { press("Сохранить договор"); render(ContractsRegistry); },
    };
  }
  it("подставляет найденный договор в карточку, отличает очищенную цену от явного нуля", async () => {
    await preview("Номер;Сумма;Дата\n24-П;ошибка;31.02.2025", [fixture({
      ...contract, number: "24-П", amount: 200000, currency: "RUB", customerCompanyId: "d", stage: "Исполняется",
    })]);
    const edit = editImport();
    expect(edit.initial).toMatchObject({ customer: "Клиент", customerCompanyId: "d", performingLegalEntity: "СБК", subject: contract.subject });
    expect(edit.initial.amount).toBeNaN();
    edit.date("2025-02-28");
    edit.price("226000");
    edit.price("");
    edit.save();
    expect(nodes().some(n => n.type === ContractEditor)).toBe(true);
    expect(csv.save).not.toHaveBeenCalled();
    edit.price("0.00");
    edit.save();
    expect(submit().props.disabled).toBe(false);
    press("Импортировать (1)");
    expect(csv.save.mock.calls[0][0]).toMatchObject([{ payload: {
      amount: 0, date: "2025-02-28", stage: "Исполняется", customerCompanyId: "d", subject: contract.subject,
    } }]);
    await success("Обновлено договоров: 1");
  });
  it.each([
    ["Стадия", "Стадия", "stage", "Выполнен", "Неизвестная стадия"],
    ["Оплата", "Статус оплаты", "paymentStatus", "Не указано", "Неизвестный статус оплаты"],
    ["Акты", "Статус актов", "actsStatus", "Не указано", "Неизвестный статус актов"],
  ] as const)("перепроверяет поле %s после исправления суммы и переназначения колонки", async (label, editorLabel, key, valid, issue) => {
    await preview("Номер;Сумма;" + label + ";Ещё один статус\nД-1;абв;Ошибка;Несуществующий", [
      fixture({ ...contract, stage: "Исполняется", paymentStatus: "Ожидается", actsStatus: "Подготовлены" }),
    ]);
    const edit = editImport();
    edit.price("222000.90");
    edit.save();
    expect(submit().props.disabled).toBe(true);
    expect(text(tree)).toContain(issue);
    const fix = editImport();
    fix.select(editorLabel, valid);
    fix.save();
    expect(submit().props.disabled).toBe(false);
    choose(label, "3");
    render(ContractsRegistry);
    expect(submit().props.disabled).toBe(true);
    expect(text(tree)).toContain(issue + " «Несуществующий»");
    expect(csv.save).not.toHaveBeenCalled();
    const verify = editImport();
    verify.select(editorLabel, valid);
    verify.save();
    press("Импортировать (1)");
    expect(csv.save.mock.calls[0][0]).toMatchObject([{ payload: { amount: 222000.90, [key]: valid } }]);
    await success("Обновлено договоров: 1");
  });
  it("не принимает обновлённую в фоне версию за ту, которую проверил редактор", async () => {
    await preview("Номер;Ответственный\nД-1;Новый отдел");
    expect(submit().props.disabled).toBe(false);
    state.records["contract-experience"] = [{ ...fixture({ ...contract, subject: "Новый предмет" }), updatedAt: "2026-10-17" }];
    render(ContractsRegistry);
    expect(submit().props.disabled).toBe(true);
    expect(text(tree)).toContain("Договор изменился после проверки");
    press("Импортировать (1)");
    expect(csv.save).not.toHaveBeenCalled();
  });
  it("не объявляет пустой файл готовым", async () => {
    await preview("Номер;Сумма");
    expect(text(submit())).toBe("Импортировать (0)");
    expect(submit().props.disabled).toBe(true);
    expect(text(tree)).toContain("В файле нет данных.");
  });
});

describe("Procurement list interactions",()=>{
  const countCells=()=>nodes(table()).filter(node=>node.type==="td").length;
  const byLabel=(label:string)=>nodes().find(node=>node.props["aria-label"]===label)!;
  const clickLabel=(label:string)=>(byLabel(label).props.onClick as ()=>void)();
  const procurement={...emptyProcurement(),name:"Тест колонок",customer:"Тестовая компания",platform:"Стенд"};
  it("uses eight detailed or five compact fields plus actions, never a hidden row checkbox",()=>{
    state.records.procurement=[fixture(procurement)];
    render(ProcurementRegistry);
    expect(countCells()).toBe(6);
    press("Подробно");render(ProcurementRegistry);
    expect(countCells()).toBe(9);
    const label=nodes().find(node=>node.type==="label"&&text(node)==="Площадка")!;
    const checkbox=nodes(label).find(node=>node.type==="input")!;
    (checkbox.props.onChange as (event:unknown)=>void)({target:{checked:false}});
    state.slots=[];render(ProcurementRegistry);
    expect(countCells()).toBe(8);
    expect(nodes(table()).some(node=>node.type==="input")).toBe(false);
    expect(nodes(table()).some(node=>node.props.text==="Стенд")).toBe(false);
    press("Кратко");render(ProcurementRegistry);expect(countCells()).toBe(6);
    expect(nodes().some(node=>node.type===ProcurementEditor)).toBe(false);
    clickLabel("Открыть закупку Тест колонок");
    render(ProcurementRegistry);expect(nodes().some(node=>node.type===ProcurementEditor)).toBe(true);
  });
  it("uses the keyboard on a resizable heading and reverts to automatic width on Enter",()=>{
    state.records.procurement=[fixture(procurement)];
    const resize=(key:string)=>{
      render(ProcurementRegistry);
      const grip=nodes(table()).find(node=>node.props.label==="Закупка"&&typeof node.props.width==="number")!;
      const gripNode=(grip.type as unknown as (p:unknown)=>Node)(grip.props);
      const stop=vi.fn();
      (gripNode.props.onKeyDown as (event:unknown)=>void)({key,preventDefault:vi.fn(),stopPropagation:stop});
      expect(stop).toHaveBeenCalledOnce();
      return JSON.parse(state.storage.get("sbk-registry-widths-procurement-v1")||"{}");
    };
    // The compact procurement registry starts at 144 px. Arrow keys move by 8 px.
    expect(resize("ArrowRight")).toEqual({name:152});
    expect(resize("ArrowLeft")).toEqual({name:144});
    expect(resize("Enter")).toEqual({});
  });
  it("explains conflicting filters and lets the user clear one or both without opening a record",()=>{
    state.records.procurement=[fixture(procurement)];
    state.filters.set("procurement:search","стенд");
    state.filters.set("procurement:status","Победа");
    render(ProcurementRegistry);expect(text(tree)).toContain("у них другой статус");
    clickLabel("Снять ограничение по статусу");render(ProcurementRegistry);
    expect(countCells()).toBe(6);expect(state.filters.get("procurement:search")).toBe("стенд");
    press("Сбросить все");render(ProcurementRegistry);
    expect(state.filters.get("procurement:search")).toBe("");
    expect(nodes().some(node=>node.type===ProcurementEditor)).toBe(false);
  });
});

describe.each([false, true])("Договоры в реестре, редактор %s", (editor) => {
  const rows = [4, 2, 1, 7, 5, 6, 3].map(n => ({
    ...fixture({
      ...emptyContract(), number: "QA-" + n, customer: "Компания " + n,
      industry: n % 2 ? "Производство" : "Связь",
    }),
    id: "contract-" + n, title: "Тест " + n,
  }));
  const onPayments = vi.fn();
  const refresh = () => {
    state.cursor = 0;
    tree = ContractsRegistry({ onPayments });
  };
  const renderedRows = () => nodes(table()).filter(node => node.type === "tr" && node.props.onDoubleClick);
  const component = (type: unknown) => nodes().find(node => node.type === type);
  const selectRows = () => (component(RegistryExportMenu)!.props.records as typeof rows).map(r => r.id);
  const action = (node: Node, name = "onClick", ...args: unknown[]) =>
    (node.props[name] as (...args: unknown[]) => unknown)(...args);
  const card = editor ? ContractEditor : ContractReadCard;
  beforeEach(() => {
    state.records["contract-experience"] = rows;
    state.editor = editor;
    onPayments.mockReset();
  });

  it.each(["Сбросить все", "Сбросить фильтры"])("%s очищает все ограничения без сброса сортировки", label => {
    for (const key of ["search", "legalEntityFilter", "stageFilter", "paymentFilter"])
      state.filters.set("contracts." + key, "нет такого значения");
    state.filters.set("contracts.evidence", { ...initialFilters, industry: "Транспорт", review: "yes", min: "1000" });
    state.filters.set("contracts.sort", { key: "number", direction: "desc" });
    refresh();
    expect(renderedRows()).toHaveLength(0);
    if (label === "Сбросить все") {
      const filters = ExperienceFilters(component(ExperienceFilters)!.props as Parameters<typeof ExperienceFilters>[0]);
      action(nodes(filters).find(n => n.type === "button" && text(n) === label)!);
    } else press(label);
    refresh();
    expect(state.filters.get("contracts.evidence")).toEqual(initialFilters);
    expect(renderedRows().map(r => r.key)).toEqual([7, 6, 5, 4, 3, 2, 1].map(n => "contract-" + n));
  });

  it.each(["до отбора", "после отбора и сортировки"])("%s проверяет первую, среднюю и последнюю строки", async stage => {
    refresh();
    const filtered = stage !== "до отбора";
    if (filtered) {
      action(component(ExperienceFilters)!, "change", { ...initialFilters, industry: "Производство" });
      for (let i = 0; i < 2; i++) {
        refresh();
        const header = nodes(table()).find(n => n.type === SortableHeader && n.props.column === "number")!;
        action(header, "onSort", header.props.column);
      }
      refresh();
    }
    const order = filtered ? [7, 5, 3, 1] : [4, 2, 1, 7, 5, 6, 3];
    expect(renderedRows().map(r => r.key)).toEqual(order.map(n => "contract-" + n));
    for (const index of [0, Math.floor(order.length / 2), order.length - 1]) {
      const expected = rows.find(row => row.id === "contract-" + order[index])!;
      const number = expected.payload.number;
      const row = () => renderedRows()[index];
      const byName = (name: string) => nodes(row()).find(n => n.props["aria-label"] === name + number);
      const checkbox = () => byName("Выбрать договор ")!;
      action(checkbox(), "onChange", { target: { checked: true } });
      refresh();
      expect(selectRows()).toEqual([expected.id]);
      expect(checkbox().props.checked).toBe(true);
      const formats = nodes(component(RegistryExportMenu)).filter(n => n.type === "button");
      expect(formats).toHaveLength(3);
      expect(formats.every(n => n.props.disabled === !editor)).toBe(true);
      action(checkbox(), "onChange", { target: { checked: false } });
      refresh();
      expect(selectRows()).toEqual([]);
      expect(nodes(row()).find(n => n.type === VersionHistory)?.props).toMatchObject({
        id: expected.id, title: expected.title, payload: expected.payload,
      });
      action(byName("Этапы и оплаты по договору ")!);
      expect(onPayments).toHaveBeenLastCalledWith(expected.id);
      const open = byName("Открыть договор ")!;
      expect(text(open)).toBe("Открыть");
      for (const openCard of [
        () => action(open),
        () => action(nodes(row()).find(n => n.type === "button" && text(n).startsWith(number))!),
        () => action(row(), "onDoubleClick", { target: { closest: () => null } }),
      ]) {
        openCard();
        refresh();
        expect(component(card)?.props.record).toMatchObject({ id: expected.id });
        expect(component(editor ? ContractReadCard : ContractEditor)).toBeUndefined();
        action(component(card)!, "onClose");
        refresh();
        expect(component(card)).toBeUndefined();
        expect(row().key).toBe(expected.id);
      }
      const archive = byName("Архивировать ");
      if (!editor) expect(archive).toBeUndefined();
      else {
        action(archive!);
        refresh();
        expect(component(ConfirmDialog)?.props.message).toContain(number);
        action(component(ConfirmDialog)!, "onClose");
        refresh();
        expect(state.archive).not.toHaveBeenCalled();
        action(byName("Архивировать ")!);
        refresh();
        await action(component(ConfirmDialog)!, "onConfirm");
        expect(state.archive).toHaveBeenCalledExactlyOnceWith(expected.id);
        state.archive.mockClear();
        refresh();
        expect(component(ConfirmDialog)).toBeUndefined();
      }
    }
  });

  it("двойной щелчок по флажку или команде не открывает другую карточку", () => {
    refresh();
    for (const tag of ["button", "input", "summary"]) {
      action(renderedRows()[0], "onDoubleClick", { target: { closest: (selector:string) => selector.includes(tag) } });
      refresh();
      expect(component(card)).toBeUndefined();
    }
  });
});
