import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CounterpartiesRegistry } from "./Counterparties";
import { emptyCompany, type CompanyCard } from "./companies";
import { CompanyEditor } from "./CompanyDirectory";
import { setViewStateWorkspace } from "../../hooks/useViewState";
import { ConfirmDialog } from "../../components/Dialog";

const hooks = vi.hoisted(() => ({ editor: true, index: 0, values: [] as unknown[], companies: [] as CompanyCard[], archive: vi.fn(), loading: false, error: "" }));
const excel = vi.hoisted(() => ({ choose: vi.fn(), write: vi.fn(), reveal: vi.fn() }));
vi.mock("../../lib/files", () => ({ chooseSavePath: excel.choose }));
vi.mock("../../lib/storage", () => ({ getWorkspaceInfo: async () => ({ editor: hooks.editor }), writeXlsx: excel.write }));
vi.mock("../../lib/networkDiagnostics", async original => ({ ...await original<typeof import("../../lib/networkDiagnostics")>(), invoke: excel.reveal }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(), useEffect: vi.fn(), useMemo: (fn: () => unknown) => fn(),
  useRef: (initial: unknown) => { const index = hooks.index++; if (!(index in hooks.values)) hooks.values[index] = { current: initial }; return hooks.values[index]; },
  useState: (initial: unknown) => { const index = hooks.index++; if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? initial() : initial; return [hooks.values[index], (next: unknown) => { hooks.values[index] = typeof next === "function" ? next(hooks.values[index]) : next; }]; },
}));
vi.mock("../../hooks/useRecords", () => ({ useRecords: () => ({ records: [], loading: false, error: "", reload: vi.fn() }) }));
vi.mock("react-dom", () => ({ createPortal: (element: ReactNode) => element }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: hooks.editor }) }));
vi.mock("./CompanyDirectory", () => ({ CompanyEditor: () => null, useCompanyDirectory: () => ({ companies: hooks.companies, error: hooks.error, loading: hooks.loading, setCompaniesArchived: hooks.archive, reload: vi.fn() }) }));

type Props = { children?: ReactNode; company?: CompanyCard; disabled?: boolean; readOnly?: boolean; placeholder?: string; onClick?: () => void; onChange?: (event: { target: { checked: boolean; value: string } }) => void; "aria-label"?: string; message?: string; onConfirm?: () => Promise<void> };
function text(node: ReactNode): string { if (typeof node === "string" || typeof node === "number") return String(node); if (Array.isArray(node)) return node.map(text).join(""); return isValidElement<Props>(node) ? text(node.props.children) : ""; }
function find(node: ReactNode, predicate: (type: unknown, props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) { for (const child of node) { const result = find(child, predicate); if (result) return result; } }
  else if (isValidElement<Props>(node)) { if (predicate(node.type, node.props)) return node.props; return find(node.props.children, predicate); }
}
const render = () => { hooks.index = 0; return CounterpartiesRegistry(); };
describe("new counterparty uses the active directory section", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setViewStateWorkspace("");
  });
  it.each([["Внутренние", "internal"], ["Внешние", "external"], ["Все", "external"]])("opens a new card from %s", (section, expected) => {
    hooks.values = [];
    setViewStateWorkspace("new-counterparty");
    vi.stubGlobal("document", { body: {} });
    const click = (name: string) => find(render(), (type, props) => type === "button" && text(props.children) === name)!.onClick!();
    click(section);
    click("Добавить компанию");
    expect(find(render(), (type) => type === CompanyEditor)?.company).toMatchObject({ scope: expected, name: "" });
  });
});
describe("counterparty batch actions use only explicit checkboxes", () => {
  beforeEach(() => { hooks.values = []; hooks.archive.mockReset(); hooks.loading = false; hooks.error = ""; hooks.companies = ["Первая", "Вторая"].map((name, index) => ({ ...emptyCompany("2026-09-17", String(index)), name })); });
  it("does not offer bulk actions before selecting, then confirms the exact company names", async () => {
    expect(text(render())).not.toContain("В архив выбранные");
    find(render(), (_type, props) => props["aria-label"] === "Выбрать контрагента Вторая")!.onChange!({ target: { checked: true, value: "" } });
    find(render(), (type, props) => type === "button" && text(props.children).startsWith("В архив выбранные"))!.onClick!();
    const confirmation = find(render(), (type) => type === ConfirmDialog)!;
    expect(confirmation.message).toContain("Выбрано: 1. Вторая.");
    expect(confirmation.message).not.toContain("Первая");
    await confirmation.onConfirm!();
    expect(hooks.archive).toHaveBeenCalledExactlyOnceWith(["1"], true);
    expect(find(render(), (type) => type === ConfirmDialog)).toBeUndefined();
  });
  it("retains failed confirmations and does not announce success", async () => {
    hooks.archive.mockRejectedValue(new Error("Папка недоступна"));
    find(render(), (_type, props) => props["aria-label"] === "Выбрать контрагента Первая")!.onChange!({ target: { checked: true, value: "" } });
    find(render(), (type, props) => type === "button" && text(props.children).startsWith("В архив выбранные"))!.onClick!();
    await expect(find(render(), (type) => type === ConfirmDialog)!.onConfirm!()).rejects.toThrow("Папка недоступна");
    expect(find(render(), (type) => type === ConfirmDialog)).toBeDefined();
    expect(text(render())).not.toContain("Карточки перенесены в архив");
  });
  it("does not confuse a read failure with an empty directory", () => {
    hooks.companies = []; hooks.error = "Папка недоступна";
    expect(text(render())).toContain("Не удалось прочитать справочник");
    expect(text(render())).not.toContain("Справочник пока пуст");
    expect(text(render())).not.toContain("Нет совпадений");
  });
});

import { CompanyExcelDialog } from "./CompanyExcelDialog";
import { SortableHeader } from "../../components/SortableHeader";
import { VersionHistory } from "../../components/VersionHistory";
import { companyColumnLabels, companyExportSets, defaultCompanyColumns, exportCompanyFile, personalColumns, type CompanyColumn } from "./companyExport";
describe("Кнопки выбора страниц и выгрузки XLSX",()=>{
  afterEach(()=>{hooks.editor = true; setViewStateWorkspace("");vi.unstubAllGlobals()});
  it("исключает из отмеченных карточку, которая после обновления больше не попадает в выборку", () => {
    hooks.values = []; hooks.loading = false; hooks.error = "";
    setViewStateWorkspace("companies-refresh");
    hooks.companies = ["Клиент", "Вторая"].map(name => ({ ...emptyCompany(), name }));
    find(render(), (_, props) => props["aria-label"] === "Выбрать контрагента Клиент")!.onChange!({ target: { checked: true, value: "" } });
    hooks.companies = [{ ...hooks.companies[0], scope: "internal" }, hooks.companies[1]];
    expect(text(render())).toContain("выбрано: 0");
    find(render(), (kind, props) => kind === "button" && text(props.children) === "Выгрузить в Excel")!.onClick!();
    const dialog = find(render(), kind => kind === CompanyExcelDialog) as unknown as Parameters<typeof CompanyExcelDialog>[0];
    expect(dialog.sets.selected).toEqual([]);
    expect(dialog.sets.filtered.map(company => company.name)).toEqual(["Вторая"]);
  });
  it.each([true, false])("проверяет первую, среднюю и последнюю строки после отбора и сортировки (редактор %s)", async editor => {
    hooks.values = []; hooks.loading = false; hooks.error = ""; hooks.editor = editor;
    setViewStateWorkspace("companies-positions-" + editor);
    vi.stubGlobal("document", { body: {} });
    hooks.companies = [4, 1, 6, 3, 5, 2, 7].map(n => ({
      ...emptyCompany("2028-02-29", "id-" + n), name: "Тест " + n, inn: String(n).padStart(10, "0"),
      notes: n === 2 || n === 6 ? "" : "Метка",
    }));
    const button = (label: string) => find(render(), (kind, props) => kind === "button" && text(props.children) === label)!;
    const sort = () => {
      const props = find(render(), kind => kind === SortableHeader) as unknown as Parameters<typeof SortableHeader>[0];
      find(SortableHeader(props), kind => kind === "button")!.onClick!();
    };
    const rows = () => (find(render(), kind => kind === "tbody")!.children as ReactNode[]);
    for (const [mode, ordered] of [["initial", [1, 2, 3, 4, 5, 6, 7]], ["filtered", [7, 5, 4, 3, 1]]] as const) {
      if (mode === "filtered") {
        find(render(), (kind, props) => kind === "input" && !!props.placeholder?.startsWith("Компания"))!.onChange!({ target: { value: "Метка", checked: false } });
        sort();
      }
      expect(rows()).toHaveLength(ordered.length);
      for (const i of [0, Math.floor(ordered.length / 2), ordered.length - 1]) {
        const row = rows()[i];
        const id = "id-" + ordered[i];
        const history = find(row, kind => kind === VersionHistory) as unknown as Parameters<typeof VersionHistory>[0];
        expect(history.id).toBe("company:" + id);
        for (const label of ["Тест " + ordered[i], "Открыть"]) {
          find(row, (kind, props) => kind === "button" && text(props.children) === label)!.onClick!();
          const form = find(render(), kind => kind === CompanyEditor) as unknown as Parameters<typeof CompanyEditor>[0];
          expect(form.company.id).toBe(id);
          expect(form.readOnly).toBe(!editor);
          form.onClose();
        }
        find(row, kind => kind === "input")!.onChange!({ target: { checked: true, value: "" } });
      }
      expect(text(render())).toContain("выбрано: 3");
      button("Выгрузить в Excel").onClick!();
      const dialog = find(render(), kind => kind === CompanyExcelDialog) as unknown as Parameters<typeof CompanyExcelDialog>[0];
      const write = vi.fn();
      const selected = dialog.sets.selected;
      const result = await exportCompanyFile({ selected, directory: hooks.companies, columns: ["id", "inn", "createdAt"], editor,
        choose: async () => "Тестовый справочник.xlsx", fresh: async () => ({ companies: hooks.companies, editor }), write });
      expect(result?.count).toBe(3);
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0][1].rows.slice(1)).toEqual((mode === "initial" ? [1, 4, 7] : [7, 4, 1]).map(n => ["id-" + n, String(n).padStart(10, "0"), "2028-02-29"]));
      dialog.onClose();
      button("Снять выбор").onClick!();
      expect(text(render())).toContain("выбрано: 0");
    }
  });
  it.each([true, false])("проверяет 75 внешних и 4 внутренних, поиск и открытие в нужном режиме (редактор %s)", editor => {
    hooks.values = []; hooks.loading = false; hooks.error = ""; hooks.editor = editor;
    setViewStateWorkspace("companies-79-" + editor);
    vi.stubGlobal("document", { body: {} });
    hooks.companies = Array.from({ length: 79 }, (_, i) => ({
      ...emptyCompany("2026", "id-" + i), name: "Тест " + i, inn: String(i).padStart(10, "0"),
      scope: i < 75 ? "external" : "internal",
    }));
    const button = (label: string) => find(render(), (kind, props) => kind === "button" && text(props.children) === label)!;
    expect(text(render())).toContain("Найдено: 75");
    expect(button("Добавить компанию").disabled).toBe(!editor);
    button("Внутренние").onClick!();
    expect(text(render())).toContain("Найдено: 4");
    button("Все").onClick!();
    expect(text(render())).toContain("Найдено: 79");
    const search = (value: string) => find(render(), (kind, props) => kind === "input" && !!props.placeholder?.startsWith("Компания"))!.onChange!({ target: { checked: false, value } });
    search("Не найдено");
    expect(text(render())).toContain("Нет совпадений");
    search("0000000078");
    expect(text(render())).toContain("Найдено: 1");
    find(render(), (_, props) => props["aria-label"] === "Выбрать контрагента Тест 78")!.onChange!({ target: { checked: true, value: "" } });
    expect(button("В архив выбранные (1)").disabled).toBe(!editor);
    expect(button("Выгрузить в Excel").disabled).toBe(false);
    button("Открыть").onClick!();
    expect(find(render(), kind => kind === CompanyEditor)).toMatchObject({ readOnly: !editor, company: { id: "id-78" } });
  });
  it("12. Помнит первую и третью компании при перелистывании и передаёт 5, 3, 2 карточки",()=>{
    hooks.values=[]; hooks.loading=false; hooks.error="";
    setViewStateWorkspace("counterparty-multiselect");
    vi.stubGlobal("document",{body:{}});
    hooks.companies=Array.from({length:7},(_,i)=>({...emptyCompany(undefined,"id-"+i),name:"Компания "+i,
      scope:i===3||i===4?"internal" as const:"external" as const,archived:i===5,accessDenied:i===6}));
    const click=(label:string)=>find(render(),(kind,props)=>kind==="button"&&text(props.children)===label)!.onClick!();
    const check=(i:number)=>find(render(),(_kind,props)=>props["aria-label"]==="Выбрать контрагента Компания "+i)!.onChange!({target:{checked:true,value:""}});
    click("Внешние");
    find(render(),(_kind,props)=>props["aria-label"]==="Строк на странице")!.onChange!({target:{checked:false,value:"2"}});
    check(0);click("Далее");check(2);click("Назад");click("Выгрузить в Excel");
    const dialog=find(render(),t=>t===CompanyExcelDialog) as unknown as {sets:Record<string,CompanyCard[]>};
    expect(dialog.sets.all.map(c=>c.id)).toEqual(["id-0","id-1","id-2","id-3","id-4"]);
    expect(dialog.sets.filtered.map(c=>c.id)).toEqual(["id-0","id-1","id-2"]);
    expect(dialog.sets.selected.map(c=>c.id)).toEqual(["id-0","id-2"]);
  });
});

describe("Диалог Excel и смена прав", () => {
  const cards = Array.from({ length: 7 }, (_, i) => ({
    ...emptyCompany("2028-02-29", "id-" + i), name: "Компания " + i, inn: String(i).padStart(10, "0"), archived: i === 6,
  }));
  const sets = companyExportSets(cards, cards.slice(0, 5), new Set(["id-0", "id-2", "id-4"]), false);
  const onClose = vi.fn();
  const path = "Справочник филиалов.xlsx";
  const view = () => {
    hooks.index = 0;
    return CompanyExcelDialog({ companies: cards, sets, archived: false, fresh: async () => cards, onClose });
  };
  const input = (label: string) => {
    const target = find(view(), (kind, props) => kind === "label" && text(props.children) === label)!;
    return find(target.children, kind => kind === "input")! as Props & { checked: boolean };
  };
  const button = (label: string) => find(view(), (kind, props) => kind === "button" && text(props.children) === label)!;
  const toggle = (label: string, checked: boolean) => input(label).onChange!({ target: { checked, value: "" } });
  beforeEach(() => {
    hooks.editor = true; hooks.values = [];
    excel.choose.mockReset().mockResolvedValue(path);
    excel.write.mockReset().mockResolvedValue(undefined);
    excel.reveal.mockReset().mockResolvedValue(undefined);
    onClose.mockReset();
  });
  afterEach(() => { hooks.editor = true; });
  it.each([["Текущая выборка", 5], ["Весь список", 6], ["Только отмеченные", 3]] as const)("выгружает %s без дубля при двух быстрых нажатиях", async (label, count) => {
    toggle(label + " (" + count + ")", true);
    const save = button("Сохранить XLSX");
    save.onClick!(); save.onClick!();
    expect(text(view())).toContain("Сохраняем…");
    await vi.waitFor(() => expect(text(view())).toContain("Выгружено компаний · " + count));
    expect(excel.choose).toHaveBeenCalledOnce();
    expect(excel.write).toHaveBeenCalledOnce();
    const [output, data] = excel.write.mock.calls[0];
    expect(output).toBe(path);
    expect(data.rows.slice(1).map((row: string[]) => row[1])).toEqual((count === 3 ? [0,2,4] : Array.from({length:count}, (_, i) => i)).map(n => "Компания " + n));
    button("Открыть папку").onClick!();
    expect(excel.reveal).toHaveBeenCalledWith("reveal_exported_xlsx", { path });
    button("Закрыть").onClick!();
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("снимает и возвращает каждую колонку, запрещает пустой набор и проверяет заголовки всех 16 колонок", async () => {
    const columns = Object.keys(companyColumnLabels) as CompanyColumn[];
    for (const key of defaultCompanyColumns) toggle(companyColumnLabels[key], false);
    expect(button("Сохранить XLSX").disabled).toBe(true);
    for (const key of columns) {
      const label = companyColumnLabels[key];
      toggle(label, true); expect(input(label).checked).toBe(true);
      toggle(label, false); expect(input(label).checked).toBe(false);
      toggle(label, true);
    }
    button("Сохранить XLSX").onClick!();
    await vi.waitFor(() => expect(excel.write).toHaveBeenCalledOnce());
    expect(excel.write.mock.calls[0][1].rows[0]).toEqual(Object.values(companyColumnLabels));
  });
  it("при переходе в просмотр снимает закрытые поля и позволяет сохранить доступные", async () => {
    for (const key of personalColumns) toggle(companyColumnLabels[key], true);
    hooks.editor = false;
    for (const key of personalColumns) expect(input(companyColumnLabels[key])).toMatchObject({ checked: false, disabled: true });
    button("Сохранить XLSX").onClick!();
    await vi.waitFor(() => expect(excel.write).toHaveBeenCalledOnce());
    expect(excel.write.mock.calls[0][1].rows[0]).toEqual(defaultCompanyColumns.map(key => companyColumnLabels[key]));
  });
  it("позволяет отменить выбор пути и исправить неверное расширение без потери набора", async () => {
    toggle("Только отмеченные (3)", true);
    excel.choose.mockResolvedValueOnce(null).mockResolvedValueOnce("test.csv");
    button("Сохранить XLSX").onClick!();
    await vi.waitFor(() => expect(button("Сохранить XLSX").disabled).toBe(false));
    button("Сохранить XLSX").onClick!();
    await vi.waitFor(() => expect(text(view())).toContain("Укажите расширение .xlsx"));
    expect(excel.write).not.toHaveBeenCalled();
    expect(input("Только отмеченные (3)").checked).toBe(true);
    button("Отмена").onClick!();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
