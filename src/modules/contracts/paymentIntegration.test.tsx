import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { controlExample } from "../payments/fixture";
import { currentContracts } from "../payments/current";
import { defaultPlan, reconcilePlan } from "../payments/terms";
import type { Ledger } from "../payments/types";
import { ContractDocumentsEditor, ContractEditor, mergeContractImportUpdate } from "./Contracts";
import { reconcileContract } from "./SourceReconciliation";
import { contractEvidence } from "./evidence";
import { contractBalance, contractChecks } from "./validation";
import { linkedDocuments, newContractSeed, paymentFieldLocked, preservePaymentFields } from "./paymentGuard";
import { checkedPaymentExport } from "./paymentExport";
import { buildSelectionReport } from "./selectionReport";
import { emptyContract, type ContractDocument } from "./types";

function paymentExample() {
  const { records, operations, query } = controlExample();
  const ledger: Ledger = { operations, audit: [], revision: 1, timeZone: "Europe/Moscow" };
  const r = records[0],
    c = r.payload;
  return { r, c, records, ledger, query };
}

describe("Связь реестра опыта с журналом", () => {
  it("выгрузка сверяет источник, а в подборе проверяется состояние платежей на дату", () => {
    const { r, c, records, ledger } = paymentExample();
    const before = structuredClone(records);
    const old = checkedPaymentExport(before, { records, ledger }, [r.id], false, "2026-12-15");
    const fresh = checkedPaymentExport(before, { records, ledger }, [r.id], false, "2026-12-16");
    expect(old.projected[0].payload.paymentStatus).toBe("Частично оплачено");
    expect(fresh.projected[0].payload.paymentStatus).toBe("Просрочено");
    expect(fresh.selected[0]).toBe(r);
    expect(fresh.selected[0].payload.paymentStatus).toBe(c.paymentStatus);
    expect(before).toEqual(records);
    c.discloseAmount = false;
    expect(() => checkedPaymentExport(before, { records, ledger }, [r.id], false)).toThrow(/изменились/);
    expect(() => checkedPaymentExport(records, { records, ledger }, [r.id], false)).toThrow(/разрешения/);
  });

  it("сверенный журнал и доказательства нужны вместе, данные оплат не уходят в отчёт опыта", () => {
    const { c, r, records, ledger } = paymentExample();
    c.taxBase = "gross";
    c.stage = "Выполнен";
    c.discloseFiles = true;
    c.notes = "скрытое-примечание";
    c.payments!.versions[0].basis = "финансовая-тайна";
    c.documents = (["Акт", "Платёж", "Договор"] as const).map((type, i) => ({
      id: "d" + i,
      type,
      name: type,
      comment: "",
      relativePath: "attachments/" + i + ".pdf",
      coveredAmount: c.amount,
      sha256: String(i).repeat(64),
      checkedHash: String(i).repeat(64),
      verifiedAt: "2026-12-01",
      releaseApproved: true,
      signedBy: "both",
      signature: "edo",
      customerSignedAt: "2026-12-01",
      signatureSource: "ЭДО",
    }));
    c.paidAmount = c.amount;
    const project = () => checkedPaymentExport(records, { records, ledger }, [r.id], false, "2026-12-25");
    expect(contractEvidence(project().projected[0].payload, { requirePayment: true }).paid).toBe(false);
    const op = ledger.operations[1];
    ledger.operations.push({
      ...op,
      id: "X",
      amount: 70_000_000,
      confirmation: "секретный-номер",
      allocations: [
        { ...op.allocations[0], id: "z1", amount: 22_000_000 },
        { ...op.allocations[0], id: "z2", amount: 48_000_000, stageId: "stage-2", lineId: "final-2" },
      ],
    });
    expect(contractEvidence(project().projected[0].payload, { requirePayment: true }).paid).toBe(true);
    const { projected, all } = project();
    const { sheet, data, result } = buildSelectionReport(
      projected,
      { unit: "contract", amountBasis: "paid", requirePayment: true },
      all,
    );
    expect(result.total).toBe(1_000_000);
    expect(JSON.stringify({ sheet, data })).not.toMatch(/скрытое-примечание|финансовая-тайна|секретный-номер|payments/);
    c.payments!.reconciled = false;
    expect(contractEvidence(project().projected[0].payload, { requirePayment: true }).paid).toBe(false);
    c.payments!.reconciled = true;
    c.documents = c.documents.filter((d) => d.type !== "Платёж");
    expect(contractEvidence(project().projected[0].payload, { requirePayment: true }).paid).toBe(false);
  });

  it("часовой пояс рабочей области определяет смену дня и просрочки", () => {
    const { records, ledger } = paymentExample();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-15T21:30:00Z"));
      expect(currentContracts(records, ledger)[0].payload.paymentStatus).toBe("Просрочено");
      expect(currentContracts(records, { ...ledger, timeZone: "UTC" })[0].payload.paymentStatus).toBe(
        "Частично оплачено",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("остаток рассчитывается по версии условий и неизвестен до сверки", () => {
    const { c } = paymentExample();
    const initial = c.payments!.versions[0];
    const change = { ...initial, id: "v2", amount: 25_000_000, date: "2026-12-26" };
    c.payments!.versions.push(change);
    expect(contractBalance(c, "2026-12-25")).toEqual({ outstanding: 700_000, overpayment: 0 });
    expect(contractBalance(c, "2026-12-26")).toEqual({ outstanding: 0, overpayment: 50_000 });
    expect(contractChecks(c, "2026-12-26").map((x) => x.code)).toContain("overpayment");
    c.payments!.reconciledAt = "2026-12-27";
    expect(contractBalance(c, "2026-12-26")).toEqual({ outstanding: null, overpayment: null });
    expect(contractChecks(c, "2026-12-26").map((x) => x.code)).toEqual(["payment-review"]);
    delete c.payments;
    expect(contractBalance(c)).toEqual({ outstanding: 700_000, overpayment: 0 });
  });

  it("прошлый остаток берёт входящее сальдо или срез той же даты, но не текущую сумму", () => {
    const { r, c, records, ledger } = paymentExample();
    const cutoff = "2026-11-30", intermediate = "2026-12-01", latest = "2026-12-25";
    Object.assign(c, { amount: 100_000, paidAmount: 50_000, paymentActualDate: "2026-11-25" });
    const plan = defaultPlan(r);
    plan.versions[0].approved = true;
    const opening = reconcilePlan(plan, cutoff, true, cutoff);
    c.payments = reconcilePlan(reconcilePlan(opening, cutoff, true, intermediate), cutoff, true, latest);
    c.paidAmount = 60_000;
    c.paymentActualDate = "2026-12-05";
    ledger.operations = [{ ...ledger.operations[0], date: c.paymentActualDate, amount: 1_000_000,
      allocations: [{ id: "later", contractId: r.id, amount: 1_000_000 }] }];
    const onDay = (day: string) => currentContracts(records, ledger, day)[0].payload;
    expect(contractBalance(c, cutoff)).toEqual({ outstanding: 50_000, overpayment: 0 });
    expect(contractBalance(c, intermediate)).toEqual({ outstanding: null, overpayment: null });
    expect(contractBalance(onDay(intermediate), intermediate)).toEqual({ outstanding: 50_000, overpayment: 0 });
    expect(contractBalance(onDay(latest), latest)).toEqual({ outstanding: 40_000, overpayment: 0 });
    expect(contractBalance(onDay(latest), intermediate)).toEqual({ outstanding: null, overpayment: null });
    expect(contractBalance(onDay(cutoff), latest)).toEqual({ outstanding: null, overpayment: null });
    // A withdrawn checkpoint can leave only an older confirmation and a newer refund in the card.
    c.payments.reconciledAt = intermediate;
    c.payments.pendingReconciliations = [latest];
    c.paymentActualDate = "2026-11-25";
    expect(contractBalance(c, intermediate)).toEqual({ outstanding: null, overpayment: null });
    c.payments.legacy!.replaced = 100_000;
    expect(contractBalance(c, cutoff)).toEqual({ outstanding: null, overpayment: null });
  });

  it("погашенный график не подставляет прежнюю дату в ближайший открытый срок", () => {
    const { r, c, records, ledger } = paymentExample();
    const date = "2026-12-25";
    Object.assign(c, { amount: 100_000, paidAmount: 100_000 });
    const plan = defaultPlan(r);
    const terms = plan.versions[0];
    terms.approved = true;
    const line = terms.lines[0];
    plan.legacy!.allocations = [{ stageId: terms.stages[0].id, lineId: line.id, amount: line.amount }];
    c.payments = reconcilePlan(plan, date, true, date);
    ledger.operations = [];
    const result = currentContracts(records, ledger, date)[0].payload;
    expect(result).toMatchObject({ paymentStatus: "Полностью оплачено", paymentPlannedDate: "" });
    expect(result.payments!.legacy!.paymentPlannedDate).toBe("2026-12-15");
    expect(c.paymentPlannedDate).toBe("2026-12-15");
  });

  it("возврат до нуля не делает карточку непригодной для редактирования", () => {
    const { c } = paymentExample();
    c.paidAmount = 0;
    c.paymentStatus = "Не выставлено";
    expect(contractChecks(c, "2026-12-25").filter((x) => x.severity === "error")).toEqual([]);
    delete c.payments;
    expect(contractChecks(c)[0].code).toBe("actual-not-issued");
  });

  it("обновление из Excel сохраняет условия, стороны и журнал, прочие поля обновляются", () => {
    const { c } = paymentExample();
    c.checkedAmount = true;
    const incoming = {
      ...emptyContract(),
      customer: "Другой заказчик",
      performingLegalEntity: "Другое юрлицо",
      amount: 5,
      paidAmount: 5,
      currency: "EUR",
      date: "2026-01-01",
      subject: "Уточнение",
      paymentStatus: "Полностью оплачено" as const,
    };
    const mapping = {
      customer: 0,
      performingLegalEntity: 1,
      amount: 2,
      paid: 3,
      currency: 4,
      date: 5,
      subject: 6,
      payment: 7,
    } as Parameters<typeof mergeContractImportUpdate>[2];
    const updated = mergeContractImportUpdate(c, incoming, mapping);
    expect(updated).toMatchObject({
      customer: c.customer,
      customerCompanyId: c.customerCompanyId,
      performingLegalEntity: c.performingLegalEntity,
      performingLegalEntityId: c.performingLegalEntityId,
      amount: c.amount,
      paidAmount: c.paidAmount,
      currency: c.currency,
      date: c.date,
      subject: "Уточнение",
      paymentStatus: c.paymentStatus,
    });
    expect(updated.payments).toBe(c.payments);
    expect(updated.checkedAmount).toBe(true);
    expect(paymentFieldLocked(c, "taxBase")).toBe(false);
    expect(preservePaymentFields(c, { ...c, taxBase: "gross" }).taxBase).toBe("gross");
    expect(preservePaymentFields(undefined, incoming)).toBe(incoming);
  });

  it("создание карточки из образца не копирует журнал, статусы и привязки к файлам", () => {
    const { c } = paymentExample();
    c.documents = [{ id: "old", name: "Квитанция", comment: "", type: "Платёж", relativePath: "old.pdf" }];
    const original = structuredClone(c);
    const copy = newContractSeed(c);
    expect(copy.payments).toBeUndefined();
    expect(copy).toMatchObject({
      customer: c.customer,
      amount: c.amount,
      documents: [],
      paidAmount: 0,
      paymentPlannedDate: "",
      paymentActualDate: "",
      paymentStatus: "Не выставлено",
      actsStatus: "Не подготовлены",
    });
    expect(c).toEqual(original);
    const raw = { ...emptyContract(), paidAmount: 45 };
    expect(newContractSeed(raw)).toBe(raw);
  });

  it("противоречие между сальдо и выпиской отображается в реестре как требующее сверки", () => {
    const { c, records, ledger, query } = paymentExample();
    c.payments!.legacy = {
      paidAmount: 30_000_000,
      source: "Реестр",
      paymentStatus: c.paymentStatus,
      paymentActualDate: c.paymentActualDate,
      paymentPlannedDate: c.paymentPlannedDate,
      actsStatus: c.actsStatus,
      asOf: "2026-12-11",
    };
    const row = currentContracts(records, ledger, query.date)[0];
    expect(contractBalance(row.payload)).toEqual({ outstanding: null, overpayment: null });
    expect(contractChecks(row.payload).map((x) => x.code)).toContain("payment-review");
    expect(JSON.stringify(row.payload)).not.toContain("payment-review");
  });

  it("сверка 1С не заводит отдельную сумму или другие стороны поверх журнала", () => {
    const { c } = paymentExample();
    for (const field of ["paidAmount", "customer", "currency", "amount", "date"] as const) {
      expect(() => reconcileContract(c, { [field]: "120" }, [field], "Автор")).toThrow(/Контроль оплат/);
    }
    const updated = reconcileContract(c, { subject: "Новые работы" }, ["subject"], "Автор");
    expect(updated.subject).toBe("Новые работы");
    expect(updated.payments).toBe(c.payments);
  });

  it("форма показывает заблокированные реквизиты и сохраняет отзыв разрешения на передачу", () => {
    const { r, c, ledger } = paymentExample();
    const file: ContractDocument = {
      id: "link",
      name: "Квитанция",
      comment: "",
      type: "Иное",
      relativePath: "qa.pdf",
      fileName: "qa.pdf",
    };
    c.documents.push(file);
    c.payments!.documents[0].attachmentId = "act-link";
    ledger.operations[0].attachmentId = file.id;
    const linked = linkedDocuments(r, ledger);
    expect([...linked]).toEqual(["act-link", "link"]);
    const html = renderToStaticMarkup(
      <ContractEditor record={r} companies={[]} ledger={ledger} onSave={vi.fn()} onClose={vi.fn()} />,
    );
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*value="RUB"/);
    expect(html).toContain("Стороны и заполненные условия");
    const doc = renderToStaticMarkup(
      <ContractDocumentsEditor recordId={r.id} documents={c.documents} linked={linked} onChange={vi.fn()} />,
    );
    expect(doc).toContain("Этот файл связан с оплатой");
    expect(doc).toMatch(/aria-label="Удалить Квитанция" disabled=""/);
    expect(doc).toContain("Разрешена передача этой версии");
  });
});
