import { describe, expect, it } from "vitest";
import { chartRows, metrics, type ChartSource } from "./chartData";
import { calculatePayments } from "./engine";
import { controlExample } from "./fixture";
import { restrictedSnapshot } from "./privacy";
import { detailItems } from "./selection";

const sources = Object.keys(metrics) as ChartSource[];

describe("Конструктор графиков контроля оплат", () => {
  it("выводит все выбранные показатели из той же выборки, что и сводка", () => {
    const { records, operations, query } = controlExample();
    const snapshot = calculatePayments(records, operations, query);
    const before = structuredClone(snapshot);
    for (const source of sources) {
      const expected = metrics[source].map(({ key }) => key).sort();
      const rows = chartRows(snapshot, source, "contract", false, false);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(Object.keys(row.values).sort()).toEqual(expected);
    }
    const [contract] = chartRows(snapshot, "money", "contract", false, false);
    expect(contract.label).toBe("00042");
    expect(contract.values).toEqual({
      paid: 30_000_000,
      remaining: 70_000_000,
      overdue: 22_000_000,
      turnover: 10_000_000,
      upcoming: null,
      billed: 0,
      base: 100_000_000,
      excess: 0,
    });
    expect(chartRows(snapshot, "rates", "customer", false, false)[0].values).toEqual({
      progressPct: 70,
      acceptedPct: 40,
      paidPct: 30,
    });
    expect(snapshot).toEqual(before);
  });

  it("обрезает недели границами периода и сохраняет контекст расшифровки", () => {
    const { records, operations, query } = controlExample();
    const line = records[0].payload.payments!.versions[0].lines[1];
    line.changes.push({
      id: "reschedule",
      date: "2026-12-10",
      due: "2026-12-27",
      basis: "Допсоглашение",
      promise: false,
    });
    const snapshot = calculatePayments(records, operations, query);
    const original = chartRows(snapshot, "flow", "contract", false, false);
    const current = chartRows(snapshot, "flow", "contract", false, true);
    expect(original).toHaveLength(5);
    expect(original[0].drill).toMatchObject({ start: query.from, end: "2026-12-06" });
    expect(original[4].drill).toMatchObject({ start: "2026-12-28", end: query.to });
    expect(original[2].values.plan).toBe(32_000_000);
    expect(current[2].values.plan).toBe(0);
    expect(current[3].values).toEqual({ plan: 32_000_000, fact: 0, forecast: 22_000_000 });
    expect(detailItems(snapshot, current[3].drill!).map((d) => d.amount)).toEqual([32_000_000, 22_000_000]);
    const months = chartRows(snapshot, "flow", "contract", true, true);
    expect(months).toHaveLength(1);
    expect(months[0].values).toEqual({ plan: 32_000_000, fact: 10_000_000, forecast: 22_000_000 });
  });

  it("сверяет количество и сумму просроченных платежей с расшифровкой", () => {
    const { records, operations, query } = controlExample();
    const snapshot = calculatePayments(records, operations, query);
    const rows = chartRows(snapshot, "aging", "contract", false, false);
    expect(rows).toHaveLength(5);
    expect(rows[1]).toMatchObject({ label: "8–30", values: { amount: 22_000_000, count: 1 } });
    for (const row of rows) {
      const items = detailItems(snapshot, row.drill!);
      expect(row.values.count).toBe(items.length);
      expect(row.values.amount).toBe(items.reduce((total, item) => total + item.amount, 0));
    }
  });

  it("группирует по идентификатору, взвешивает проценты и не дублирует договор по исполнителям этапов", () => {
    const { records, operations, query } = controlExample();
    const record = structuredClone(records[0]);
    record.id = "second";
    record.payload.customer = "Новое название того же заказчика";
    const terms = record.payload.payments!.versions[0];
    terms.amount *= 2;
    for (const stage of terms.stages) {
      stage.amount *= 2;
      stage.manager = stage.name;
    }
    const snapshot = calculatePayments([...records, record], operations, query);
    const customers = chartRows(snapshot, "rates", "customer", false, false);
    expect(customers).toHaveLength(1);
    expect(customers[0].values.paidPct).toBe(10);
    const owners = chartRows(snapshot, "money", "manager", false, false);
    expect(owners).toHaveLength(1);
    expect(owners[0].label).toBe("Ирина Смирнова");
    expect(owners[0].values.base).toBe(300_000_000);
    expect(owners[0].contracts).toEqual(snapshot.contracts);
    const byId = chartRows(snapshot, "money", "contract", false, false);
    expect(new Set(byId.map((r) => r.id)).size).toBe(2);
    expect(new Set(byId.map((r) => r.label)).size).toBe(2);
  });

  it("отличает отсутствие сверки от подтверждённого нуля и сохраняет фактический оборот", () => {
    const { records, operations, query } = controlExample();
    records[0].payload.payments!.reconciled = false;
    const empty = calculatePayments(records, [], query);
    const active = calculatePayments(records, operations, query);
    expect(chartRows(empty, "money", "performer", false, false)[0].values).toMatchObject({
      remaining: null,
      overdue: null,
      paid: null,
      upcoming: null,
      excess: null,
      turnover: 0,
    });
    expect(chartRows(active, "money", "performer", false, false)[0].values).toMatchObject({
      paid: 30_000_000,
      remaining: null,
      turnover: 10_000_000,
    });
    expect(chartRows(active, "flow", "performer", true, false)[0].values.forecast).toBeNull();
    expect(chartRows(active, "aging", "performer", false, false)[1].values).toEqual({ amount: null, count: null });
    expect(chartRows(active, "rates", "manager", false, false)[0].values.paidPct).toBeNull();
  });

  it("не включает архив, повторный уровень рамочного договора и скрытые карточки", () => {
    const { records, operations, query } = controlExample();
    const parent = structuredClone(records[0]);
    parent.id = "parent";
    records[0].payload.payments!.parentId = parent.id;
    const archived = { ...structuredClone(parent), id: "archived", archived: true };
    const denied = structuredClone(records[0]);
    denied.id = "denied";
    denied.payload.discloseAmount = false;
    const snapshot = restrictedSnapshot(calculatePayments([...records, parent, archived, denied], operations, query));
    for (const dimension of ["customer", "performer", "manager", "contract"] as const) {
      const rows = chartRows(snapshot, "money", dimension, false, false);
      expect(rows).toHaveLength(1);
      expect(rows[0].values.base).toBe(100_000_000);
      expect(rows[0].contracts).toHaveLength(1);
      expect(rows[0].label).not.toMatch(/Пример|Смирнова|Демонстрация|00042/);
    }
  });

  it("не суммирует валюты, не строит нулевые ряды для пустой выборки", () => {
    const { records, operations, query } = controlExample();
    const other = structuredClone(records[0]);
    other.id = "other";
    other.payload.payments!.versions[0].currency = "USD";
    for (const snapshot of [
      calculatePayments([...records, other], operations, query),
      calculatePayments([], [], query),
    ])
      for (const source of sources) expect(chartRows(snapshot, source, "customer", true, true)).toEqual([]);
  });
});
