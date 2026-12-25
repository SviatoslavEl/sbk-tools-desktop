import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildChartPdf, type ChartPdfPanel } from "../../lib/chartPdf";
import { paymentBenchmarkFixture } from "./benchmark";
import { calculatePayments } from "./engine";
import { restrictedSnapshot } from "./privacy";
import { paymentReport, overviewPanels } from "./paymentReport";

function portfolio(count = 2) {
  const { records, operations, query } = paymentBenchmarkFixture(count);
  return calculatePayments(records, operations, query);
}

describe("Платежи · модель печатного отчёта", () => {
  it("сверяет периоды, обороты и задолженность с общей выборкой", () => {
    const s = portfolio(),
      t = s.totals[0];
    const panels = overviewPanels(s, true, false, false, false);
    const report = paymentReport(s, panels, false, ["Юрлицо · Компания", "Ответственный · Иванов"], false);
    expect(report.subtitle).toContain("01.12.2026 — 31.12.2026");
    expect(report.subtitle).toContain("Срез на 25.12.2026");
    expect(report.subtitle).toContain("Сверено 2 из 2");
    expect(report.filters).toEqual(["Юрлицо · Компания", "Ответственный · Иванов"]);
    expect(panels.map((p) => p.kind)).toEqual(["area", "ring", "bar", "bar"]);
    const [flow, aging, rates, customers] = panels;
    expect(flow.subtitle).toContain("Действующий план");
    expect(flow.rows.reduce((sum, r) => sum + (r.values.fact ?? 0), 0)).toEqual(t.turnover);
    expect(t.turnover).toBe(140_000_000);
    expect(flow.rows[flow.rows.length - 1]?.values.fact).toBeNull();
    expect(flow.rows[0].values.forecast).toBeNull();
    for (const panel of [aging, customers]) {
      expect(panel.rows.reduce((sum, r) => sum + (r.values.amount ?? 0), 0)).toBe(t.overdue);
    }
    expect(rates.rows.map((r) => r.values.share)).toEqual([t.progressPct, t.acceptedPct, t.paidPct]);
  });
  it("не суммирует накопительный факт повторно в итоговой строке", () => {
    const s = portfolio();
    const [flow, plan] = overviewPanels(s, false, false, true, true);
    expect(flow.subtitle).toContain("Исходный план");
    expect(flow.subtitle).toContain("Накопительно");
    expect(plan.kind).toBe("table");
    const total = plan.rows[plan.rows.length - 1].values;
    expect(total.fact).toBe(s.totals[0].turnover);
    expect(total.plan).toBe(flow.rows[flow.rows.length - 1]?.values.plan);
    expect(total.diff).toBe(total.fact! - total.plan!);
    expect(plan.rows[plan.rows.length - 2]?.values.diff).toBeNull();
  });
  it("исключает запрещённые суммы, имена и фильтры из ограниченного показа", () => {
    const { records, operations, query } = paymentBenchmarkFixture(2);
    records[0].payload.discloseAmount = false;
    const s = restrictedSnapshot(calculatePayments(records, operations, query));
    const report = paymentReport(s, overviewPanels(s, false, true, false, false), true, ["Личное имя"], false);
    expect(report.panels[0].keys.find((k) => k.key === "fact")?.total).toBe(70_000_000);
    expect(report.filters?.[0]).toContain("Ограниченный показ");
    expect(JSON.stringify(report)).not.toMatch(/Учебный заказчик|Учебный поставщик|buyer-|Личное имя|Менеджер/);
  });
  it("не экспортирует пустую выборку", () => {
    expect(() => paymentReport(portfolio(0), [], false, [], true)).toThrow("Нет договоров");
  });
});

describe("Векторный PDF", () => {
  const base: ChartPdfPanel = {
    title: "Тестовый отчёт",
    kind: "table",
    keys: [{ key: "fact", label: "Факт", color: "#089a82" }],
    rows: [{ label: "Возврат", values: { fact: -1234 } }],
    format: String,
  };
  it("формирует открывающийся PDF с кириллическим заголовком и продолжением длинной таблицы", async () => {
    const title = "Контроль оплат";
    const bytes = await buildChartPdf({
      title,
      panels: [{ ...base, rows: Array.from({ length: 41 }, (_, i) => ({ ...base.rows[0], label: "Платёж № " + i })) }],
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getTitle()).toBe(title);
    expect(pdf.getPageCount()).toBe(2);
    expect(pdf.getPage(0).getWidth()).toBeGreaterThan(pdf.getPage(0).getHeight());
  });
  it("не строит вводящую в заблуждение кольцевую диаграмму для возвратов", async () => {
    await expect(buildChartPdf({ title: "Проверка", panels: [{ ...base, kind: "ring" }] })).rejects.toThrow(
      "отрицательные значения",
    );
  });
});
