import { describe, expect, it } from "vitest";
import { calculatePayments, compatible, defaultPlan } from "./engine";
import { controlExample } from "./fixture";
import { initialFilter, matches, type Quick } from "./selection";
import { atDay } from "./store";
import { reconcilePlan } from "./terms";
import type { Operation } from "./types";

const november = "2026-11-30";
const december = "2026-12-28";

function transferred(paid = 50_000, approved = false) {
  const { records } = controlExample();
  const row = records[0];
  delete row.payload.payments;
  Object.assign(row.payload, {
    amount: 100_000, date: "2026-10-01", currency: "RUB",
    paidAmount: paid, paymentActualDate: "2026-10-12", paymentPlannedDate: "2026-11-20",
    paymentStatus: paid === 100_000 ? "Полностью оплачено" : "Частично оплачено",
  });
  const plan = row.payload.payments = defaultPlan(row);
  plan.versions[0].approved = approved;
  plan.reconciled = true;
  plan.reconciledAt = november;
  const old = plan.legacy!;
  old.asOf = november;
  const receipts: Operation[] = [];
  const read = (date = november) => calculatePayments(records, receipts, atDay(date));
  const bank = (date: string, amount: number): Operation => ({
    id: date, date, amount, payer: "Заказчик", recipient: "Исполнитель", currency: "RUB",
    confirmation: "Учебная операция", allocations: [{ id: date, contractId: row.id, amount }],
  });
  return { row, old, plan, receipts, read, bank };
}

describe("Сверка поступлений независимо от графика", () => {
  it("отделяет непроверенные поступления от замечаний к черновому графику на дату отчёта", () => {
    const { read, old } = transferred();
    const count = (date: string, ...quick: Quick[]) => {
      const { contracts } = read(date);
      return contracts.filter((c) => matches(c, { ...initialFilter, quick }, date)).length;
    };
    expect(count(november, "Есть замечания")).toBe(1);
    expect(count(november, "Без сверки поступлений")).toBe(0);
    expect(count(december, "Без сверки поступлений", "Есть замечания")).toBe(1);
    const [c] = read(december).contracts;
    const filter = { ...initialFilter, quick: ["Без сверки поступлений"] as Quick[] };
    expect(matches({ ...c, excluded: true }, filter, december)).toBe(false);
    expect(matches(c, { ...filter, currency: "BYN" }, december)).toBe(false);
    old.asOf = "";
    expect(count(november, "Без сверки поступлений")).toBe(1);
  });

  it.each([50_000, 100_000])("показывает %i без платежа, процента и фиктивной просрочки", (paid) => {
    const { read, row } = transferred(paid);
    const before = structuredClone(row);
    const { contracts: [c], totals: [total] } = read();
    expect(c).toMatchObject({ paid: paid * 100, paidKnown: true, checkedThrough: november, receiptsChecked: true,
      opening: paid * 100, turnover: 0, flows: [], paidPct: null, overdueKnown: false, action: "Утвердить график" });
    expect(c.issues).not.toContain("Поступления не сверены");
    expect(c.lines[0].action).not.toBe("Распределить поступление");
    expect(c.calculationNote).toMatch(/график/i);
    expect(compatible(c)).toMatchObject({ paidAmount: paid, paymentActualDate: "2026-10-12",
      paymentPlannedDate: "2026-11-20", paymentStatus: row.payload.paymentStatus });
    expect(total).toMatchObject({ checked: 1, calculable: 0, paid: paid * 100, turnover: 0, paidBase: 0 });
    expect(row).toEqual(before);
  });

  it("оставляет сумму, но отмечает непроверенный период и не подтверждает будущие платежи", () => {
    const { receipts, bank, read, plan } = transferred(50_000, true);
    receipts.push(bank("2026-12-05", 1_000_000));
    expect(read().contracts[0]).toMatchObject({ receiptsChecked: true, paid: 5_000_000, paidPct: 50, turnover: 0 });
    const later = read("2026-12-05").contracts[0];
    expect(later).toMatchObject({ paid: 6_000_000, turnover: 1_000_000, receiptsChecked: false, checkedThrough: november,
      paidKnown: true, paidPct: null, overdueKnown: false });
    expect(read(december).contracts[0].reconciliationStatus).toMatch(/30.11.2026.*01.12.2026.*28.12.2026/);
    expect(read(december).totals[0]).toMatchObject({ count: 1, checked: 0, paid: 6_000_000 });
    expect(plan.reconciledAt).toBe(november);
    expect(read().totals[0]).toMatchObject({ checked: 1, paid: 5_000_000, turnover: 0 });
  });

  it("не добавляет неподтверждённую переплату к переплате по сверенным договорам", () => {
    const first = transferred(110_000, true);
    const second = transferred(120_000, true);
    second.row.id = "unverified";
    second.plan.reconciled = false;
    const { totals: [total] } = calculatePayments([first.row, second.row], [], atDay(november));
    expect(total).toMatchObject({ count: 2, checked: 1, calculable: 1, excess: 1_000_000, paid: 23_000_000 });
  });

  it("повторная сверка не меняет состояние ноябрьского среза и не придумывает пропущенные проверки", () => {
    const { row, plan, read, receipts, bank } = transferred();
    receipts.push(bank("2026-12-05", 1_000_000));
    const later = reconcilePlan(plan, november, true, december);
    row.payload.payments = JSON.parse(JSON.stringify(reconcilePlan(later, november, true, december)));
    expect(row.payload.payments!.priorReconciliations).toEqual([november]);
    expect(read().contracts[0]).toMatchObject({ paid: 5_000_000, receiptsChecked: true, checkedThrough: november });
    expect(read("2026-12-05").contracts[0]).toMatchObject({ paid: 6_000_000, receiptsChecked: false, checkedThrough: november });
    expect(read(december).contracts[0]).toMatchObject({ paid: 6_000_000, receiptsChecked: true, checkedThrough: december });
    expect(reconcilePlan(later, "2026-11-29", true, december).priorReconciliations).toBeUndefined();
    expect(reconcilePlan(later, november, false, december).priorReconciliations).toBeUndefined();
  });

  it("не объявляет проверенными недатированное сальдо, неверную валюту и противоречивый журнал", () => {
    const { old, read, plan, receipts, bank } = transferred();
    for (const asOf of [undefined, "", "2026-10-01", "2026-11-31", "2026-12-01"]) {
      old.asOf = asOf;
      expect(read().contracts[0]).toMatchObject({ paid: 0, receiptsChecked: false, paidKnown: false });
    }
    old.asOf = november;
    plan.reconciledAt = "";
    expect(read().totals[0].checked).toBe(0);
    plan.reconciledAt = november;
    plan.reconciled = false;
    expect(read().totals[0].checked).toBe(0);
    plan.reconciled = true;
    receipts.push(bank(november, 10000));
    expect(read().contracts[0]).toMatchObject({ paid: 5_000_000, turnover: 0, receiptsChecked: false });
    receipts[0].currency = "EUR";
    expect(read().totals[0].checked).toBe(0);
  });

  it("сохраняет статус полной оплаты после возврата последующего поступления в черновике", () => {
    const { read, receipts, bank, plan } = transferred(100_000);
    receipts.push(bank("2026-12-05", 1_000_000), { ...bank("2026-12-06", 1_000_000), refundOf: "2026-12-05" });
    expect(compatible(read("2026-12-05").contracts[0])).toMatchObject({
      paidAmount: 110_000, paymentStatus: "Полностью оплачено",
    });
    plan.reconciledAt = december;
    const result = read(december).contracts[0];
    expect(result).toMatchObject({ paid: 10_000_000, paidPct: null, turnover: 0 });
    expect(compatible(result)).toMatchObject({ paidAmount: 100_000, paymentStatus: "Полностью оплачено" });
  });

  it("распределяет по двум этапам без операции, оборота и вымышленной даты аванса", () => {
    const { read, old, plan } = transferred(50_000, true);
    const terms = plan.versions[0];
    terms.stages = ["a","b"].map((id) => ({ id, name: id, amount: 5_000_000, progress: [] }));
    terms.lines = terms.stages.map((s, i) => ({
      id: s.id, kind: i ? "Расчёт" : "Аванс", amount: s.amount, parts: [{stageId: s.id, amount: s.amount}],
      due: "2026-11-20", changes: [],
    }));
    expect(read().contracts[0]).toMatchObject({ action: "Распределить входящее сальдо", overdueKnown: false });
    old.allocations = [{ stageId: "a", lineId: "a", amount: 3_000_000 }, { stageId: "b", lineId: "b", amount: 2_000_000 }];
    const c = read().contracts[0];
    expect(c).toMatchObject({ paid: 5_000_000, unallocated: 0, openingUnallocated: 0, turnover: 0,
      flows: [], remaining: 5_000_000, overdue: 5_000_000, overdueKnown: true });
    expect(c.stages.map(s => [s.paid, s.overdue])).toEqual([[3_000_000, 2_000_000], [2_000_000, 3_000_000]]);
    expect(c.lastPayment).toBeUndefined();
    old.allocations = [{ stageId: "a", lineId: "a", amount: 5_000_000 }];
    terms.lines[1].rule = { events: ["advance"], days: 1, working: false, includeFirst: false, roll: "none" };
    expect(read().contracts[0].lines[1].due).toBeUndefined();
    old.allocations[0].stageId = "removed";
    expect(read().contracts[0]).toMatchObject({ paid: 5_000_000, openingUnallocated: 5_000_000, overdueKnown: false });
  });
});
