import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CounterpartiesRegistry } from "./Counterparties";
import { emptyCompany, type CompanyCard } from "./companies";
import { CompanyEditor } from "./CompanyDirectory";
import { setViewStateWorkspace } from "../../hooks/useViewState";
import { ConfirmDialog } from "../../components/Dialog";

const hooks = vi.hoisted(() => ({ editor: true, index: 0, values: [] as unknown[], companies: [] as CompanyCard[], archive: vi.fn(), loading: false, error: "" }));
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
describe("Кнопки выбора страниц и выгрузки XLSX",()=>{
  afterEach(()=>{hooks.editor = true; setViewStateWorkspace("");vi.unstubAllGlobals()});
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
