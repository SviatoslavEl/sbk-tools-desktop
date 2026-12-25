import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dashboardLayoutKey,
  dashboardSources,
  moveBlock,
  readDashboardLayout,
  standardLayout,
  type BlockId,
} from "./layout";

describe("Главная · личные настройки", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("оставляет исходный вид при повреждении или недоступности настроек", () => {
    const getItem = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("{")
      .mockImplementation(() => {
        throw new Error("storage unavailable");
      });
    vi.stubGlobal("localStorage", { getItem });
    for (let i = 0; i < 3; i++) expect(readDashboardLayout()).toEqual(standardLayout);
    expect(getItem).toHaveBeenCalledWith(dashboardLayoutKey);
  });

  it("дополняет частичный порядок, удаляет повторы и восстанавливает только повреждённые группы", () => {
    vi.stubGlobal("localStorage", {
      getItem: () =>
        JSON.stringify({
          order: ["calendar", null, "tasks", "calendar", "obsolete"],
          hidden: ["payments", "payments", "__proto__"],
          items: { shortcuts: ["proposals", "obsolete", "proposals"], alerts: [], registries: "staff" },
        }),
    });
    expect(readDashboardLayout()).toEqual({
      order: ["calendar", "tasks", ...standardLayout.order.filter((id) => id !== "calendar" && id !== "tasks")],
      hidden: ["payments"],
      items: { ...standardLayout.items, shortcuts: ["proposals"] },
    });
  });

  it("не оставляет пустую главную при повреждённом списке скрытых блоков", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ hidden: standardLayout.order }) });
    expect(readDashboardLayout().hidden).toEqual([]);
  });

  it("перемещает блок в обе стороны без изменения исходного вида и сохраняет скрытые блоки", () => {
    const start = { ...standardLayout, hidden: ["tasks"] as BlockId[] };
    const original = [...start.order];
    const moved = moveBlock(start, "calendar", 0);
    expect(moved.order).toEqual(["calendar", ...original.slice(0, -1)]);
    expect(moved.hidden).toEqual(["tasks"]);
    expect(start.order).toEqual(original);
    expect(moveBlock(moved, "calendar", original.length - 1)).toEqual(start);
    for (const index of [-1, 0, original.length]) expect(moveBlock(moved, "calendar", index)).toEqual(moved);
  });

  it.each<[BlockId, string, string[]]>([
    ["shortcuts", "", []],
    ["calendar", "", []],
    ["storage", "", ["workspace"]],
    ["tasks", "", ["contracts", "procurements", "receipts", "staff"]],
    ["payments", "turnover", ["contracts", "receipts"]],
    ["registries", "contracts", ["contracts"]],
    ["registries", "staff", ["staff"]],
    ["registries", "procurement", ["procurements"]],
    ["registries", "calculator", ["calculations"]],
    ["alerts", "overdue", ["contracts", "receipts"]],
    ["alerts", "acts", ["contracts"]],
    ["alerts", "ending", ["contracts"]],
    ["alerts", "requirements", ["procurements"]],
    ["alerts", "documents", ["staff"]],
    ["alerts", "losses", ["calculations"]],
    ["alerts", "draft", ["draft"]],
  ])("подключает только нужные источники для %s %s", (block, item, expected) => {
    const sources = dashboardSources({
      ...standardLayout,
      hidden: standardLayout.order.filter((id) => id !== block),
      items: item ? { ...standardLayout.items, [block]: [item] } : standardLayout.items,
    });
    expect(
      Object.entries(sources)
        .filter(([, enabled]) => enabled)
        .map(([key]) => key)
        .sort(),
    ).toEqual(expected);
  });
});
