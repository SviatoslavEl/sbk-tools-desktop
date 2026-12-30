import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceAccessProvider } from "../../lib/workspaceAccess";
import { ContractPayments, runningSeries } from "./ContractPayments";
import { Migration } from "./Migration";
import { PaymentDialog, arrangeChange, suggestAllocations } from "./PaymentDialog";
import { calculatePayments, defaultPlan } from "./engine";
import { controlExample } from "./fixture";
import { changedOpeningShares } from "./invariants";
import { OpeningDialog, openingChange, ReconcileDialog } from "./formsEvents";
import { TermsDialog } from "./formsTerms";
import { EMPTY_LEDGER, atDay, prepareChange } from "./store";
import type { ContractRecord, Operation } from "./types";

const cutoff = "2026-11-30";
function transferred(paid = 50_000, approved = false) {
  const [record] = controlExample().records;
  Object.assign(record.payload, {
    payments: undefined, date: "2026-10-01", amount: 100_000, currency: "",
    paymentActualDate: "2026-10-12", paymentPlannedDate: "", paidAmount: paid,
    paymentStatus: paid === 100_000 ? "Полностью оплачено" : "Частично оплачено",
  });
  const plan = defaultPlan(record);
  Object.assign(plan.versions[0], { currency: "RUB", approved });
  plan.legacy!.asOf = cutoff;
  plan.reconciled = true;
  plan.reconciledAt = cutoff;
  record.payload.payments = plan;
  return record;
}

function card(record: ContractRecord, date = cutoff, operations: Operation[] = []) {
  const snapshot = calculatePayments([record], operations, atDay(date));
  const props = {
    snapshot, result: snapshot.contracts[0], ledger: { ...EMPTY_LEDGER, operations }, editable: true, hidden: false,
    commit: vi.fn(), onClose: vi.fn(), onPay: vi.fn(), onContract: vi.fn(),
  };
  const render = (editor: boolean) => renderToStaticMarkup(
    <WorkspaceAccessProvider editor={editor} message=""><ContractPayments {...props} /></WorkspaceAccessProvider>,
  );
  return { ...props, render };
}

describe("Поступления по перенесённой карточке", () => {
  it.each([[50_000, "50 000,00"], [100_000, "100 000,00"]] as const)(
    "показывает %i без процента и ведёт к условиям, когда график ещё в черновике",
    (paid, text) => {
      const record = transferred(paid);
      const before = structuredClone(record);
      const props = card(record);
      const html = props.render(true);
      expect(html).toContain("<span>Оплачено</span><b>" + text + " ₽</b>");
      expect(html).toContain("Открыть условия");
      expect(html).toContain("График в черновике");
      expect(html).toContain("Повторно вносить оплату не нужно");
      expect(html).not.toMatch(/Перейти к распределению|Распределить поступление|Поступления не сверены/);
      expect(props.render(false)).not.toMatch(/Открыть условия|Внести оплату|Перейти к распределению/);
      const migration = renderToStaticMarkup(<Migration {...props} open={vi.fn()} />);
      expect(migration).toContain(props.result.reconciliationStatus);
      expect(migration).not.toContain("Поступления не сверены");
      const data = renderToStaticMarkup(<ReconcileDialog {...props} />);
      expect(data.match(/value="2026-11-30"/g)).toHaveLength(2);
      expect(data).toContain("checked=\"\"");
      expect(renderToStaticMarkup(<TermsDialog {...props} />)).toContain('value="2026-10-01"');
      expect(record).toEqual(before);
      expect(props.commit).not.toHaveBeenCalled();
    },
  );

  it("оставляет сумму без даты исходной и не подсказывает получить её повторно", () => {
    const record = transferred(50_000, true);
    delete record.payload.payments!.legacy!.asOf;
    const props = card(record);
    expect(props.render(true)).toContain("По карточке 50 000,00");
    expect(props.render(true)).not.toContain("Распределить входящее сальдо");
    expect(suggestAllocations(props.result).map((a) => a.amount)).toEqual([0]);
    expect(renderToStaticMarkup(<PaymentDialog {...props} mode="new" contractId={record.id} />))
      .toContain("Сначала уточните дату сальдо");
  });

  it("предлагает заново сверить изменившуюся сумму и не ставит отметку за пользователя", () => {
    const record = transferred(50_000, true);
    record.payload.payments!.pendingReconciliations = ["2026-12-25", "2026-12-28"];
    const props = card(record, "2026-12-28");
    const html = renderToStaticMarkup(<ReconcileDialog {...props} />);
    expect(html).toContain("Нужна повторная сверка");
    expect(html).toMatch(/Дата сверки<input[^>]*value="2026-12-28"/);
    expect(html).not.toContain('checked=""');
    expect(html).toContain('value="2026-11-30"');
  });

  it("не подставляет дату отчёта за отсутствующую дату проверки перенесённой суммы", () => {
    const record = transferred();
    delete record.payload.payments!.reconciledAt;
    const props = card(record, "2026-12-28");
    const html = renderToStaticMarkup(<ReconcileDialog {...props} />);
    expect(html).toContain('value="2026-11-30"');
    expect(html).not.toContain('value="2026-12-28"');
    expect(html).toMatch(/Дата сверки<input[^>]*required=""[^>]*value=""/);
    expect(props.result.receiptsChecked).toBe(false);
    const ordinary = card(controlExample().records[0], "2026-12-28");
    expect(renderToStaticMarkup(<ReconcileDialog {...ordinary} />)).toContain('value="2026-12-28"');
  });

  it("прибавляет к итогу только остаток сальдо и отделяет его от оборота", () => {
    const record = transferred();
    const receipt = (id: string, date: string, replacesOpening = false): Operation => ({
      ...controlExample().operations[0], id, date, replacesOpening, amount: 1_000_000,
      allocations: [{ id, contractId: record.id, amount: 1_000_000 }],
    });
    const operations = [receipt("old", "2026-10-12", true), receipt("new", "2026-12-05")];
    const november = card(record, cutoff, operations);
    const december = card(record, "2026-12-28", operations);
    expect(runningSeries(november.result, cutoff).pop()).toMatchObject({ date: cutoff, fact: 5_000_000, turnover: 0 });
    expect(runningSeries(december.result, "2026-12-28").pop())
      .toMatchObject({ date: "2026-12-05", fact: 6_000_000, turnover: 1_000_000 });
    const html = december.render(true);
    expect(html).toContain("60 000,00");
    expect(html).toContain("30.11.2026");
    expect(html).toContain("01.12.2026");
    expect(html).toContain("28.12.2026");
  });

  it("разносит сальдо на два этапа без нового платежа и учитывает его в подсказках по оплате", () => {
    const record = transferred(50_000, true);
    const terms = record.payload.payments!.versions[0];
    terms.stages = ["A", "B"].map((id) => ({ id, name: "Этап " + id, amount: 5_000_000, progress: [] }));
    const line = terms.lines[0];
    line.parts = terms.stages.map((s) => ({ stageId: s.id, amount: s.amount }));
    const props = card(record);
    expect(props.render(true)).toContain("Распределить входящее сальдо");
    expect(props.render(false)).not.toContain(">Распределить входящее сальдо</button>");
    const dialog = renderToStaticMarkup(<OpeningDialog {...props} />);
    expect(dialog).toContain("Этап A");
    expect(dialog).toContain("Этап B");
    expect(dialog).not.toContain("Записать платёж");
    const parts = [{ lineId: line.id, stageId: "A", amount: 2_000_000 }, { lineId: line.id, stageId: "B", amount: 3_000_000 }];
    const change = openingChange(props.result, parts);
    const request = prepareChange("/qa", [record], EMPTY_LEDGER, change, cutoff);
    expect(request.operations).toEqual([]);
    expect(request.records[0].fields.payments?.legacy).toEqual({ ...props.result.plan.legacy, allocations: parts });
    const next = { ...record, payload: { ...record.payload, ...request.records[0].fields } };
    const updated = card(JSON.parse(JSON.stringify(next)));
    expect(updated.result.stages.map((s) => s.paid)).toEqual([2_000_000, 3_000_000]);
    expect(updated.result).toMatchObject({ paid: 5_000_000, unallocated: 0, turnover: 0 });
    expect(suggestAllocations(updated.result).map((a) => a.amount)).toEqual([3_000_000, 2_000_000]);
    expect(() => openingChange(props.result, [{ ...parts[0], amount: 5_000_001 }])).toThrow();
    expect(() => openingChange(props.result, [parts[0], { ...parts[1], amount: 3_000_001 }])).toThrow();
    expect(() => openingChange(card(transferred()).result, parts)).toThrow();
  });

  it("не меняет долю общего платежа в сальдо без отдельного подтверждения по этой операции", () => {
    const first = transferred(), second = transferred();
    second.id = "second";
    first.payload.payments!.legacy!.asOf = "2026-12-10";
    const date = "2026-12-28";
    const records = [first, second];
    for (const r of records) r.payload.payments!.reconciledAt = date;
    const prior: Operation = {
      ...controlExample().operations[0], amount: 2_000_000, date: "2026-12-05", replacesOpening: true,
      allocations: records.map((r) => ({ id: "part-" + r.id, contractId: r.id, amount: 1_000_000 })),
    };
    const ledger = { ...EMPTY_LEDGER, operations: [prior] };
    const plan = (id: string) => records.find((r) => r.id === id)?.payload.payments;
    const request = (op: Operation, confirmation?: string) =>
      prepareChange("test", records, ledger, {
        operations: [op], action: "Перенос", confirmedOpeningReallocation: confirmation,
      }, date);
    expect(calculatePayments(records, [prior], atDay(date)).totals[0].paid).toBe(11_000_000);
    for (const [i, to] of [2_000_000, 0].entries()) {
      const [moved] = arrangeChange("allocate", { ...prior, reason: "Перенос",
        allocations: [{ ...prior.allocations[i], amount: 2_000_000 }],
      }, prior, "2026-12-15");
      expect(changedOpeningShares(prior, moved, plan)).toEqual([{ id: first.id, from: 1_000_000, to }]);
      expect(() => request(moved)).toThrow(/долей входящего сальдо/);
      expect(() => request(moved, "unrelated")).toThrow(/долей входящего сальдо/);
      expect(() => request(moved, prior.id)).not.toThrow();
      expect(calculatePayments(records, [moved], atDay("2026-12-14")).totals[0].paid).toBe(11_000_000);
    }
    const [same] = arrangeChange("allocate", { ...prior, reason: "Те же доли",
      allocations: [...prior.allocations].reverse(),
    }, prior, "2026-12-15");
    expect(changedOpeningShares(prior, same, plan)).toEqual([]);
    expect(() => request(same)).not.toThrow();
  });

  it("показывает сверку для исторического возврата и сохраняет признак замены при исправлении назначения", () => {
    const record = transferred(50_000, true);
    const original: Operation = {
      ...controlExample().operations[0], date: "2026-10-12", replacesOpening: true, amount: 1_000_000,
      allocations: [{ id: "original", contractId: record.id, amount: 1_000_000 }],
    };
    const props = card(record, cutoff, [original]);
    const refund = renderToStaticMarkup(<PaymentDialog {...props} mode="refund" original={original} />);
    expect(refund).toContain("Возврат уже учтён во входящем сальдо");
    const [reallocated] = arrangeChange("allocate", { ...original, replacesOpening: false }, original, cutoff);
    expect(reallocated.replacesOpening).toBe(true);
    expect(reallocated.date).toBe(original.date);
  });
});
