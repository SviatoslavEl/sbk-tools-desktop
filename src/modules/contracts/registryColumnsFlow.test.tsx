import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ContractsRegistry } from "./Contracts";
import { ProcurementRegistry, ProcurementEditor } from "../procurement/Procurement";
import { emptyProcurement } from "../procurement/types";
import { StaffRegistry } from "../staff/Staff";
import { RegistryTableView } from "./RegistryTableView";
import { SortableHeader } from "../../components/SortableHeader";
import { emptyContract } from "./types";
import { emptyStaff } from "../staff/types";

const state = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], storage: new Map<string, string>(), filters:new Map<string,unknown>(), records: {} as Record<string, unknown[]> }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => { const i = state.cursor++; if (!(i in state.slots)) state.slots[i] = typeof initial === "function" ? initial() : initial; return [state.slots[i], (value: unknown) => { state.slots[i] = typeof value === "function" ? value(state.slots[i]) : value; }]; },
  useRef: (initial: unknown) => { const i = state.cursor++; if (!(i in state.slots)) state.slots[i] = { current: initial }; return state.slots[i]; },
  useMemo: (factory: () => unknown) => factory(), useEffect: () => undefined,
}));
vi.mock("../../hooks/useRecords", () => ({ useRecords: (module: string) => ({ records: state.records[module] || [], loading: false, error: null, reload: vi.fn() }) }));
vi.mock("../../hooks/useViewState", () => ({ useViewState: (key: string, initial: unknown) => [state.filters.get(key)??initial, (value:unknown)=>state.filters.set(key,value)] }));
vi.mock("../../hooks/useUnsavedChanges", () => ({ useUnsavedChanges: () => undefined }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: true, message: "QA" }) }));
vi.mock("./CompanyDirectory", async (original) => ({ ...await original<typeof import("./CompanyDirectory")>(), useCompanyDirectory: () => ({ companies: [], editor: true, loading: false, accessMessage: "QA" }) }));

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
let tree: ReactNode;
function nodes(value: ReactNode = tree): Node[] { if (Array.isArray(value)) return value.flatMap((entry) => nodes(entry ?? null)); if (!isValidElement<Record<string, unknown> & { children?: ReactNode }>(value)) return []; if (value.type === RegistryTableView) return nodes(RegistryTableView(value.props as Parameters<typeof RegistryTableView>[0])); return [value, ...nodes(value.props.children ?? null)]; }
function text(value: ReactNode): string { if (Array.isArray(value)) return value.map((entry) => text(entry ?? null)).join(""); if (isValidElement<{ children?: ReactNode }>(value)) return text(value.props.children ?? null); return typeof value === "string" || typeof value === "number" ? String(value) : ""; }
function render(component: typeof ContractsRegistry | typeof StaffRegistry | typeof ProcurementRegistry) { state.cursor = 0; tree = component({}); }
const table = () => nodes().find((entry) => entry.type === "table" && String(entry.props.className).includes("registry-overview-table"))!;
const headings = () => nodes(table()).filter((entry) => entry.type === SortableHeader).map((entry) => entry.props.label);
const press = (label: string) => { const node = nodes().find((entry) => entry.type === "button" && text(entry) === label)!; (node.props.onClick as () => void)(); };
const fixture = <T,>(payload: T) => ({ id: "qa-record", title: "QA", payload, archived: false, createdAt: "2026-10-16", updatedAt: "2026-10-16" });
beforeEach(() => { state.cursor = 0; state.slots = []; state.storage.clear(); state.filters.clear(); state.records = {}; vi.stubGlobal("localStorage", { getItem: (key: string) => state.storage.get(key) ?? null, setItem: (key: string, value: string) => state.storage.set(key, value) }); });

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
