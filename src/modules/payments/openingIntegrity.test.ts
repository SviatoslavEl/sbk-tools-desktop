import { describe, expect, it } from "vitest";
import { calculatePayments, defaultPlan, validateOperations, validatePlan } from "./engine";
import { controlExample } from "./fixture";
import { headerMapping, importChange, previewStatement } from "./importPayments";
import { openingBudget, openingFits } from "./invariants";
import { arrangeChange } from "./PaymentDialog";
import { atDay, prepareChange } from "./store";
import type { Change, Ledger, Operation, PaymentPlan } from "./types";

const cutoff = "2026-11-30";
const today = "2026-12-28";

function transferred(paid = 50_000, approved = false) {
  const { records } = controlExample();
  const row = records[0];
  delete row.payload.payments;
  Object.assign(row.payload, {
    amount: 100_000,
    currency: "RUB",
    date: "2026-09-10",
    paidAmount: paid,
    paymentStatus: paid === 100_000 ? "Полностью оплачено" : "Частично оплачено",
    paymentActualDate: "2026-10-12",
  });
  const plan = defaultPlan(row);
  plan.versions[0].approved = approved;
  plan.legacy!.asOf = cutoff;
  plan.reconciled = true;
  plan.reconciledAt = cutoff;
  row.payload.payments = plan;
  const ledger: Ledger = { operations: [], audit: [], revision: 1 };
  const summary = (date: string) => calculatePayments(records, ledger.operations, atDay(date));
  const request = (change: Change) => prepareChange("/qa", records, ledger, change, today);
  const reconcile = (next: PaymentPlan) => request({ action: "Сверка", plans: { [row.id]: next } });
  const payment = (id: string, date: string, amount: number): Operation => ({
    id,
    date,
    amount,
    currency: "RUB",
    payer: row.payload.customerCompanyId!,
    recipient: row.payload.performingLegalEntityId!,
    confirmation: "Учебная выписка",
    allocations: [{ id: id + "-part", contractId: row.id, amount }],
  });
  const statement = (amount: string, mode: "balances" | "receipts", date = cutoff) => {
    const header = ["Дата", "Сумма", "ID договора", "Внешний ID"];
    return previewStatement({
      header: 0,
      rows: [header, [date, amount, row.id, "entry-1"]],
      mapping: headerMapping(header).mapping,
      source: "Учебная выписка",
      account: "01",
      snapshot: summary(today),
      ledger,
      inns: {},
      replace: new Set([1]),
      mode,
    });
  };
  const save = (req: ReturnType<typeof request>) => {
    for (const patch of req.records)
      Object.assign(records.find((r) => r.id === patch.id)!.payload, structuredClone(patch.fields));
    for (const op of structuredClone(req.operations)) {
      const index = ledger.operations.findIndex((previous) => previous.id === op.id);
      if (index < 0) ledger.operations.push(op);
      else ledger.operations[index] = op;
    }
    ledger.revision++;
  };
  return { row, plan, records, ledger, request, reconcile, payment, summary, statement, save };
}

describe("Сохранность входящего сальдо", () => {
  it.each([50_000, 100_000])("сверяет сумму %i без утверждения графика и создания операций", (paid) => {
    const { row, plan, reconcile, statement, ledger, save } = transferred(paid);
    const before = structuredClone(row.payload);
    for (let i = 0; i < 2; i++) save(reconcile(plan));
    expect(row.payload).toMatchObject({
      paymentActualDate: before.paymentActualDate,
      paymentStatus: before.paymentStatus,
      paidAmount: paid,
      currency: "RUB",
      payments: before.payments,
    });
    expect(ledger.operations).toEqual([]);
    expect(statement(String(paid), "balances")[0]).toMatchObject({ difference: 0, status: "Сопоставлено" });
    expect(statement("200", "balances", "2026-11-29")[0].difference).toBeUndefined();
  });

  it("не даёт продублировать историческую операцию при изменении даты сальдо", () => {
    const { plan, ledger, reconcile, payment, request } = transferred();
    const detail = payment("old", "2026-10-12", 1_000_000);
    expect(() => request({ action: "Без подтверждения", operations: [detail] })).toThrow(/сальдо/);
    detail.replacesOpening = true;
    ledger.operations.push(detail);
    expect(() => reconcile({ ...plan, legacy: { ...plan.legacy!, asOf: "2026-10-11" } })).toThrow(/сальдо/);
    expect(() => reconcile({ ...plan, legacy: { ...plan.legacy!, paidAmount: 7_000_000 } })).toThrow(/сальдо/);
    ledger.operations.push(payment("after", "2026-12-05", 1_000_000));
    expect(() => reconcile({ ...plan, reconciledAt: today, legacy: { ...plan.legacy!, asOf: today } })).toThrow(
      /сальдо/,
    );
    expect(reconcile({ ...plan, reconciledAt: today }).records[0].fields.paidAmount).toBe(60_000);
  });

  it("не датирует ненулевое сальдо раньше факта из карточки и разрешает исправить прежнюю ошибку", () => {
    const { plan, reconcile, save, row } = transferred();
    const legacy = plan.legacy!;
    const invalid = { ...plan, legacy: { ...legacy, asOf: "2026-10-11" } };
    expect(validatePlan(invalid).join(" ")).toMatch(/сальдо.*фактическ/);
    expect(() => reconcile(invalid)).toThrow(/сальдо.*фактическ/);
    row.payload.payments = invalid;
    save(reconcile({ ...plan, legacy: { ...legacy, asOf: legacy.paymentActualDate } }));
    expect(row.payload.payments!.legacy).toEqual({ ...legacy, asOf: legacy.paymentActualDate });
    expect(validatePlan({ ...invalid, legacy: { ...invalid.legacy, paidAmount: 0 } })).toEqual([]);
    expect(validatePlan({ ...invalid, legacy: { ...invalid.legacy, paymentActualDate: "" } })).toEqual([]);
  });

  it.each([false, true])(
    "не переносит дату сальдо через долю общего платежа в обе стороны (только в истории — %s)",
    (historical) => {
      const { row, plan, records, ledger, payment, summary, reconcile, request } = transferred();
      const other = structuredClone(row);
      other.id = "second";
      other.payload.payments!.legacy!.asOf = "2026-12-10";
      other.payload.payments!.reconciledAt = today;
      records.push(other);
      const op = payment("shared", "2026-12-05", 2_000_000);
      const second = { id: "part-b", contractId: other.id, amount: 1_000_000 };
      op.replacesOpening = true;
      op.allocations = [{ ...op.allocations[0], amount: 1_000_000 }, second];
      if (historical) {
        op.history = [{ date: "2026-12-15", reason: "Перенос на Б", allocations: op.allocations }];
        op.allocations = [{ ...second, amount: op.amount, date: "2026-12-15" }];
      }
      ledger.operations.push(op);
      const move = (asOf: string) => reconcile({ ...plan, reconciledAt: today, legacy: { ...plan.legacy!, asOf } });
      expect(summary("2026-12-10").contracts.map((c) => c.paid)).toEqual([6_000_000, 5_000_000]);
      expect(() => move("2026-12-04")).not.toThrow();
      expect(() => move(op.date)).toThrow(/сальдо.*операци/);
      expect(() => move("2026-12-10")).toThrow(/сальдо.*операци/);
      expect(() => move("")).toThrow(/сальдо/);
      expect(() =>
        request({
          action: "Сверка с переназначением",
          plans: { [row.id]: { ...plan, reconciledAt: today, legacy: { ...plan.legacy!, asOf: op.date } } },
          operations: [{ ...op, history: [], allocations: [{ ...second, amount: op.amount }] }],
        }),
      ).toThrow(/сальдо.*операци/);
      plan.legacy!.asOf = "2026-12-10";
      expect(() => move(op.date)).not.toThrow();
      expect(() => move("2026-12-04")).toThrow(/сальдо.*операци/);
      plan.legacy!.asOf = undefined;
      expect(() => move("2026-12-10")).not.toThrow();
    },
  );

  it("восстанавливает прежние даты из сохранённых данных при повторной сверке и распределении", () => {
    const { plan, row, summary, reconcile, save } = transferred(50_000, true);
    const next = { ...plan, reconciledAt: today };
    expect(() => reconcile({ ...next, priorReconciliations: ["2026-12-01"] })).toThrow(/историей/);
    expect(() => reconcile({ ...next, reconciledAt: "2026-12-29" })).toThrow(/сегодняшнего/);
    save(reconcile(next));
    const reviewed = row.payload.payments!;
    expect(reviewed.priorReconciliations).toEqual([cutoff]);
    const terms = reviewed.versions[0];
    const allocations = [{ lineId: terms.lines[0].id, stageId: terms.stages[0].id, amount: 5_000_000 }];
    save(reconcile({ ...reviewed, priorReconciliations: undefined, legacy: { ...reviewed.legacy!, allocations } }));
    expect(row.payload.payments).toMatchObject({
      legacy: { asOf: cutoff, allocations },
      reconciledAt: today,
      priorReconciliations: [cutoff],
    });
    expect(summary(cutoff).contracts[0].receiptsChecked).toBe(true);
    expect(summary("2026-12-01").contracts[0].receiptsChecked).toBe(false);
    expect(summary(today).contracts[0].receiptsChecked).toBe(true);
  });

  it("не добавляет ручные и банковские операции, пока у исходной суммы нет даты", () => {
    const { plan, statement, request, payment } = transferred();
    plan.legacy!.asOf = undefined;
    plan.reconciled = false;
    plan.reconciledAt = undefined;
    expect(() => request({ action: "Ручной ввод", operations: [payment("new", today, 1000)] })).toThrow(/сальдо/);
    expect(statement("10", "receipts")[0].operation).toBeUndefined();
    expect(statement("50000", "balances")[0].difference).toBeUndefined();
  });

  it("предупреждает о слишком раннем сальдо в предпросмотре выписки до записи и снимает ошибку после исправления", () => {
    const { plan, statement, request, payment } = transferred();
    plan.legacy!.asOf = "2026-10-10";
    const [receipt] = statement("10000", "receipts", "2026-12-05");
    expect(receipt.status).toBe("Ошибка");
    expect(receipt.operation).toBeUndefined();
    expect(receipt.reason).toMatch(/сальдо.*фактическ/);
    expect(() => request({ action: "Импорт", operations: [payment("new", "2026-12-05", 1_000_000)] })).toThrow(
      receipt.reason,
    );
    expect(statement("50000", "balances")[0].reason).toBe(receipt.reason);
    plan.legacy!.asOf = cutoff;
    expect(statement("10000", "receipts", "2026-12-05")[0].operation).toBeDefined();
    expect(statement("50000", "balances")[0].difference).toBe(0);
  });

  it("учитывает остаток после распределения при детализации и отвергает повторы по строке и этапу", () => {
    const { plan, records, statement, payment } = transferred(50_000, true);
    const terms = plan.versions[0];
    const part = { stageId: terms.stages[0].id, lineId: terms.lines[0].id, amount: 3_000_000 };
    plan.legacy!.allocations = [part];
    expect(validatePlan(plan)).toEqual([]);
    expect(statement("20000", "receipts")[0].operation?.replacesOpening).toBe(true);
    expect(statement("20000,01", "receipts")[0].reason).toMatch(/распределение сальдо/);
    const detail = { ...payment("old", cutoff, 2_000_001), replacesOpening: true };
    expect(validateOperations([detail], records).join(" ")).toMatch(/распределение сальдо/);
    plan.legacy!.allocations.push({ ...part, amount: 100 });
    expect(validatePlan(plan).join(" ")).toMatch(/Повтор/);
    for (const invalid of [{ amount: 0 }, { amount: 0.1 }, { lineId: "unknown" }, { stageId: "unknown" }]) {
      plan.legacy!.allocations = [{ ...part, ...invalid }];
      expect(validatePlan(plan).join(" ")).toMatch(/сальдо/);
    }
    terms.approved = false;
    plan.legacy!.allocations = [part];
    expect(validatePlan(plan).join(" ")).toMatch(/сальдо/);
  });

  it("вычитает оплаты без этапа и без строки из доступных лимитов общего аванса", () => {
    const { records, operations, query } = controlExample();
    const [first, second] = operations[0].allocations;
    first.stageId = undefined;
    second.lineId = undefined;
    const result = calculatePayments(records, operations, query).contracts[0];
    const budget = openingBudget(result);
    expect(budget.available("advance", "stage-1")).toBe(8_000_000);
    const a = { lineId: "advance", stageId: "stage-1", amount: 8_000_000 };
    const b = { lineId: "advance", stageId: "stage-2", amount: 4_000_000 };
    budget.reserve(a, a.amount);
    expect(budget.available("advance", "stage-2")).toBe(4_000_000);
    expect(openingFits(result, [a, b])).toBe(true);
    expect(openingFits(result, [a, { ...b, amount: b.amount + 1 }])).toBe(false);
    expect(openingFits(result, [b, { lineId: "final-2", stageId: "stage-2", amount: 44_000_001 }])).toBe(false);
    expect(openingFits(result, [b, b])).toBe(false);
  });

  it("отделяет сальдо от декабрьской выписки и оставляет более поздний срез на проверку", () => {
    const { request, statement, save, summary, row, reconcile } = transferred();
    const receipts = statement("10000", "receipts", "2026-12-05");
    expect(receipts[0].operation?.replacesOpening).toBeUndefined();
    save(request(importChange(receipts)));
    save(reconcile(row.payload.payments!));
    expect(summary(cutoff).contracts[0]).toMatchObject({ paid: 5_000_000, turnover: 0, receiptsChecked: true });
    expect(summary("2026-12-05").contracts[0]).toMatchObject({
      paid: 6_000_000,
      turnover: 1_000_000,
      receiptsChecked: false,
      checkedThrough: cutoff,
    });
    expect(statement("50000", "balances")[0].difference).toBe(0);
    const [december] = statement("60000", "balances", "2026-12-05");
    expect(december.reason).toMatch(/60\s000.*30\.11\.2026/);
    expect(december.difference).toBeUndefined();
    expect(december.operation).toBeUndefined();
  });

  it.each(["", "bank-1"])("узнаёт исходную строку выписки после переназначения (внешний ID «%s»)", (externalId) => {
    const { row, records, request, ledger, summary, save } = transferred();
    const other = structuredClone(row);
    other.id = "second";
    records.push(other);
    const header = ["Дата", "Сумма", "ID договора", "Внешний ID", "№ документа"];
    const preview = (source = "Банк", account = "01", id = externalId, number = "123") =>
      previewStatement({
        header: 0,
        rows: [header, ["2026-12-05", "10000", row.id, id, number]],
        mapping: headerMapping(header).mapping,
        source,
        account,
        ledger,
        snapshot: summary(today),
        inns: {},
        mode: "receipts",
      })[0];
    save(request(importChange([preview()])));
    const original = ledger.operations[0];
    const allocation = { id: "to-b", contractId: other.id, amount: original.amount };
    const reassigned = { ...original, allocations: [allocation], reason: "Перенос на Б" };
    save(request({ action: "Перенос", operations: arrangeChange("allocate", reassigned, original, "2026-12-15") }));
    expect(ledger.operations).toHaveLength(1);
    expect(summary(today).totals[0]).toMatchObject({ paid: 11_000_000, turnover: 1_000_000 });
    expect(preview().status).toBe("Возможный дубль");
    expect(preview().operation).toBeUndefined();
    expect(preview("Другой банк").operation).toBeDefined();
    expect(preview("Банк", "02").operation).toBeDefined();
    if (externalId) expect(preview("Банк", "01", "bank-2").operation).toBeDefined();
    else expect(preview("Банк", "01", "", "124").operation).toBeDefined();
    // Older imports may retain only the source fingerprint and current assignment.
    delete ledger.operations[0].history;
    expect(preview().status).toBe("Возможный дубль");
  });

  it("сверяет строку без внешнего ID с прежними долями общего платежа без отпечатка выписки", () => {
    const { row, ledger, payment, summary } = transferred();
    const op = payment("old-split", "2026-12-05", 1_000_000);
    const share = (contractId: string) => ({ id: contractId, contractId, amount: 500_000 });
    op.allocations = [{ ...share("third"), amount: op.amount }];
    op.history = [
      { date: "2026-12-10", reason: "Перенос доли", allocations: [share("first"), share(row.id)] },
      { date: "2026-12-15", reason: "Повторный перенос", allocations: [share("first"), share("second")] },
    ];
    ledger.operations.push(op);
    const header = ["Дата", "Сумма", "ID договора"];
    const preview = () =>
      previewStatement({
        header: 0,
        rows: [header, [op.date, "10000", row.id]],
        mapping: headerMapping(header).mapping,
        source: "Банк",
        account: "01",
        ledger,
        snapshot: summary(today),
        inns: {},
        mode: "receipts",
      })[0];
    expect(preview().status).toBe("Возможный дубль");
    op.source = "Вручную";
    expect(preview().status).toBe("Возможный дубль");
    op.source = "Банк";
    op.account = "01";
    expect(preview().status).toBe("Возможный дубль");
    op.source = "Другой банк";
    expect(preview().operation).toBeDefined();
    op.source = "Банк";
    op.account = "02";
    expect(preview().operation).toBeDefined();
    op.account = "01";
    op.cancelled = true;
    expect(preview().operation).toBeDefined();
  });

  it("сверяет выписку с последующим возвратом и отдельно считает оборот месяца", () => {
    const { request, statement, summary, save, payment, ledger } = transferred();
    save(request(importChange(statement("20000", "receipts", "2026-10-12"))));
    expect(statement("20000", "receipts", "2026-10-12")[0].status).toBe("Возможный дубль");
    const old = ledger.operations[0];
    const refund = {
      ...payment("refund", "2026-11-26", 300_000),
      refundOf: old.id,
      reason: "Частичный возврат",
      allocations: [{ ...old.allocations[0], id: "return", amount: 300_000 }],
    };
    expect(() => request({ action: "Не подтверждено", operations: [refund] })).toThrow(/сальдо/);
    save(request({ action: "Возврат", operations: [{ ...refund, replacesOpening: true }] }));
    save(request({ action: "Поступление", operations: [payment("dec", "2026-12-05", 1_000_000)] }));
    expect(summary(cutoff).contracts[0]).toMatchObject({ paid: 5_000_000, turnover: -300_000 });
    expect(summary("2026-12-05").contracts[0]).toMatchObject({ paid: 6_000_000, turnover: 1_000_000 });
    save(
      request({
        action: "Возврат",
        operations: [{ ...payment("back", today, 200_000), refundOf: "dec", reason: "Повтор" }],
      }),
    );
    expect(summary(today).contracts[0]).toMatchObject({ paid: 5_800_000, turnover: 800_000 });
    expect(summary(cutoff).contracts[0]).toMatchObject({ paid: 5_000_000, turnover: -300_000 });
  });
});
