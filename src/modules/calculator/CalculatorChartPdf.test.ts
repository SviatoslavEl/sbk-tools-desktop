import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildChartPdf } from "../../lib/chartPdf";
import { calculatorChartReport } from "./CalculatorChartPdf";
import { calculate, priceScenarios } from "./engine";
import { initialCalculatorData, type CalculatorData } from "./types";

function snapshot(patch: Partial<CalculatorData> = {}) {
  const data: CalculatorData = {
    ...initialCalculatorData,
    cost: 800_000,
    proposedPrice: 1_220_000,
    priceVatRate: 22,
    mode: "price-to-margin",
    overheadPercent: 10,
    comparisonBasis: "net",
    competitors: [
      {
        id: "c",
        name: "Конкурент-42",
        price: 610_000,
        vatRate: 22,
        amountType: "with-vat",
        taxRegime: "vat-payer",
        adjustmentPercent: 0,
      },
    ],
    expenses: [],
    subcontractors: [],
    ...patch,
  };
  return { data, result: calculate(data), scenarios: priceScenarios(data), structure: [] };
}

describe("calculator chart PDF snapshot", () => {
  it("keeps charges, profits and scenario signs and excludes unrelated competitor data", () => {
    const input = snapshot();
    const { result } = input;
    expect(result.profit).toBe(180000);
    const structure = [
      { label: "Себестоимость", value: result.directCosts, className: "cost" },
      { label: "Косвенные расходы", value: result.overheadCost, className: "overhead" },
      { label: "Прибыль", value: result.profit, className: "profit" },
    ];
    const report = calculatorChartReport({ ...input, structure, active: "structure" });
    expect(report.panels[0].rows.map((row) => row.values.value)).toEqual([800000, 20000, 180000]);
    expect(report.filters?.join(" ")).toContain("10%");
    expect(JSON.stringify(report)).not.toContain("Конкурент-42");
    const loss = snapshot({ cost: 1_100_000 });
    const scenario = calculatorChartReport({ ...loss, active: "scenario" });
    expect(scenario.panels[0].rows.map((row) => row.values.profit)).toEqual(loss.scenarios.map((row) => row.profit));
    expect(scenario.panels[0].rows[4].values.profit).toBe(-100000);
    expect(JSON.stringify(scenario)).not.toContain("Конкурент-42");
  });
  it("compares prices on the selected VAT basis without sending the costs", () => {
    const report = calculatorChartReport({ ...snapshot(), active: "competitors" });
    expect(report.panels).toHaveLength(1);
    expect(report.panels[0].rows.map((row) => [row.label, row.values.price])).toEqual([
      ["Наше предложение", 1000000],
      ["Конкурент-42", 500000],
    ]);
    expect(report.panels[0].cards).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("Косвенные");
  });
  it.each(["structure", "scenario", "competitors"] as const)("reopens the actual PDF for %s", async active => {
    const snapshotData = snapshot();
    const report = calculatorChartReport({
      ...snapshotData, active,
      structure: [
        { label: "Затраты", value: snapshotData.result.fullCosts, className: "cost" },
        { label: "Прибыль", value: snapshotData.result.profit, className: "profit" },
      ],
    });
    const parsed = await PDFDocument.load(await buildChartPdf(report));
    expect(parsed.getPageCount()).toBeGreaterThan(0);
    expect(parsed.getTitle()).toBe("Калькулятор");
    expect(parsed.getPage(0).getWidth()).toBeGreaterThan(parsed.getPage(0).getHeight());
  });

  it("does not export an invalid calculation", () => {
    expect(() => calculatorChartReport({ ...snapshot({ overheadPercent: 101 }), active: "scenario" })).toThrow(
      "исправьте",
    );
  });
});
