import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProcurementEditor, ProcurementRegistry } from "../procurement/Procurement";
import { emptyProcurement } from "../procurement/types";
import { GlobalSearch } from "./GlobalSearch";

// Exercise the real handlers, effects and recipient using isolated in-memory records.
const runtime = vi.hoisted(() => ({
  cursor: 0, changed: false, editor: true, paused: false, list: vi.fn(),
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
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
vi.mock("../../lib/storage", () => ({ listRecords: runtime.list, readDraft: vi.fn().mockResolvedValue(null) }));
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: runtime.editor }) }));
vi.mock("../../lib/networkDiagnostics", () => ({ useNetworkAccess: () => ({ phase: "connected" }), networkAccessIsPaused: () => runtime.paused }));
vi.mock("../../hooks/useRecords", () => ({ useRecords: () => ({ records, loading: false }) }));

const records = ["003", "001", "002"].map(id => ({
  id, title: "Тендер " + id, archived: false, createdAt: "", updatedAt: "",
  payload: { ...emptyProcurement(), name: "Тендер " + id },
}));
const navigate = vi.fn(), close = vi.fn();
type Props = { children?: ReactNode; className?: string; disabled?: boolean; onClick?: () => void; onChange?: (e: { target: { value: string } | { checked: boolean } }) => void };
let tree: ReactNode;
let component: () => ReactNode;
function render() { runtime.cursor = 0; runtime.changed = false; tree = component(); for (const effect of runtime.effects.splice(0)) effect(); }
async function flush() { for (let i = 0; i < 24; i += 1) { await Promise.resolve(); if (runtime.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<Props>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (!isValidElement<Props>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode = tree): string { if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join(""); if (isValidElement<Props>(node)) return text(node.props.children ?? null); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function reset() {
  for (const slot of runtime.slots) slot.cleanup?.();
  runtime.slots = []; runtime.effects = [];
}
const hits = () => nodes().filter(n => n.props.className === "search-result");
const refresh = () => nodes().find(n => n.type === "button" && text(n) === "Обновить индекс")!;
beforeEach(() => {
  runtime.paused = false;
  runtime.list.mockReset().mockImplementation(async module => module === "procurement" ? records : []);
  navigate.mockReset(); close.mockReset();
  component = () => GlobalSearch({ initialQuery: "Тендер", onNavigate: navigate, onClose: close });
});
afterEach(reset);

for (const editor of [false, true]) {
  it.each(["001","002","003"])("opens the sorted procurement %s, editor=" + editor, async id => {
    runtime.editor = editor;
    render(); expect(refresh().props.disabled).toBe(true); await flush();
    nodes().find(n => n.type === "select")!.props.onChange!({ target: { value: "procurement" } }); await flush();
    const result = hits()[Number(id) - 1];
    expect(text(result).split("Тендер " + id)).toHaveLength(2);
    expect(result.props.disabled).toBe(false);
    result.props.onClick!();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("procurement", id);
    expect(close).toHaveBeenCalledOnce();
    reset();
    const opened = vi.fn();
    component = () => ProcurementRegistry({ openRecordId: navigate.mock.calls[0][1], onRecordOpened: opened });
    render(); await flush();
    expect(opened).toHaveBeenCalledOnce();
    expect(nodes().find(n => n.type === ProcurementEditor)?.props).toMatchObject({ readOnly: !editor, record: { id } });
  });
}
it("keeps the query while recovering from a failed read and handles a network pause", async () => {
  runtime.list.mockRejectedValueOnce(new Error("Нет доступа"));
  render(); await flush();
  expect(text()).toContain("Индекс неполный");
  refresh().props.onClick!(); await flush();
  expect(hits()).toHaveLength(3);
  expect(text()).not.toContain("Индекс неполный");
  const input = nodes().find(n => n.type === "input")!;
  input.props.onChange!({ target: { value: "  002  " } }); await flush();
  expect(hits()).toHaveLength(1);
  runtime.paused = true;
  hits()[0].props.onClick!();
  expect(navigate).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("passes only the record identity once on repeated share, with no external transport", async () => {
  const share = vi.fn().mockResolvedValue(true);
  component = () => GlobalSearch({ initialQuery: "002", onNavigate: navigate, onClose: close, onShareRecord: share });
  render(); await flush();
  expect(text()).not.toContain("Включая архив");
  expect(hits()[0].type).toBe("div");
  const button = nodes().find(n => n.type === "button" && text(n) === "Отправить ссылку")!;
  button.props.onClick!(); button.props.onClick!(); await flush();
  expect(share).toHaveBeenCalledExactlyOnceWith("procurement", "002");
  expect(close).toHaveBeenCalledOnce();
});
it("revalidates before insertion and refreshes a changed record without copying", async () => {
  const insert = vi.fn();
  component = () => GlobalSearch({ initialQuery: "002", onNavigate: navigate, onClose: close, onUseExcerpt: insert });
  render(); await flush();
  runtime.list.mockImplementation(async module => module === "procurement" ? [{ ...records[2], updatedAt: "2" }] : []);
  nodes().find(n => n.type === "button" && text(n) === "Вставить в чат")!.props.onClick!(); await flush();
  expect(text()).toContain("Запись изменилась");
  expect(insert).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
it("routes a hidden result through archive when explicitly enabled", async () => {
  runtime.list.mockResolvedValueOnce([{ ...records[0], archived: true }]);
  render(); await flush();
  expect(text()).toContain("Совпадения скрыты");
  const checkbox = nodes().filter(n => n.type === "input")[1];
  checkbox.props.onChange!({ target: { checked: true } }); await flush();
  expect(hits()).toHaveLength(1);
  const archive = nodes(hits()[0]).find(n => n.props.className === "search-result-kind");
  expect(text(archive ?? null)).toContain("Закупки · Архив");
  hits()[0].props.onClick!();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("archive", "003");
});
it("limits rendering to 100 and resets after unusual queries", async () => {
  runtime.list.mockResolvedValueOnce(Array.from({ length: 101 }, (_, i) => ({ ...records[0], id: String(i) })));
  render(); await flush();
  expect(hits()).toHaveLength(100);
  expect(text()).toContain("Найдено: 101.");
  const input = nodes().find(n => n.type === "input")!;
  for (const value of ["!?[]&", "Ы".repeat(4096), "   "]) {
    input.props.onChange!({ target: { value } }); await flush();
    expect(hits()).toHaveLength(0);
    expect(text()).toContain(value.trim() ? "Совпадений нет" : "Введите запрос");
  }
  input.props.onChange!({ target: { value: "«Тендер»\n003" } }); await flush();
  expect(hits()).toHaveLength(100);
});
