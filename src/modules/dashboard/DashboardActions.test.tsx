import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "./Dashboard";
import { LayoutButton } from "./LayoutButton";
import { PaymentPulse } from "./PaymentPulse";
import { TaskBoard } from "./TaskBoard";
import { blockTitles, itemTitles, readDashboardLayout, shortcutLinks, standardLayout, type GroupId } from "./layout";
import { buildTaskQueue, taskPeriods } from "./tasks";
import { emptyProcurement, emptyRequirement } from "../procurement/types";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { initialCalculatorData } from "../calculator/types";
import { calculatePayments } from "../payments/engine";
import { paymentBenchmarkFixture } from "../payments/benchmark";

// Invoke the actual handlers with independent in-memory inputs. No native storage or network calls.
const state = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], records: {} as Record<string, unknown[]> }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: () => undefined,
  useMemo: (fn: () => unknown) => fn(),
  useId: () => "chart",
  useState: (initial: unknown) => {
    const i = state.cursor++;
    if (!(i in state.slots)) state.slots[i] = typeof initial === "function" ? initial() : initial;
    return [state.slots[i], (value: unknown) => { state.slots[i] = value; }];
  },
}));
vi.mock("../../lib/storage", () => ({ getWorkspaceInfo: vi.fn(), readDraft: vi.fn() }));
vi.mock("../../hooks/useRecords", () => ({ useRecords: (module: string) => ({
  loading: false, records: state.records[module] ?? [],
}) }));

type Props = {
  children?: ReactNode; className?: string; title?: string; value?: string; id?: string;
  checked?: boolean; disabled?: boolean; role?: string; "aria-label"?: string; "aria-pressed"?: boolean;
  onClick?: (event?: unknown) => void; onChange?: (event: unknown) => void; onClose?: () => void;
  onPointerDown?: (event: unknown) => void; onPointerMove?: (event: unknown) => void;
  onPointerUp?: () => void; onPointerLeave?: () => void; onPointerEnter?: () => void;
};
function nodes(element: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return isValidElement<Props>(element) ? [element, ...nodes(element.props.children)] : [];
}
function text(element: ReactNode): string {
  if (Array.isArray(element)) return element.map(text).join("");
  if (isValidElement<Props>(element)) return text(element.props.children);
  return typeof element === "string" || typeof element === "number" ? String(element) : "";
}
function child(element: ReactElement<Props>) {
  if (typeof element.type !== "function") throw Error("Нет вложенного компонента");
  return (element.type as (props: Props) => ReactNode)(element.props);
}
function render(fn: () => ReactNode) {
  state.cursor = 0;
  return nodes(fn());
}
const navigate = vi.fn(), backups = vi.fn();
const today = new Date(2026, 11, 25, 12);
const procurement = (id: string, date = "2026-12-25") => ({
  id, title: id, createdAt: "", updatedAt: "", archived: false,
  payload: { ...emptyProcurement(), name: id, submissionDeadline: date, requirements: [emptyRequirement()] },
});
beforeEach(() => {
  state.slots = []; state.records = {};
  navigate.mockReset(); backups.mockReset();
  vi.useFakeTimers(); vi.setSystemTime(today);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Главная · команды", () => {
  it("открывает все реестры, быстрые действия и оба перехода к резервным копиям", () => {
    const layout = { ...standardLayout, items: { ...standardLayout.items, shortcuts: shortcutLinks.map(([id]) => id) } };
    const tree = render(() => Dashboard({ layout, onNavigate: navigate, onOpenBackups: backups }));
    for (const [prefix, tools] of [["dashboard-stat", Object.keys(itemTitles.registries)],
      ["dashboard-shortcut", layout.items.shortcuts]] as const) {
      for (const tool of tools) {
        const button = tree.find(n => n.props.className === prefix + " " + tool)!;
        expect(button.props.disabled).toBeFalsy();
        button.props.onClick!();
        expect(navigate).toHaveBeenCalledExactlyOnceWith(tool);
        navigate.mockClear();
      }
    }
    for (const title of ["Состояние резервных копий", "Управление резервными копиями"])
      tree.find(n => n.type === "button" && text(n) === title)!.props.onClick!();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("status");
    expect(backups).toHaveBeenCalledOnce();
  });
  it("связывает все семь напоминаний с их источниками, а остаток списка с разделом", () => {
    const { records } = paymentBenchmarkFixture(2);
    records[0].payload.endDate = "2027-01-24";
    records[1].payload.stage = "Выполнен";
    records[1].payload.payments = undefined;
    state.records["contract-experience"] = records;
    state.records.procurement = Array.from({ length: 7 }, (_, i) => procurement("p" + i));
    state.records.staff = [{ id: "s", payload: { ...emptyStaff(), fullName: "Сотрудник",
      documents: [{ ...emptyStaffDocument(), name: "Допуск", expiresDate: "2026-12-24" }] } }];
    state.records.calculator = [{ id: "c", title: "Убыток", payload: {
      ...initialCalculatorData, cost: 100000, mode: "price-to-margin", proposedPrice: 1000,
    } }];
    state.slots = [{ freeSpaceBytes: 2 ** 31, portable: true }, true];
    const tree = render(() => Dashboard({ onNavigate: navigate }));
    expect(text(tree[0])).toContain("2.0 ГБ");
    expect(text(tree[0])).toContain("Переносимый");
    const cards = tree.filter(n => n.props.className?.includes("dashboard-card"));
    expect(cards).toHaveLength(7);
    for (const card of cards)
      nodes(card).filter(n => n.type === "button").forEach(n => n.props.onClick!());
    expect(navigate.mock.calls).toEqual([
      ["payments", records[0].id], ["contracts", records[1].id], ["contracts", records[0].id], ["staff", "s"],
      ...Array.from({ length: 6 }, (_, i) => ["procurement", "p" + i]), ["procurement"],
      ["calculator", "c"], ["calculator", undefined],
    ]);
  });
  it("раскрывает очередь и передаёт точные ID первой, средней и последней задач после отбора", () => {
    const dates = ["2026-12-26", "2026-12-25", "2026-12-24"];
    const tasks = buildTaskQueue(Array.from({ length: 33 }, (_, i) => procurement("p" + i, dates[i % 3])), [], [], today);
    const tree = () => render(() => TaskBoard({ tasks, onNavigate: navigate, loading: false, errors: false }));
    const rows = () => tree().filter(n => n.props.className?.startsWith("dashboard-task "));
    for (const [period] of [...taskPeriods, ["all"]]) {
      tree().find(n => n.type === "button" && n.props.className === period)!.props.onClick!();
      expect(tree().find(n => n.type === "button" && n.props.className === period)!.props["aria-pressed"]).toBe(true);
      expect(rows()).toHaveLength(6);
      const filtered = tasks.filter(t => period === "all" || t.period === period);
      for (let i = 6; i < filtered.length; i += 20) tree().find(n => n.props.className === "home-more")!.props.onClick!();
      const shown = rows();
      expect(shown).toHaveLength(filtered.length);
      for (const index of [0, Math.floor(shown.length / 2), shown.length - 1]) {
        shown[index].props.onClick!();
        expect(navigate).toHaveBeenCalledExactlyOnceWith("procurement", filtered[index].recordId);
        navigate.mockClear();
      }
    }
  });
  it("показывает подписи по дням и корзинам и восстанавливает их после ухода указателя", () => {
    const { records, operations, query } = paymentBenchmarkFixture(1);
    const receipts = calculatePayments(records, operations, query);
    const pulse = () => render(() => PaymentPulse({ receipts, go: navigate, loading: false, error: false }));
    const chart = (kind: string) => {
      const tile = pulse().find(n => n.props.className === "home-measure " + kind)!;
      return nodes(child(nodes(tile).find(n => typeof n.type === "function" &&
        ["Inflow", "Bands"].includes(n.type.name))!));
    };
    const turnover = () => chart("turnover");
    const svg = () => turnover().find(n => n.type === "svg")!.props;
    for (const [clientX, day] of [[-1, "01"], [50, "13"], [110, "25"]]) {
      svg().onPointerMove!({ clientX, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) } });
      expect(text(turnover()[0])).toContain("На " + day + ".12");
    }
    svg().onPointerLeave!();
    expect(text(turnover()[0])).toContain("с возвратами");
    for (const kind of ["overdue", "upcoming"]) {
      const caption = () => text(chart(kind).find(n => n.props.className === "home-caption"));
      const before = caption();
      for (let i = 0; i < 5; i++) {
        chart(kind).filter(n => n.props.onPointerEnter)[i].props.onPointerEnter!();
        expect(caption()).not.toBe(before);
        expect(caption()).toContain("₽");
      }
      chart(kind).find(n => n.props.className === "home-bands")!.props.onPointerLeave!();
      expect(caption()).toBe(before);
    }
  });
  it("меняет валюту, открывает сводку и все показатели, раскрывает детали и переходит к договорам", () => {
    const { records, operations, query } = paymentBenchmarkFixture(4);
    const foreign = records[3];
    foreign.payload.currency = foreign.payload.payments!.versions[0].currency = "USD";
    for (const op of operations) if (op.allocations[0].contractId === foreign.id) op.currency = "USD";
    const receipts = calculatePayments(records, operations, query);
    const tree = () => render(() => PaymentPulse({ receipts, go: navigate, loading: false, error: false }));
    const unit = () => tree().find(n => n.type === "select")!;
    tree().find(n => n.props.className === "home-open")!.props.onClick!();
    expect(navigate).toHaveBeenCalledExactlyOnceWith();
    for (const currency of ["USD", "RUB"]) {
      unit().props.onChange!({ target: { value: currency } });
      expect(unit().props.value).toBe(currency);
      for (const measure of Object.keys(itemTitles.payments)) {
        const open = () => tree().find(n => n.props.className === "home-measure " + measure)!.props.onClick!();
        const dialog = () => nodes(child(tree().find(n => n.type instanceof Function && n.type.name === "Drill")!));
        open();
        dialog()[0].props.onClose!();
        expect(tree().some(n => n.type instanceof Function && n.type.name === "Drill")).toBe(false);
        for (const index of [0, 1, 2]) {
          state.slots.length = 2; // The previous detail dialog was unmounted.
          open();
          const more = dialog().find(n => n.props.className === "secondary");
          if (measure === "turnover" && currency === "RUB") expect(more).toBeDefined();
          more?.props.onClick!();
          const rows = dialog().filter(n => n.type === "button");
          const row = rows[[0, Math.floor(rows.length / 2), rows.length - 1][index]];
          const record = records.find(r => text(row).includes(r.payload.number))!;
          expect(record.payload.currency).toBe(currency);
          navigate.mockClear();
          row.props.onClick!();
          expect(navigate).toHaveBeenCalledExactlyOnceWith(record.id);
        }
      }
    }
  });
});

describe("Главная · личный вид", () => {
  const apply = vi.fn(), focus = vi.fn(), setItem = vi.fn(), scrollIntoView = vi.fn();
  const button = () => render(() => LayoutButton({ layout: standardLayout, onApply: apply }));
  const editor = () => nodes(child(button().find(n => typeof n.type === "function")!));
  const command = (title: string) => editor().find(n => n.type === "button" && text(n) === title)!.props;
  const toggle = (id: string, checked: boolean) => editor().find(n => n.props.id === "home-show-" + id)!
    .props.onChange!({ currentTarget: { checked } });
  beforeEach(() => {
    apply.mockReset(); setItem.mockReset(); focus.mockReset();
    vi.stubGlobal("localStorage", { setItem, getItem: () => setItem.mock.calls[setItem.mock.calls.length - 1]?.[1] });
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => fn());
    button().find(n => n.type === "button")!.props.onClick!({ currentTarget: { focus } });
    expect(focus).toHaveBeenCalledOnce();
  });
  it("скрывает и возвращает каждый блок, запрещает пустой экран, отменяет и закрывает без записи", () => {
    for (const id of standardLayout.order) toggle(id, false);
    expect(command("Сохранить").disabled).toBe(true);
    command("Сохранить").onClick!();
    expect(setItem).not.toHaveBeenCalled();
    for (const id of standardLayout.order) toggle(id, true);
    expect(command("Сохранить").disabled).toBe(false);
    toggle("storage", false);
    command("Отмена").onClick!();
    expect(button().some(n => typeof n.type === "function")).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
  it("закрывает окно без применения", () => {
    toggle("tasks", false);
    editor()[0].props.onClose!();
    expect(button().some(n => typeof n.type === "function")).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });
  it.each(Object.keys(itemTitles) as GroupId[])("выбирает и снимает каждую карточку блока %s", id => {
    const group = () => editor().find(n => n.props["aria-label"] === "Карточки блока «" + blockTitles[id] + "»")!;
    const items = () => editor().filter(n => n.type === "input" && !n.props.role);
    group().props.onClick!();
    const keys = Object.keys(itemTitles[id]);
    expect(items()).toHaveLength(keys.length);
    for (const checked of [true, false, true]) {
      for (const [i, node] of items().entries()) {
        if (node.props.checked !== checked) items()[i].props.onChange!({ currentTarget: { checked } });
        expect(items()[i].props.checked).toBe(checked);
      }
      expect(command("Сохранить").disabled).toBe(!checked);
    }
    group().props.onClick!();
    expect(items()).toHaveLength(0);
    command("Сохранить").onClick!();
    expect(readDashboardLayout().items[id]).toEqual(keys);
  });
  it.each(standardLayout.order)("перемещает блок %s в обе стороны и блокирует крайние стрелки", id => {
    const index = standardLayout.order.indexOf(id);
    const arrow = (direction: string) => editor().find(n =>
      n.props["aria-label"] === "Переместить «" + blockTitles[id] + "» " + direction)!.props;
    const event = { currentTarget: { closest: () => ({ scrollIntoView }) } };
    expect(!!arrow("выше").disabled).toBe(index === 0);
    expect(!!arrow("ниже").disabled).toBe(index === 6);
    const pos = () => editor().filter(n => n.props.role === "switch").findIndex(n => n.props.id === "home-show-" + id);
    for (const step of [index === 0 ? 1 : -1, index === 0 ? -1 : 1]) {
      const current = pos();
      arrow(step > 0 ? "ниже" : "выше").onClick!(event);
      expect(pos()).toBe(current + step);
    }
    expect(pos()).toBe(index);
  });
  it("перетаскивает первый блок в конец, сбрасывает вид, сохраняет изменения после отказа хранилища", () => {
    const grip = () => editor().find(n => n.props.className === "home-grip")!.props;
    const list = { scrollTop: 0, getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 140 }),
      querySelectorAll: () => standardLayout.order.map((_, i) => ({ getBoundingClientRect: () => ({ bottom: (i+1)*20 }) })) };
    const currentTarget = { setPointerCapture: vi.fn(), hasPointerCapture: () => true, closest: () => list };
    grip().onPointerDown!({ currentTarget, isPrimary: true, button: 0, pointerId: 1, preventDefault: vi.fn() });
    grip().onPointerMove!({ currentTarget, pointerId: 1, clientX: 60, clientY: 138 });
    grip().onPointerUp!();
    expect(list.scrollTop).toBe(12);
    expect(editor().filter(n => n.props.role === "switch")[6].props.id).toBe("home-show-payments");
    command("По умолчанию").onClick!();
    toggle("tasks", false);
    setItem.mockImplementationOnce(() => { throw Error("Нет места"); });
    command("Сохранить").onClick!();
    expect(text(editor()[0])).toContain("Не удалось сохранить");
    expect(apply).not.toHaveBeenCalled();
    for (const id of standardLayout.order) if (id !== "tasks") toggle(id, false);
    expect(command("Сохранить").disabled).toBe(true);
    expect(text(editor()[0])).toContain("Оставьте хотя бы один блок");
    for (const id of standardLayout.order) if (id !== "tasks") toggle(id, true);
    command("Сохранить").onClick!();
    const saved = { ...standardLayout, hidden: ["tasks"] };
    expect(apply).toHaveBeenCalledExactlyOnceWith(saved);
    expect(readDashboardLayout()).toEqual(saved);
  });
});
