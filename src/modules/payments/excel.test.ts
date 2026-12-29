import { describe, expect, it } from "vitest";
import { buildPaymentWorkbook } from "./excel";
import { calculatePayments, summarize } from "./engine";
import { controlExample } from "./fixture";
import type { Snapshot } from "./types";

function example(): Snapshot {
  const { records, operations, query } = controlExample();
  return calculatePayments(records, operations, query);
}
function sharedExample(): Snapshot {
  const { records, operations, query } = controlExample();
  const confidential = structuredClone(records[0]);
  confidential.id = "restricted";
  Object.assign(confidential.payload, { number: "SECRET_NUMBER", customer: "SECRET_PARTY", discloseAmount: false });
  operations[1].amount += 149981;
  operations[1].allocations.push({
    id: "restricted-allocation",
    contractId: "restricted",
    stageId: "stage-1",
    amount: 149981,
    lineId: "final-1",
  });
  operations[1].purpose = "SECRET_PURPOSE";
  return calculatePayments([...records, confidential], operations, query);
}
function section(report: ReturnType<typeof buildPaymentWorkbook>, name: string) {
  return report.sections.find((s) => s.name === name)!.rows;
}

describe("Подготовка снимка Excel", () => {
  it("совпадает со сводкой за декабрь и не меняет срез при выгрузке", () => {
    const snapshot = example();
    const before = structuredClone(snapshot);
    const report = buildPaymentWorkbook({ snapshot, mode: "manager", hidden: false });
    expect(snapshot).toEqual(before);
    expect(report).toMatchObject({
      progress: 0.7,
      paid: 0.3,
      accepted: 0.4,
      remaining: 70_000_000,
      turnover: 10_000_000,
      overdue: 22_000_000,
      upcoming: null,
      coverageNote: expect.stringContaining("по известным срокам"),
    });
    expect(report.timeline.reduce((s, t) => s + t.fact, 0)).toEqual(report.turnover);
    expect(report.timeline.reduce((s, t) => s + t.plan, 0)).toBe(32_000_000);
    expect(report.aging[1]).toEqual({ label: "8–30", amount: 22_000_000, count: 1 });
    expect(report.sections.map((s) => s.name)).toEqual(["Отклонения"]);
  });
  it("расшифровывает все этапы, документы и зачёты с текстовыми номерами", () => {
    const report = buildPaymentWorkbook({ snapshot: example(), mode: "contract", hidden: false });
    expect(report.filters).toContain("Демонстрация");
    expect(report.title).toContain("Пример");
    expect(section(report, "Этапы")[0].slice(0, 5)).toEqual([
      "demo-income-001",
      "00042",
      "stage-1",
      "ТЗ-001",
      "Этап 1",
    ]);
    expect(section(report, "Этапы")[0].slice(9, 12)).toEqual([1, 1, 0.45]);
    expect(section(report, "Акты и счета")[0][4]).toBe("00001");
    expect(section(report, "Платежи")).toHaveLength(2);
    expect(section(report, "Платежи")[0].slice(2, 5)).toEqual(["00111", "Поступление", 20_000_000]);
    expect(section(report, "Распределения").map((a) => a[8])).toEqual([8_000_000, 12_000_000, 10_000_000]);
    expect(section(report, "Просрочка")[0][7]).toBe(10);
  });
  it("показывает один платёж и только выбранную долю без упоминания других договоров", () => {
    const snapshot = sharedExample();
    const full = buildPaymentWorkbook({ snapshot, mode: "full", hidden: false, allContracts: true });
    expect(section(full, "Платежи").map((p) => p[4])).toEqual([20_000_000, 10_149_981]);
    const contracts = snapshot.contracts.slice(0, 1);
    const report = buildPaymentWorkbook({
      snapshot: { ...snapshot, contracts, totals: summarize(contracts) },
      mode: "selected",
      hidden: false,
    });
    expect(section(report, "Платежи").map((p) => p[4])).toEqual([20_000_000, 10_000_000]);
    expect(JSON.stringify(report)).not.toContain("SECRET_");
    expect(report.timeline.reduce((a, t) => a + t.fact, 0)).toBe(10_000_000);
  });
  it("скрывает конфиденциальную долю вместе с контактами, ID, произвольными полями, фильтрами и данными графиков", () => {
    const snapshot = sharedExample();
    const c = snapshot.contracts[0];
    c.record.payload.number = "SECRET_NUMBER_2";
    c.record.payload.responsible = "SECRET_MANAGER";
    c.record.payload.customer = "SECRET_PARTY_2";
    c.issues = ["SECRET_ISSUE"];
    c.lines[0].manager = "SECRET_MANAGER";
    c.lines[0].action = "SECRET_ACTION";
    c.stages[0].name = "SECRET_STAGE";
    const report = buildPaymentWorkbook({
      snapshot,
      mode: "full",
      hidden: true,
      allContracts: true,
      filters: "SECRET_FILTER",
    });
    const json = JSON.stringify(report);
    for (const word of ["SECRET_", "restricted", "demo-income-001", "Демонстрация", "bank-001", "stage-1", "10149981"])
      expect(json).not.toContain(word);
    expect(report.turnover).toBe(10_000_000);
    expect(report.timeline.reduce((a, t) => a + t.fact, 0)).toBe(10_000_000);
    expect(section(report, "Платежи").map((p) => p[4])).toEqual([20_000_000, 10_000_000]);
    expect(section(report, "Договоры")).toHaveLength(1);
  });
  it("не приписывает неподтверждённый остаток и не экспортирует пустые выборки или разные валюты", () => {
    const snapshot = example();
    snapshot.contracts[0].paidPct = null;
    snapshot.totals = summarize(snapshot.contracts);
    const report = buildPaymentWorkbook({ snapshot, mode: "full", hidden: false });
    expect(report.remaining).toBeNull();
    expect(section(report, "Договоры")[0][13]).toBeNull();
    expect(section(report, "Отклонения")[0][3]).toBeNull();
    expect(() =>
      buildPaymentWorkbook({ snapshot: { ...snapshot, contracts: [] }, mode: "selected", hidden: false }),
    ).toThrow();
    expect(() =>
      buildPaymentWorkbook({
        snapshot: { ...snapshot, totals: [...snapshot.totals, { ...snapshot.totals[0], currency: "EUR" }] },
        mode: "full",
        hidden: false,
      }),
    ).toThrow();
  });
});
