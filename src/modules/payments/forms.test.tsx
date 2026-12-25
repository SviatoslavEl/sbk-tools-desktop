import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceAccessProvider } from "../../lib/workspaceAccess";
import { calculatePayments, defaultPlan, validateOperations } from "./engine";
import { controlExample } from "./fixture";
import { ContractPayments, runningSeries } from "./ContractPayments";
import { DateChangeDialog, DocumentDialog, GroupDialog, ProgressDialog, ReconcileDialog } from "./formsEvents";
import { latestDraft, projectedSplit, TermsDialog } from "./formsTerms";
import { arrangeChange, limitAllocations, PaymentDialog, refundable, suggestAllocations } from "./PaymentDialog";
import { restrictedSnapshot } from "./privacy";
import type { Operation } from "./types";

function example() {
  const { records, operations, query } = controlExample();
  const snapshot = calculatePayments(records, operations, query);
  return {
    result: snapshot.contracts[0],
    snapshot,
    ledger: { operations, audit: [], revision: 2 },
    editable: true,
    hidden: false,
    commit: async () => {},
    onClose: () => {},
    onContract: () => {},
    onPay: () => {},
  };
}
describe("Карточка контроля оплат", () => {
  it("разделяет выполнение, приёмку и оплату, раскрывает документы первого этапа", () => {
    const text = renderToStaticMarkup(<ContractPayments {...example()} stageId="stage-1" />);
    expect(text).toContain("70%");
    expect(text).toContain("40%");
    expect(text).toContain("30%");
    expect(text).toContain("220 000,00");
    expect(text).toContain("ТЗ-001");
    expect(text).toContain("Платёжное поручение № 00222");
    expect(text).toContain("Обновить выполнение");
    expect(text).toContain("Оформить возврат");
  });
  it("не показывает запись без прав редактора", () => {
    const text = renderToStaticMarkup(
      <WorkspaceAccessProvider editor={false} message="Только просмотр">
        <ContractPayments {...example()} stageId="stage-1" />
      </WorkspaceAccessProvider>,
    );
    expect(text).not.toContain("Внести оплату");
    expect(text).not.toContain("Оформить возврат");
    expect(text).not.toContain("Утвердить");
    expect(text).toContain("Подробнее");
  });
  it("скрывает служебные действия и имена при демонстрации", () => {
    const props = example();
    const text = renderToStaticMarkup(<ContractPayments {...props} stageId="stage-1" meeting />);
    for (const name of [
      "Карточка договора",
      "Добавить документ",
      "Внести оплату",
      "ТЗ-001",
      "Ирина Смирнова",
      "Анализ требований",
      "Платёжное поручение №",
      "Условия и история",
    ])
      expect(text).not.toContain(name);
    const masked = restrictedSnapshot(props.snapshot);
    const hidden = renderToStaticMarkup(
      <ContractPayments {...props} snapshot={masked} result={masked.contracts[0]} stageId="stage-1" hidden />,
    );
    for (const name of [
      "Пример",
      "Демонстрация",
      "00042",
      "ТЗ-001",
      "Ирина Смирнова",
      "Анализ требований",
      "Платёжное поручение №",
      "Открыть файл",
    ])
      expect(hidden).not.toContain(name);
  });
  it("даёт открыть формы редактирования и распределения", () => {
    const props = example(),
      stage = props.result.stages[0];
    const html = renderToStaticMarkup(
      <PaymentDialog {...props} mode="new" contractId={props.result.id} stageId={stage.id} />,
    );
    expect(html).toContain("220 000");
    expect(html).toContain("Что изменится");
    expect(html).toContain("Основание подтверждения");
    expect(html).toContain("Записать платёж");
    expect(renderToStaticMarkup(<TermsDialog {...props} />)).toContain("Осталось распределить");
    expect(renderToStaticMarkup(<TermsDialog {...props} tab="lines" />)).toContain("График поступлений");
    expect(renderToStaticMarkup(<DocumentDialog {...props} stageId={stage.id} />)).toContain("Принят заказчиком");
    expect(renderToStaticMarkup(<GroupDialog {...props} />)).toContain("Рамочный договор");
    expect(renderToStaticMarkup(<ProgressDialog {...props} stage={stage} />)).toContain("Оценка менеджера");
    expect(renderToStaticMarkup(<ReconcileDialog {...props} />)).toContain("Дата сверки");
    expect(renderToStaticMarkup(<DateChangeDialog {...props} line={props.result.lines[1]} />)).toContain(
      "Обещание заказчика",
    );
  });
  it("предлагает остаток только по выбранному этапу и по общему авансу", () => {
    const { result } = example();
    expect(suggestAllocations(result, "stage-1")).toEqual([
      expect.objectContaining({ lineId: "final-1", amount: 22000000 }),
    ]);
    expect(suggestAllocations(result, undefined, undefined, 25000000).map((a) => a.amount)).toEqual([
      22000000, 3000000,
    ]);
    const { records, query } = controlExample();
    const first = calculatePayments(records, [], query).contracts[0];
    expect(suggestAllocations(first, undefined, "advance").map((a) => a.amount)).toEqual([8000000, 12000000]);
  });
  it("не превышает доступный возврат и датирует его днём возврата", () => {
    const { records, operations, query } = controlExample();
    const payment = operations[0];
    payment.allocations[0].date = payment.date;
    const left = refundable(payment, operations);
    const input = {
      ...payment,
      id: "r1",
      amount: 9000000,
      allocations: limitAllocations(left.allocations, 9000000),
      reason: "Частичный возврат",
    };
    const [refund] = arrangeChange("refund", input, payment, query.date);
    expect(refund.allocations.map((a) => a.amount)).toEqual([8000000, 1000000]);
    expect(refund.allocations.every((a) => a.date === query.date)).toBe(true);
    const all = [...operations, refund];
    expect(validateOperations(all, records)).toEqual([]);
    expect(refundable(payment, all).allocations.map((a) => a.amount)).toEqual([11000000]);
  });
  it("исправление состоит из сторно и новой суммы, сохраняет прошлый отчёт", () => {
    const { records, operations, query } = controlExample();
    const original = operations[1];
    const input: Operation = {
      ...original,
      id: "new",
      amount: 5500000,
      allocations: [{ ...original.allocations[0], amount: 5500000, id: "corr" }],
      reason: "Проверено по выписке",
    };
    const changes = arrangeChange("correct", input, original, query.date);
    const all = [...operations, ...changes];
    expect(changes).toHaveLength(2);
    expect(validateOperations(all, records)).toEqual([]);
    expect(calculatePayments(records, all, query).contracts[0].paid).toBe(25500000);
    expect(calculatePayments(records, all, { ...query, date: "2026-12-24" }).contracts[0].paid).toBe(30000000);
  });
  it("не теряет дату поступления и прошлый зачёт при перераспределении", () => {
    const { records, operations, query } = controlExample();
    const original = operations[1];
    const [allocation] = arrangeChange(
      "allocate",
      { ...original, allocations: [], reason: "Сверка" },
      original,
      query.date,
    );
    const all = [operations[0], allocation];
    expect(validateOperations(all, records)).toEqual([]);
    expect(allocation.date).toBe(original.date);
    expect(calculatePayments(records, all, query).contracts[0].paid).toBe(20000000);
    expect(calculatePayments(records, all, { ...query, date: "2026-12-24" }).contracts[0].paid).toBe(30000000);
  });
  it("при переходе от простого договора сохраняет привязанную строку и её дату", () => {
    const { records } = controlExample();
    const version = defaultPlan(records[0]).versions[0];
    const initial = version.lines[0];
    const terms = {
      ...version,
      stages: [
        { ...version.stages[0], amount: 40000000 },
        { id: "other", name: "Вторая часть", amount: 60000000, progress: [] },
      ],
    };
    const rows = projectedSplit(terms, new Set([initial.id]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: initial.id,
      amount: 40000000,
      due: initial.due,
      parts: [{ stageId: version.stages[0].id, amount: 40000000 }],
    });
    expect(rows[1]).toMatchObject({ amount: 60000000, parts: [{ stageId: "other", amount: 60000000 }] });
    expect(initial.amount).toBe(100000000);
  });
  it("использует день общего журнала для даты ввода", () => {
    const p = example();
    const snapshot = { ...p.snapshot, date: "2026-12-26" };
    const text = renderToStaticMarkup(<PaymentDialog {...p} snapshot={snapshot} contractId={p.result.id} mode="new" />);
    expect(text).toContain('max="2026-12-26"');
    expect(text).toContain('value="2026-12-26"');
    expect(text).toContain("Что изменится на 26.12.2026");
  });
  it("график различает исходный срок и перенос, не включает черновик", () => {
    const { records, query, operations } = controlExample();
    const plan = records[0].payload.payments!;
    plan.versions[0].lines[1].changes.push({
      id: "moved",
      date: "2026-12-22",
      basis: "ДС",
      promise: false,
      due: "2026-12-28",
    });
    plan.versions.push({ ...plan.versions[0], id: "draft", date: query.date, approved: false, amount: 0 });
    expect(latestDraft(plan)?.id).toBe("draft");
    const c = calculatePayments(records, operations, query).contracts[0];
    expect(runningSeries(c, query.date).pop()).toMatchObject({ date: "2026-12-15", fact: 30000000, plan: 52000000 });
    expect(runningSeries(c, query.date, true).pop()).toMatchObject({
      date: "2026-12-28",
      fact: 30000000,
      plan: 52000000,
    });
  });
});
