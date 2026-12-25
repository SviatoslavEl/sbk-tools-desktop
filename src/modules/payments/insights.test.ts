import { describe, expect, it } from "vitest";
import { paymentBenchmarkFixture } from "./benchmark";
import { addDays } from "./calendar";
import { metrics } from "./chartData";
import { palette } from "./chartLayout";
import { calculatePayments } from "./engine";
import { controlExample } from "./fixture";
import { formatChartMoney, parseMoney } from "./money";
import { items, overviewFlow, quickPeriod, seriesColor, summaryInfo } from "./insights";
import { dateText, detailItems } from "./selection";
import { series } from "./series";

describe("Сводка · периоды и подписи", () => {
  it("делит суммы на разряды без потери копеек при копировании", () => {
    const amount = formatChartMoney(508500012);
    expect(amount).toBe("5\u00a0085\u00a0000,12\u00a0₽");
    expect(parseMoney(amount)).toBe(508500012);
  });
  it.each([
    ["2024-02-29", 1, "2024-02-01", "2024-02-29"],
    ["2025-02-01", 1, "2025-02-01", "2025-02-28"],
    ["2026-03-31", 3, "2026-01-01", "2026-03-31"],
    ["2026-04-01", 3, "2026-04-01", "2026-06-30"],
    ["2026-11-16", 3, "2026-10-01", "2026-12-31"],
    ["2026-12-31", 12, "2026-01-01", "2026-12-31"],
  ] as const)("выбирает календарный период от %s длиной %i мес.", (date, months, from, to) => {
    expect(quickPeriod(date, months)).toEqual({ from, to });
  });

  it("склоняет платёж и произвольную единицу с учётом десятков", () => {
    for (const n of [1, 21, 101, 121]) expect(items(n)).toBe(n + " платёж");
    for (const n of [2, 3, 4, 22, 104, 123]) expect(items(n)).toBe(n + " платежа");
    for (const n of [0, 5, 11, 12, 13, 14, 20, 110, 111, 112, 113, 114]) expect(items(n)).toBe(n + " платежей");
    expect(items(32, ["день", "дня", "дней"])).toBe("32 дня");
  });

  it("сохраняет цвета показателей при изменении порядка и источника", () => {
    for (const source of ["flow", "aging", "money", "rates"] as const) {
      for (const { key } of metrics[source]) {
        expect(seriesColor(source, key, 0)).toBe(seriesColor(source, key, 6));
        expect(seriesColor(source, key, 0)).toMatch(/^#[a-f0-9]{6}$/i);
      }
    }
    expect(seriesColor("flow", "fact", 1)).toBe(seriesColor("rates", "paidPct", 2));
    expect(seriesColor("flow", "forecast", 0)).toBe(seriesColor("money", "upcoming", 1));
    expect(seriesColor("aging", "count", 1)).toBe(seriesColor("money", "overdue", 0));
    expect(seriesColor("money", "other", 2)).toBe(palette[2]);
  });
});

describe("Сводка · график и расшифровки", () => {
  it("не добавляет фиктивных точек и не склеивает ровно двенадцать месяцев", () => {
    const { records, operations, query } = controlExample();
    const snapshot = calculatePayments(records, operations, { ...query, ...quickPeriod(query.date, 12) });
    expect(overviewFlow([], query.date, false, false)).toEqual({ rows: [], size: 1 });
    const { rows, size } = overviewFlow(series(snapshot, false, true), query.date, false, false);
    expect(size).toBe(1);
    expect(rows).toHaveLength(12);
    expect(rows[10].values).toEqual({ plan: 20_000_000, fact: 20_000_000, forecast: null });
    expect(rows[11].values).toEqual({ plan: 32_000_000, fact: 10_000_000, forecast: 0 });
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "сверяет суммы, начальную и последнюю неполные недели с деталями, текущий план %s, накопительно %s",
    (currentPlan, running) => {
      const { records, operations, query } = paymentBenchmarkFixture(2);
      records[1].archived = true;
      const s = calculatePayments(records, operations, { ...query, from: "2026-11-18", to: "2027-03-03" });
      // An updated due date affects only the current plan; the signed terms retain the original date.
      s.contracts[0].lines[0].due = "2027-01-27";
      const weeks = series(s, currentPlan, false);
      const original = structuredClone(weeks);
      const { rows, size } = overviewFlow(weeks, s.date, currentPlan, running);
      expect(weeks).toEqual(original);
      expect(rows.length).toBeLessThanOrEqual(12);
      expect(size).toBeGreaterThan(1);
      expect(rows[0].drill?.start).toBe(s.from);
      expect(rows[rows.length - 1].drill?.end).toBe(s.to);
      for (const [i, row] of rows.entries()) {
        const drill = row.drill!;
        const start = running || i === 0 ? s.from : addDays(rows[i - 1].drill!.end!, 1);
        const end = weeks[Math.min(weeks.length, (i + 1) * size) - 1].end;
        expect(row.label).toBe(running ? dateText(end).slice(0, weeks[0].label.length) : weeks[i * size].label);
        expect(drill).toMatchObject({
          kind: "period",
          start,
          end,
          currentPlan,
          title: dateText(start) + " — " + dateText(end),
        });
        const details = detailItems(s, drill);
        expect(details.every((d) => d.c.id === records[0].id && d.date! >= start && d.date! <= end)).toBe(true);
        const sum = (prefix: string) =>
          details.filter((d) => d.label.startsWith(prefix)).reduce((acc, d) => acc + d.amount, 0);
        expect(row.values).toEqual({
          plan: sum(currentPlan ? "Действующий план" : "Исходный план"),
          fact: weeks[i * size].start > s.date ? null : sum("Факт"),
          forecast: end < s.date ? null : sum("Прогноз"),
        });
      }
    },
  );

  it("отличает ноль от отсутствующего факта в будущем и не теряет возврат", () => {
    const { records, operations, query } = controlExample();
    const payment = operations[1];
    operations.push({
      ...payment,
      id: "refund",
      refundOf: payment.id,
      date: "2026-12-22",
      allocations: payment.allocations.map((a) => ({ ...a, id: "refund-a" })),
    });
    operations.push({
      ...payment,
      id: "future",
      date: "2027-01-01",
      allocations: payment.allocations.map((a) => ({ ...a, id: "future-a" })),
    });
    const s = calculatePayments(records, operations, { ...query, from: "2026-12-21", to: "2027-01-10" });
    const { rows } = overviewFlow(series(s, false, false), s.date, false, false);
    expect(rows.map((r) => r.values.fact)).toEqual([-10_000_000, null, null]);
    expect(rows.map((r) => r.values.forecast)).toEqual([0, 0, 0]);
    const { refunds, receipts } = summaryInfo(s);
    expect([refunds, receipts]).toEqual([10_000_000, 0]);
    expect(receipts - refunds).toBe(s.totals[0].turnover);
  });
});

describe("Сводка · статусы договоров и сроки платежей", () => {
  it("отделяет просроченные авансы от принятого долга и учитывает открытые платежи без дат", () => {
    const { records, operations, query } = controlExample();
    const verified = calculatePayments(records, operations, query);
    expect(summaryInfo(verified)).toEqual({
      lateDays: 10,
      lateItems: 1,
      receipts: 10_000_000,
      refunds: 0,
      waiting: 0,
      next: "",
      openContracts: 1,
      undated: 1,
      advances: 0,
      lateAccepted: 22_000_000,
    });
    const noAdvance = calculatePayments(records, operations.slice(1), query);
    expect(summaryInfo(noAdvance)).toMatchObject({
      lateDays: 30,
      lateItems: 2,
      advances: 20_000_000,
      lateAccepted: 30_000_000,
    });
    noAdvance.contracts[0].stages[0].accepted = 1;
    expect(summaryInfo(noAdvance).lateAccepted).toBe(0);
  });

  it("считает сроки от сегодня до +29 дней, игнорирует нераспределённые строки, архив и несверенные остатки", () => {
    const { records, operations, query } = paymentBenchmarkFixture(3);
    records[0].payload.payments!.versions[0].lines.forEach((l, i) => {
      l.due = l.original = addDays(query.date, [29, 0, 30, -1, 14][i]);
    });
    records[1].archived = true;
    records[2].payload.payments!.reconciled = false;
    const s = calculatePayments(records, operations, query);
    s.contracts[0].lines[4].needsAllocation = true;
    const info = summaryInfo(s);
    expect(info).toMatchObject({
      lateDays: 1,
      lateItems: 1,
      waiting: 2,
      next: query.date,
      openContracts: 1,
      receipts: 140_000_000,
    });
    expect(info.waiting).toBe(detailItems(s, { kind: "upcoming", title: "" }).length);
    expect(info.lateItems).toBe(detailItems(s, { kind: "overdue", title: "" }).length);
    expect(info.undated).toBe(detailItems(s, { kind: "noDate", title: "" }).length);
  });
});
