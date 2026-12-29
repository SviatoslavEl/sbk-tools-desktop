import { describe, expect, it } from "vitest";
import { addDays, daysBetween, isWorkingDay, todayIso } from "./calendar";
import {
  calculatePayments,
  compatible,
  defaultPlan,
  originalLines,
  summarize,
  validateOperations,
  validatePlan,
} from "./engine";
import { controlExample } from "./fixture";
import { equalParts, formatMoney, parseMoney, weightedParts } from "./money";
import { buildSchedule, resolveDue } from "./schedule";
import { aging, series } from "./series";
import type { ContractRecord, Operation, PaymentPlan, Rule } from "./types";

const rule: Rule = { events: ["acceptance"], working: true, days: 1, includeFirst: false, roll: "none" };

function data() {
  const { records, operations, query } = controlExample();
  const r = records[0],
    p = r.payload.payments!,
    v = p.versions[0];
  const snapshot = (date = query.date) => calculatePayments(records, operations, { ...query, date });
  const read = (date?: string) => snapshot(date).contracts[0];
  function pay(amount: number, date = "2026-12-25", stage = "stage-1", line = "final-1"): Operation {
    const id = "op-" + operations.length;
    return {
      id,
      amount,
      date,
      payer: "demo-customer",
      recipient: "demo-performer",
      currency: "RUB",
      confirmation: "Банк",
      allocations: [
        { id: "allocation-" + id, contractId: r.id, stageId: stage || undefined, lineId: line || undefined, amount },
      ],
    };
  }
  return { r, p, v, read, records, operations, snapshot, pay };
}

describe("Приёмочный пример 25.12.2026", () => {
  it("независимые показатели, оборот декабря, сроки, подтверждённая и неизвестная даты", () => {
    const { snapshot, read, p, operations, records } = data();
    expect(validatePlan(p)).toEqual([]);
    expect(validateOperations(operations, records)).toEqual([]);
    const c = read();
    expect(c).toMatchObject({
      base: 100_000_000,
      performed: 70_000_000,
      accepted: 40_000_000,
      paid: 30_000_000,
      remaining: 70_000_000,
      progressPct: 70,
      acceptedPct: 40,
      paidPct: 30,
      turnover: 10_000_000,
      upcoming: 0,
      overdue: 22_000_000,
      firstOverdue: "2026-12-15",
      unallocated: 0,
    });
    expect(c.stages[0]).toMatchObject({
      percent: 100,
      accepted: 40_000_000,
      paid: 18_000_000,
      remaining: 22_000_000,
      overdue: 22_000_000,
    });
    expect(c.stages[1]).toMatchObject({
      percent: 50,
      accepted: 0,
      paid: 12_000_000,
      remaining: 48_000_000,
      overdue: 0,
    });
    expect(c.lines[1]).toMatchObject({
      status: "Просрочено",
      remaining: 22_000_000,
      daysLate: 10,
      overdue: 22_000_000,
    });
    expect(c.lines[2]).toMatchObject({ status: "Уточнить срок", remaining: 48_000_000, overdue: 0 });
    expect(c.lines[2].due).toBeUndefined();
    expect(aging(snapshot())[1]).toMatchObject({ count: 1, amount: 22_000_000 });
    expect(series(snapshot(), false, true)[0]).toMatchObject({ plan: 32_000_000, fact: 10_000_000, forecast: 0 });
    expect(snapshot().totals[0]).toMatchObject({
      count: 1,
      checked: 1,
      remaining: 70_000_000,
      progressPct: 70,
      acceptedPct: 40,
      paidPct: 30,
    });
    expect(compatible(c)).toMatchObject({
      paidAmount: 300_000,
      paymentActualDate: "2026-12-10",
      paymentPlannedDate: "2026-12-15",
      paymentStatus: "Просрочено",
    });
  });

  it("в день срока просрочки нет, декабрьский платёж гасит долг только на свою дату", () => {
    const { read, operations, pay } = data();
    const before = read();
    expect(read("2026-12-15")).toMatchObject({ overdue: 0, upcoming: 22_000_000 });
    expect(read("2026-12-15").lines[1].status).toBe("Срок сегодня");
    operations.push(pay(22_000_000, "2026-12-26"));
    expect(read()).toEqual(before);
    expect(read("2026-12-26")).toMatchObject({ overdue: 0, remaining: 48_000_000, paidPct: 52, turnover: 32_000_000 });
  });

  it("перенос по обещанию меняет прогноз, договорный срок меняется только по допсоглашению", () => {
    const { v, read, snapshot } = data();
    const l = v.lines[1];
    l.changes.push({ id: "promise", date: "2026-12-19", due: "2026-12-29", promise: true, basis: "Письмо" });
    expect(read().lines[1]).toMatchObject({ daysLate: 10, forecast: "2026-12-29", due: "2026-12-15" });
    expect(series(snapshot(), false, true)[0].forecast).toBe(22_000_000);
    l.changes.push({ id: "amendment", date: "2026-12-24", due: "2027-01-02", promise: false, basis: "ДС1" });
    expect(read().lines[1]).toMatchObject({ daysLate: 0, due: "2027-01-02", original: "2026-12-15" });
    expect(read("2026-12-23").overdue).toBe(22_000_000);
    expect(series(snapshot(), true, true)[0].plan).toBe(0);
    expect(series(snapshot(), false, true)[0].plan).toBe(32_000_000);
  });

  it("сегодня и +29 включаются, +30 уже за границей, прогноз не подменяет план", () => {
    const { read, v } = data();
    for (const [days, expected] of [
      [0, 22],
      [29, 22],
      [30, 0],
    ]) {
      v.lines[1].due = addDays("2026-12-25", days);
      v.lines[2].forecast = "2026-12-27";
      expect(read().upcoming).toBe(expected * 1_000_000);
    }
  });

  it("чтение и экспортируемые данные не меняют договоры и журнал", () => {
    const { records, operations, snapshot } = data();
    const original = structuredClone({ records, operations });
    summarize(snapshot().contracts);
    series(snapshot());
    aging(snapshot());
    expect({ records, operations }).toEqual(original);
  });
});

describe("События, документы и готовность", () => {
  it("аванс 50% не означает начало работ, завершение не подтверждает приёмку", () => {
    const { p, v, operations, pay, read } = data();
    p.documents = [];
    v.stages.forEach((s) => (s.progress[0].percent = 0));
    operations.splice(0, operations.length, pay(50_000_000, "2026-11-25", "", ""));
    expect(read()).toMatchObject({ progressPct: 0, acceptedPct: 0, paidPct: 50 });
    v.stages.forEach((s) => (s.progress[0].percent = 100));
    expect(read()).toMatchObject({ progressPct: 100, acceptedPct: 0, paidPct: 50 });
  });
  it("подписанный акт на два этапа, повторное УПД, счёт и новая редакция учитываются независимо", () => {
    const { p, v, operations, read } = data();
    operations.length = 0;
    const act = p.documents[0];
    act.amount = v.amount;
    act.parts = v.stages.map((s) => ({ stageId: s.id, amount: s.amount }));
    act.lineIds = ["final-1", "final-2"];
    p.documents.push({ ...act, id: "upd", kind: "УПД", billed: true });
    expect(read()).toMatchObject({ acceptedPct: 100, paidPct: 0, billed: 100_000_000 });
    expect(read().lines[2].due).toBe("2026-12-18");
    p.documents.push({
      ...act,
      id: "correction",
      corrects: act.id,
      date: "2026-12-22",
      accepted: "2026-12-23",
      sent: undefined,
      signed: undefined,
      parts: [{ stageId: "stage-1", amount: 25_000_000 }],
    });
    expect(read("2026-12-22").acceptedPct).toBe(100);
    expect(read().acceptedPct).toBe(25);
    expect(validatePlan(p)).toEqual([]);
  });
  it("подпись исполнителя не подтверждает приёмку, нужен последний из событий", () => {
    const { p, v, read } = data();
    const final = v.lines[2];
    final.rule = { ...rule, events: ["acceptance", "invoice", "received"] };
    const doc = {
      ...p.documents[0],
      kind: "УПД" as const,
      id: "upd",
      acceptanceId: "delivery-2",
      accepted: undefined,
      parts: final.parts,
      lineIds: [final.id],
    };
    p.documents.push(doc);
    expect(read().action).toContain("Уточнить оплату");
    expect(read().lines[2].action).toContain("подпись");
    expect(read().lines[2].due).toBeUndefined();
    p.documents[1].accepted = "2026-12-12";
    p.documents.push({
      ...doc,
      id: "invoice",
      kind: "Счёт",
      date: "2026-12-14",
      amount: final.amount,
      received: "2026-12-18",
    });
    expect(read("2026-12-17").lines[2].due).toBeUndefined();
    expect(read().lines[2]).toMatchObject({ due: "2026-12-21", daysLate: 4 });
    expect(read().lines[2].explanation).toContain("2026-12-18");
  });
  it("поступление аванса считается по факту, требование выставления счёта привязано к событию", () => {
    const { v, read, p } = data();
    const l = v.lines[2];
    l.rule = { ...rule, events: ["contract", "advance"], working: false };
    expect(read("2026-11-24").lines[2].due).toBeUndefined();
    expect(read().lines[2].due).toBe("2026-11-26");
    l.rule = rule;
    l.invoiceRequired = true;
    expect(read().lines[2].toBill).toBe(0);
    p.documents.push({
      ...p.documents[0],
      id: "act2",
      acceptanceId: "a2",
      parts: l.parts,
      amount: l.amount,
      lineIds: [l.id],
    });
    expect(read().lines[2].toBill).toBe(48_000_000);
  });
  it("ручные веса по трудоёмкости не изменяют стоимость фактических работ", () => {
    const { v, p, read } = data();
    v.stages[0].weight = 70;
    v.stages[1].weight = 30;
    expect(read()).toMatchObject({ progressPct: 85, performed: 70_000_000 });
    v.stages[1].progress[0].tasks = [
      { name: "A", weight: 1, done: true },
      { name: "B", weight: 3, done: false },
    ];
    expect(read()).toMatchObject({ progressPct: 77.5, performed: 55_000_000 });
    v.stages[1].weight = 50;
    expect(validatePlan(p).join(" ")).toContain("весов");
  });
  it("прогресс с историей по дате и объяснением отката", () => {
    const { v, p, read } = data();
    const newItem = { id: "p3", date: "2026-12-24", previous: 50, percent: 20, reason: "" };
    v.stages[1].progress.push(newItem);
    expect(validatePlan(p).join(" ")).toContain("причин");
    newItem.reason = "Уточнение объёма";
    expect(validatePlan(p)).toEqual([]);
    expect(read("2026-12-23").progressPct).toBe(70);
    expect(read().progressPct).toBe(52);
  });
});

describe("Деньги и календарь", () => {
  it("разделители, точность до копейки, без молчаливого округления", () => {
    for (const text of ["3 303 641,66", "3\u00a0303\u202f641.66", "3303641.66", "3303641,66 ₽"])
      expect(parseMoney(text)).toBe(330364166);
    expect(parseMoney("3.154")).toBeNull();
    expect(parseMoney("-0,10")).toBe(-10);
    expect(parseMoney(formatMoney(330364166))).toBe(330364166);
    expect(equalParts(330364166, 2)).toEqual([165182083, 165182083]);
    expect(equalParts(134000000, 4)).toEqual([33500000, 33500000, 33500000, 33500000]);
    expect(equalParts(10000, 3)).toEqual([3333, 3333, 3334]);
    expect(weightedParts(100, [2, 3])).toEqual([40, 60]);
  });
  it.each([
    [2024, 248],
    [2025, 247],
    [2026, 247],
    [2027, 247],
  ])("производственный календарь %i", (year, work) => {
    let count = 0;
    for (let d = year + "-01-01"; d < year + 1 + "-01-01"; d = addDays(d, 1)) if (isWorkingDay(d)) count++;
    expect(count).toBe(work);
  });
  it("перенос субботы и январские праздники, неизвестный календарь вместо выдуманного срока", () => {
    expect(isWorkingDay("2025-11-01")).toBe(true);
    expect(isWorkingDay("2027-02-20")).toBe(true);
    expect(resolveDue(rule, { acceptance: "2026-12-30" }).due).toBe("2027-01-11");
    expect(resolveDue({ ...rule, includeFirst: true }, { acceptance: "2026-12-25" }).due).toBe("2026-12-25");
    expect(resolveDue({ ...rule, includeFirst: true }, { acceptance: "2026-12-27" }).due).toBe("2026-12-28");
    expect(resolveDue({ ...rule, roll: "next", working: false }, { acceptance: "2026-12-25" }).due).toBe("2026-12-28");
    expect(resolveDue({ ...rule, roll: "previous", working: false }, { acceptance: "2026-12-25" }).due).toBe(
      "2026-12-25",
    );
    expect(resolveDue(rule, { acceptance: "2028-01-11" }).due).toBeUndefined();
    expect(resolveDue(rule, { acceptance: "2028-01-11" }, { 2028: { off: [], work: [] } }).due).toBe("2028-01-12");
    expect(daysBetween("2026-03-08", "2026-03-10")).toBe(2);
    expect(todayIso("Europe/Moscow", new Date("2026-01-01T22:00:00Z"))).toBe("2026-01-02");
  });
  it("графики ровно распределяют цену между авансом, этапами, месяцами и удержанием", () => {
    const { v, p } = data();
    expect(buildSchedule(v, "after").map((l) => l.amount)).toEqual([40_000_000, 60_000_000]);
    expect(buildSchedule(v, "half").map((l) => l.amount)).toEqual([50_000_000, 20_000_000, 30_000_000]);
    const staged = buildSchedule(v, "advance", { advance: 20_000_000 });
    expect(staged.map((l) => l.amount)).toEqual([20_000_000, 32_000_000, 48_000_000]);
    expect(staged[0].parts.map((p) => p.amount)).toEqual([8_000_000, 12_000_000]);
    const monthly = buildSchedule(v, "monthly", {
      months: 3,
      firstDate: "2026-01-31",
      retention: 1_000_001,
      retentionDate: "2027-10-10",
    });
    expect(monthly.map((l) => l.due)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2027-10-10"]);
    expect(monthly[3].kind).toBe("Удержание");
    expect(validatePlan({ ...p, documents: [], versions: [{ ...v, lines: monthly }] })).toEqual([]);
  });
});

describe("Распределения, исправления, сверка", () => {
  const part = (op: Operation, contractId: string, cents: number, i: number) => ({
    ...op.allocations[0],
    id: "part-" + i,
    contractId,
    amount: cents,
  });
  it("деньги без договора остаются в журнале, не увеличивая процент договора", () => {
    const { pay, operations, snapshot, read } = data();
    operations.push({ ...pay(22_000_000), allocations: [] });
    expect(snapshot().operations).toHaveLength(3);
    expect(read()).toMatchObject({ paidPct: 30, turnover: 10_000_000, overdue: 22_000_000 });
    operations.push({ ...pay(22_000_000), confirmation: "" });
    expect(read().paidPct).toBe(30);
  });
  it("нераспределённая часть входит в договор один раз и требует сверки просрочки", () => {
    const { pay, operations, read } = data();
    const op = pay(23_000_000, "2026-12-24", "", "");
    op.allocations[0].amount = 22_000_000;
    operations.push(op);
    expect(read()).toMatchObject({
      paid: 52_000_000,
      unallocated: 22_000_000,
      remaining: 48_000_000,
      open: 70_000_000,
      overdue: 0,
      needsReview: true,
    });
    expect(read().lines[1].status).toBe("Требует распределения");
    expect(read().stages[0].paid).toBe(18_000_000);
    op.history = [{ date: "2026-12-26", reason: "Уточнили назначение", allocations: op.allocations }];
    op.allocations = [{ ...op.allocations[0], stageId: "stage-1", lineId: "final-1" }];
    expect(read().unallocated).toBe(22_000_000);
    expect(read("2026-12-26")).toMatchObject({ unallocated: 0, remaining: 48_000_000, open: 48_000_000, overdue: 0 });
    expect(read("2026-12-26").stages[0].paid).toBe(40_000_000);
  });
  it("изменение назначения не переписывает прошлые распределения и не размножает операцию", () => {
    const { pay, operations, records, snapshot, r } = data();
    const other = structuredClone(r);
    other.id = "other";
    records.push(other);
    const op = pay(15_000_000);
    op.history = [{ date: "2026-12-26", reason: "Распределение", allocations: [part(op, r.id, 15_000_000, 1)] }];
    op.allocations = [part(op, r.id, 8_000_000, 1), part(op, other.id, 7_000_000, 2)];
    operations.push(op);
    expect(snapshot().contracts.map((c) => c.paid)).toEqual([45_000_000, 0]);
    const split = snapshot("2026-12-26");
    expect(split.contracts.map((c) => c.paid)).toEqual([38_000_000, 7_000_000]);
    expect(split.totals[0]).toMatchObject({ turnover: 25_000_000, paid: 45_000_000, base: 200_000_000, paidPct: 22.5 });
    expect(split.operations).toHaveLength(3);
    expect(validateOperations(operations, records)).toEqual([]);
    other.payload.customerCompanyId = "customer-2";
    expect(validateOperations(operations, records).join(" ")).toContain("одного плательщика");
  });
  it("переплата, частичный возврат и отклонение повторного возврата сверх доступной доли", () => {
    const { pay, operations, read, records } = data();
    const over = pay(75_000_000);
    operations.push(over);
    expect(read()).toMatchObject({ paidPct: 105, remaining: 0, excess: 5_000_000 });
    const refund = { ...pay(5_000_000, "2026-12-26"), refundOf: over.id, reason: "Излишек" };
    operations.push(refund);
    expect(validateOperations(operations, records)).toEqual([]);
    expect(read()).toMatchObject({ paidPct: 105 });
    expect(read("2026-12-26")).toMatchObject({ paidPct: 100, remaining: 0, excess: 0, turnover: 80_000_000 });
    operations.push({ ...pay(71_000_000, "2026-12-27"), refundOf: over.id, reason: "Повтор" });
    expect(validateOperations(operations, records).join(" ")).toContain("Возврат превышает");
  });
  it("внешний ID уникален для пары источник и счёт, одинаковые суммы допустимы", () => {
    const { pay, operations, records } = data();
    const a = { ...pay(1000), source: "CSV", externalId: "A", account: "0001" };
    operations.push(a);
    const b = { ...pay(1000), source: "CSV", externalId: "B", account: "0001" };
    operations.push(b);
    expect(validateOperations(operations, records)).toEqual([]);
    b.externalId = "A";
    expect(validateOperations(operations, records).join(" ")).toContain("внешний ID");
    b.account = "0002";
    expect(validateOperations(operations, records)).toEqual([]);
    b.allocations[0].amount++;
    expect(validateOperations(operations, records).join(" ")).toContain("превышает");
  });
  it("сверка старой карточки не создаёт платежи и даты, сальдо не становится оборотом", () => {
    const { r, operations, read } = data();
    delete r.payload.payments;
    const before = structuredClone(r);
    const journal = operations.splice(0);
    const virtual = defaultPlan(r);
    expect(virtual.legacy).toMatchObject({
      paidAmount: 30_000_000,
      paymentActualDate: "2026-12-10",
      paymentStatus: "Частично оплачено",
    });
    expect(virtual.legacy?.asOf).toBeUndefined();
    expect(virtual.versions[0].approved).toBe(false);
    expect(read()).toMatchObject({ paid: 0, paidPct: null, overdue: 0, turnover: 0, needsReview: true });
    expect(read().lastPayment).toBeUndefined();
    expect(defaultPlan(r)).toEqual(virtual);
    expect(r).toEqual(before);
    r.payload.payments = virtual;
    virtual.reconciled = true;
    virtual.legacy!.asOf = "2026-12-11";
    expect(read().receiptsChecked).toBe(false);
    virtual.reconciledAt = "2026-12-25";
    expect(read()).toMatchObject({ paid: 30_000_000, receiptsChecked: true, paidPct: null, base: 0 });
    virtual.versions[0].approved = true;
    expect(read("2026-12-10").paidPct).toBeNull();
    expect(read()).toMatchObject({ paid: 30_000_000, paidPct: 30, turnover: 0, unallocated: 30_000_000 });
    operations.push(...journal);
    expect(read()).toMatchObject({ paid: 30_000_000, turnover: 0, paidPct: null });
    journal.forEach((o) => {
      o.replacesOpening = true;
    });
    expect(read()).toMatchObject({ paid: 30_000_000, turnover: 10_000_000, paidPct: 30 });
    expect(virtual.legacy?.paidAmount).toBe(30_000_000);
  });
});

describe("Версии, валюта и охват", () => {
  function clone(r: ContractRecord, id: string) {
    const copy = structuredClone(r);
    copy.id = id;
    return copy;
  }
  it("допсоглашение меняет только будущую цену, черновик не меняет срез", () => {
    const { p, v, read } = data();
    const next = structuredClone(v);
    next.date = "2026-12-26";
    next.id = "v2";
    next.amount = 120_000_000;
    next.basis = "ДС-1";
    next.stages[1].amount += 20_000_000;
    next.lines[2].amount += 20_000_000;
    next.lines[2].parts[0].amount += 20_000_000;
    next.approved = false;
    p.versions.push(next);
    expect(read("2026-12-27").base).toBe(100_000_000);
    next.approved = true;
    expect(validatePlan(p)).toEqual([]);
    expect(read("2026-12-26")).toMatchObject({ base: 120_000_000, paidPct: 25, remaining: 90_000_000 });
    expect(read().base).toBe(100_000_000);
    next.stages[0].amount++;
    expect(validatePlan(p).join(" ")).toContain("копейки");
  });
  it("цена нашей части требует явного утверждения, старая нулевая доля не обнуляет договор", () => {
    const { r, read } = data();
    delete r.payload.payments;
    r.payload.ourShareAmount = 0;
    expect(read().terms).toMatchObject({ amount: 100_000_000, approved: false });
    r.payload.paidAmount = 0;
    expect(read().base).toBe(100_000_000);
    r.payload.ourShareAmount = 100_000;
    expect(read().terms).toMatchObject({ approved: false, amount: 10_000_000 });
    expect(read()).toMatchObject({ base: 0, paidPct: null, progressPct: null, acceptedPct: null });
    r.payload.ourShareAmount = 0;
    r.payload.amount = 0;
    expect(read()).toMatchObject({ base: 0, paidPct: null, progressPct: null, acceptedPct: null });
  });
  it("рамка с двумя ТЗ без склейки номеров и без двойного счёта", () => {
    const { r, p, records, snapshot } = data();
    const a = clone(r, "a"),
      b = clone(r, "b");
    records.push(a, b);
    expect(snapshot().totals[0]).toMatchObject({ base: 300_000_000, count: 3 });
    a.payload.payments!.parentId = b.payload.payments!.parentId = r.id;
    p.limit = 500_000_000;
    p.groupBy = "children";
    expect(snapshot().contracts[0]).toMatchObject({ excluded: true, groupTotal: 200_000_000 });
    expect(snapshot().totals[0]).toMatchObject({ base: 200_000_000, count: 2 });
    p.groupBy = "parent";
    expect(snapshot().totals[0]).toMatchObject({ base: 100_000_000, count: 1 });
  });
  it("отдельные валюты и архивный договор", () => {
    const { r, records, snapshot } = data();
    const eur = clone(r, "eur"),
      archived = clone(r, "archived");
    eur.payload.currency = eur.payload.payments!.versions[0].currency = "EUR";
    archived.archived = true;
    records.push(eur, archived);
    expect(snapshot().totals.map((t) => [t.currency, t.base, t.paid])).toEqual([
      ["RUB", 100_000_000, 30_000_000],
      ["EUR", 100_000_000, 0],
    ]);
    expect(snapshot().contracts[2].excluded).toBe(true);
  });
  it("проценты портфеля взвешены по базам, неопределённые показатели исключены", () => {
    const { r, records, snapshot } = data();
    const other = clone(r, "smaller"),
      unknown = clone(r, "unknown");
    const plan: PaymentPlan = other.payload.payments!;
    const t = plan.versions[0];
    t.amount = 50_000_000;
    t.stages.forEach((s) => {
      s.amount /= 2;
      s.progress[0].percent = 100;
    });
    t.lines = buildSchedule(t, "after");
    plan.documents = [];
    delete unknown.payload.payments;
    records.push(other, unknown);
    // An opening amount with no saved schedule still needs explicit approval.
    expect(snapshot().totals[0]).toMatchObject({ base: 150_000_000, checked: 2, paidPct: 20 });
    unknown.payload.paidAmount = 0;
    expect(snapshot().totals[0]).toMatchObject({
      base: 250_000_000,
      count: 3,
      checked: 2,
      paidBase: 150_000_000,
      progressBase: 150_000_000,
      progressPct: 80,
      paidPct: 20,
    });
  });
});

describe("Проверки неполных назначений и событий на границах периода", () => {
  it("первая часть аванса не запускает расчёт срока за весь аванс", () => {
    const { v, operations, pay, read } = data();
    const [advance, , final] = v.lines;
    const source = operations[0];
    source.allocations.pop();
    source.amount = source.allocations[0].amount;
    final.rule = { ...rule, events: ["advance"], working: false };
    expect(read().lines[2].due).toBeUndefined();
    operations.push(pay(12_000_000, "2026-12-01", "stage-2", advance.id));
    expect(read().lines[2].due).toBe("2026-12-02");
  });

  it("частичная приёмка и два счёта не делают просроченной всю строку до завершения условий", () => {
    const { p, v, read } = data();
    const line = v.lines[2];
    line.invoiceRequired = true;
    line.rule = { ...rule, events: ["acceptance", "invoice", "received"], working: false };
    const part = {
      id: "a2",
      number: "1",
      kind: "Акт" as const,
      date: "2026-12-01",
      amount: line.amount,
      parts: [{ stageId: "stage-2", amount: 8_000_000 }],
      lineIds: [line.id],
      signed: "2026-12-03",
      accepted: "2026-12-04",
    };
    p.documents.push(part);
    expect(read("2026-12-03").lines[2].action).toContain("подпись");
    expect(read().lines[2]).toMatchObject({ toBill: 8_000_000, overdue: 0, due: undefined });
    const second = {
      ...part,
      id: "a3",
      number: "2",
      accepted: "2026-12-09",
      parts: [{ stageId: "stage-2", amount: 40_000_000 }],
    };
    p.documents.push(second);
    p.documents.push({
      ...part,
      id: "i2",
      kind: "Счёт",
      accepted: undefined,
      received: "2026-12-21",
      amount: 8_000_000,
    });
    expect(read().lines[2]).toMatchObject({ toBill: 40_000_000, billed: 8_000_000, overdue: 0, due: undefined });
    p.documents.push({
      ...second,
      id: "i3",
      kind: "Счёт",
      accepted: undefined,
      received: "2026-12-19",
      amount: 40_000_000,
    });
    expect(read("2026-12-20").lines[2]).toMatchObject({ toBill: 0, overdue: 0, due: undefined });
    expect(read().lines[2]).toMatchObject({ toBill: 0, overdue: 48_000_000, due: "2026-12-22" });
    expect(validatePlan(p)).toEqual([]);
  });

  it("сумма одного счёта по этапу не закрывает второй этап той же строки", () => {
    const { v, p, read } = data();
    const first = v.lines[0];
    first.rule = { ...rule, events: ["invoice"] };
    first.invoiceRequired = true;
    const invoice = {
      id: "one",
      kind: "Счёт" as const,
      number: "12",
      date: "2026-11-25",
      lineIds: [first.id],
      parts: [{ ...first.parts[0] }],
      amount: first.parts[0].amount,
    };
    p.documents.push(invoice, { ...invoice, id: "two" });
    expect(read().lines[0]).toMatchObject({ billed: 8_000_000, toBill: 12_000_000, due: undefined });
    p.documents.push({ ...invoice, id: "three", parts: [first.parts[1]], amount: first.parts[1].amount });
    expect(read().lines[0]).toMatchObject({ billed: 20_000_000, toBill: 0, due: "2026-11-26" });
  });

  it("первоначальный план по событию сохраняет дату при переносе обязательства", () => {
    const { p, v, read } = data();
    const line = v.lines[2];
    line.rule = rule;
    p.documents.push({
      id: "a2",
      number: "1",
      kind: "Акт",
      date: "2026-12-14",
      amount: line.amount,
      parts: line.parts,
      lineIds: [line.id],
      accepted: "2026-12-15",
    });
    line.changes = [{ id: "change", date: "2026-12-17", basis: "ДС", promise: false, due: "2027-01-20" }];
    expect(originalLines(read("2026-12-14"), "2026-12-14")[2].due).toBeUndefined();
    expect(originalLines(read(), "2026-12-25")[2].due).toBe("2026-12-16");
    expect(read().lines[2].due).toBe("2027-01-20");
  });

  it("переплата по одной строке не создаёт отрицательную чистую задолженность или ложную просрочку", () => {
    const { operations, pay, read } = data();
    operations.push(pay(75_000_000, "2026-12-12", "stage-2", "final-2"));
    expect(read()).toMatchObject({ remaining: 0, excess: 5_000_000, overdue: 0, open: 22_000_000 });
    expect(read().lines[1].status).toBe("Требует распределения");
  });

  it("замена графика сохраняет оплату этапа и требует сопоставить новую строку", () => {
    const { p, v, read } = data();
    const next = structuredClone(v);
    next.date = "2026-12-20";
    next.id = "v2";
    next.lines[1].id = "replacement";
    p.versions.push(next);
    expect(read("2026-12-19").lines[1]).toMatchObject({ paid: 10_000_000, overdue: 22_000_000 });
    expect(read().lines[1]).toMatchObject({ paid: 0, overdue: 0, status: "Требует распределения" });
    expect(read().stages[0].paid).toBe(18_000_000);
  });

  it("не допускается возврат по назначению, появившемуся в более поздней версии", () => {
    const { operations, pay, records } = data();
    const op = operations[1];
    op.history = [{ date: "2026-12-23", allocations: [], reason: "Сверка" }];
    operations.push({ ...pay(1000, "2026-12-22"), refundOf: op.id, reason: "Излишек" });
    expect(validateOperations(operations, records).join(" ")).toContain("Возврат превышает");
    operations[2].date = "2026-12-23";
    expect(validateOperations(operations, records)).toEqual([]);
  });

  it("нельзя заместить больше суммы подтверждённого начального сальдо", () => {
    const { p, operations, records, read } = data();
    p.legacy = defaultPlan(records[0]).legacy;
    p.legacy!.asOf = "2026-12-15";
    operations.forEach((o) => {
      o.replacesOpening = true;
    });
    expect(validateOperations(operations, records)).toEqual([]);
    p.legacy!.paidAmount--;
    expect(validateOperations(operations, records).join(" ")).toContain("сальдо");
    expect(read().paidPct).toBeNull();
  });
});
