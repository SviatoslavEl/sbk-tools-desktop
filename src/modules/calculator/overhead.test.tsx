import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CalculatorCharts } from "./Calculator";
import { calculate, priceScenarios, recommendPrice, solveTarget } from "./engine";
import { initialCalculatorData, migrateCalculatorData, type CalculatorData } from "./types";
import { reviewCalculationSnapshot } from "./snapshot";

const example = (patch: Partial<CalculatorData> = {}): CalculatorData => ({
  ...initialCalculatorData, expenses: [], cost: 800, mode: "price-to-margin",
  proposedPrice: 1_220, priceVatRate: 22, overheadPercent: 12.5, ...patch,
});

describe("косвенные расходы от прибыли", () => {
  it("вычитает все остальные затраты до определения базы, без повторного начисления", () => {
    const data = example({
      cost: 600, currencyComponentEnabled: true, foreignAmount: 1, exchangeRate: 50,
      expenses: [{ ...initialCalculatorData.expenses[0], value: 100 },
        { ...initialCalculatorData.expenses[1], type: "percent", percentBase: "contract-price", percentPriceBase: "net", value: 2 }],
      hasAgent: true, agentType: "fixed", agentValue: 20, financingEnabled: true, bidGuaranteeCost: 10,
    });
    const result = calculate(data);
    expect(result).toMatchObject({ valid: true, priceNet: 1_000, outputVat: 220, profitBeforeOverhead: 200,
      overheadBase: 200, overheadCost: 25, fullCosts: 825, profit: 175, margin: 17.5, additionalCosts: 120 });
    expect(result.markup).toBeCloseTo(175 / 825 * 100);
    const html = renderToStaticMarkup(<CalculatorCharts data={data} result={result} scenarios={priceScenarios(data)}
      active="structure" onActive={() => {}} />);
    expect(html).toContain("Косвенные расходы: 25 ₽");
    expect([...html.matchAll(/style="width:([\d.]+)%"/g)].reduce((sum, hit) => sum + Number(hit[1]), 0)).toBeCloseTo(100);
  });
  it.each([1_000, 1_100])("при себестоимости %s и отсутствии прибыли не берёт процент", cost => {
    expect(calculate(example({ cost }))).toMatchObject({ overheadCost: 0, overheadBase: 0, fullCosts: cost, profit: 1000 - cost });
  });
  it("округляет половину копейки вверх и пересчитывает каждый сценарий от его прибыли", () => {
    const data = example({ proposedPrice: 1000.05, cost: 1000, priceVatRate: 0, overheadPercent: 10 });
    expect(calculate(data)).toMatchObject({ overheadBase: 0.05, overheadCost: 0.01, profit: 0.04, fullCosts: 1000.01 });
    const points = priceScenarios(data);
    expect(points[4]).toMatchObject({ price: 1000.05, overheadCost: 0.01, profit: 0.04 });
    expect(points[0].overheadCost).toBe(0);
    expect(points[8].overheadCost).toBe(20.01);
  });
  it.each(["margin", "markup"] as const)("решает обратную задачу по %s с учётом косвенных расходов", targetType => {
    const data = example({ mode: "margin-to-price", cost: 1100, overheadPercent: 25, targetType,
      targetValue: targetType === "margin" ? 20 : 25 });
    expect(calculate(data)).toMatchObject({ valid: true, priceNet: 1500, priceGross: 1830, overheadCost: 100,
      profit: 300, margin: 20, markup: 25 });
  });
  it("проверяет границу в целых копейках, в том числе для минимальной цены", () => {
    const data = example({ cost: 1000, overheadPercent: 20, targetValue: 20, minMargin: 20, warningMargin: 25,
      competitors: [{ id: "1", name: "Конкурент", price: 900, amountType: "with-vat", vatRate: 0, taxRegime: "no-vat", adjustmentPercent: 0 }] });
    const target = calculate({ ...data, mode: "margin-to-price" });
    expect(target.priceNet).toBe(1333.34);
    expect(target.margin).toBeGreaterThanOrEqual(20);
    const recommendation = recommendPrice(data)!;
    expect(recommendation).toMatchObject({ valid: true, limitedByMargin: true, priceGross: target.priceGross, protectedFloor: target.priceGross });
    expect(calculate({ ...data, proposedPrice: recommendation.priceGross }).margin).toBeGreaterThanOrEqual(20);
  });
  it("проверяет точную цену с процентной комиссией, финансированием и ставкой 99,9%", () => {
    const data = example({ mode: "margin-to-price", cost: 1_000_000, overheadPercent: 99.9,
      targetValue: 0.01, hasAgent: true, agentType: "percent", agentValue: 3,
      financingEnabled: true, annualFinancingRate: 17, paymentDelayDays: 90 });
    const target = calculate(data);
    expect(target.valid).toBe(true);
    expect(target.margin).toBeGreaterThanOrEqual(0.01);
    const previous = calculate({ ...data, mode: "price-to-margin", priceAmountType: "without-vat",
      proposedPrice: target.priceNet - 0.01 });
    expect(previous.margin).toBeLessThan(0.01);
  });
  it("не считает убыток базой при обратном расчёте и не показывает графики недостижимой цели", () => {
    const data = example({ mode: "margin-to-price", overheadPercent: 90, targetValue: -20 });
    const result = calculate(data);
    expect(result.profit).toBeLessThan(0);
    expect(result.overheadCost).toBe(0);
    expect(priceScenarios({ ...data, targetValue: 20 })).toEqual([]);
  });
  it("при полном удержании оставляет ноль и объясняет недостижимость положительной цели", () => {
    expect(calculate(example({ overheadPercent: 100 }))).toMatchObject({ valid: true, profit: 0, overheadCost: 200 });
    expect(solveTarget(example({ cost: 45_000_000, overheadPercent: 100 }))).toMatchObject({ ok: false, issue: { code: "unreachable-target" } });
    expect(calculate(example({ mode: "margin-to-price", overheadPercent: 100, targetValue: 0 }))).toMatchObject({ valid: true, priceNet: 800, profit: 0 });
  });
  it.each([-0.01, 100.01, NaN, Infinity])("блокирует некорректную ставку %s", overheadPercent => {
    const data = example({ overheadPercent });
    expect(calculate(data)).toMatchObject({ valid: false, issues: [expect.objectContaining({ field: "overheadPercent" })] });
    expect(() => migrateCalculatorData(data, true)).toThrow(/косвенн/i);
  });
  it("читает старые сохранения и пересчитывает внутренний экспорт из исходных значений", () => {
    const data = example();
    const legacy = { ...data } as Partial<CalculatorData>;
    delete legacy.overheadPercent;
    expect(migrateCalculatorData(legacy, true).overheadPercent).toBe(0);
    expect(reviewCalculationSnapshot(legacy)).toMatchObject({ available: true, result: { profit: 200, overheadCost: 0 } });
    const exported = JSON.parse(JSON.stringify({ version: 2, data, result: calculate(data) }));
    expect(exported.result.overheadCost).toBe(25);
    expect(calculate(migrateCalculatorData(exported.data, true))).toEqual(exported.result);
  });
});
