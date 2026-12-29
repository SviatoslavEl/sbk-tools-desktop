import { cardAmounts } from "./cardAmounts";
import { chooseSavePath } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import { isDate } from "./calendar";
import { coverageNote, receiptCoverage, reportAmounts } from "./insights";
import { restrictedSnapshot } from "./privacy";
import { ageIndex, aging, series } from "./series";
import type { ContractResult, Flow, Operation, Snapshot } from "./types";

export type PaymentExportMode = "manager" | "full" | "contract" | "selected";
export interface PaymentExportOptions {
  snapshot: Snapshot;
  mode: PaymentExportMode;
  hidden: boolean;
  filters?: string;
  currentPlan?: boolean;
  monthly?: boolean;
  revision?: number;
  /** True only when the entire currency ledger, without any narrowing, is selected. */
  allContracts?: boolean;
}
type Cell = string | number | undefined | null;
type Column = {
  label: string;
  kind: "text" | "money" | "date" | "rate" | "count";
  width: number;
  sum?: boolean;
  alert?: boolean;
};
type Section = { name: string; subtitle: string; columns: Column[]; rows: Cell[][] };
const text = (label: string, width = 24): Column => ({ label, width, kind: "text" });
const money = (label: string, sum = true, alert = false): Column => ({ label, width: 23, kind: "money", sum, alert });
const rate = (label: string): Column => ({ label, width: 16, kind: "rate" });
const date = (label: string): Column => ({ label, width: 17, kind: "date" });
const count = (label: string): Column => ({ label, width: 14, kind: "count" });
const day = (s?: string) => (isDate(s) && s >= "1900-01-01" ? s : null);
const pct = (n: number | null) => (n == null ? null : n / 100);
const share = (n: number, d: number) => (d > 0 ? n / d : null);
const label = (c: ContractResult) =>
  [c.record.payload.number, c.record.payload.customer].filter(Boolean).join(" · ") || "Без номера";
const order = (a: ContractResult, b: ContractResult) =>
  Number(b.overdue > 0) - Number(a.overdue > 0) ||
  (a.firstOverdue || "9999").localeCompare(b.firstOverdue || "9999") ||
  b.overdue - a.overdue ||
  Number(b.needsReview) - Number(a.needsReview) ||
  (a.nextDue || "9999").localeCompare(b.nextDue || "9999");
const kindName: Record<PaymentExportMode, string> = {
  manager: "Сводка",
  full: "Реестр",
  contract: "Договор",
  selected: "Выборка",
};

function detailSheets(snapshot: Snapshot, hidden: boolean, all: boolean, header: string): Section[] {
  const aliases = new Map<string, string>();
  function key(type: string, value?: string, parent = "") {
    if (!value) return "";
    if (!hidden) return value;
    const token = JSON.stringify([type, parent, value]);
    if (!aliases.has(token)) aliases.set(token, type + String(aliases.size + 1).padStart(6, "0"));
    return aliases.get(token)!;
  }
  const contracts: Cell[][] = [],
    stages: Cell[][] = [],
    lines: Cell[][] = [],
    docs: Cell[][] = [],
    late: Cell[][] = [],
    review: Cell[][] = [];
  const allocationRows: Cell[][] = [],
    paymentRows: Cell[][] = [];
  const buckets = aging(snapshot);
  const receipts = new Map<string, { op: Operation; amount: number; flows: Flow[] }>();
  const byContract = new Map<string, ContractResult>();
  const instant = (s: string) => s.split("-").reverse().join(".");
  const subtitle = header + "   ·   На " + instant(snapshot.date);
  for (const c of snapshot.contracts) {
    if (c.excluded) continue;
    byContract.set(c.id, c);
    const p = c.record.payload;
    const id = key("Д", c.id);
    const balanceDate = day(c.plan.legacy?.asOf);
    const datedOpening = !hidden && c.plan.legacy?.paidAmount && balanceDate && balanceDate <= snapshot.date;
    const allocated = c.paidPct !== null && !c.unallocated && !c.lines.some((l) => l.needsAllocation);
    contracts.push([
      id,
      p.number,
      day(p.date),
      p.performingLegalEntity,
      p.customer,
      p.responsible,
      c.base || null,
      pct(c.progressPct),
      pct(c.acceptedPct),
      pct(c.paidPct),
      c.billed,
      c.acceptedPct === null ? null : c.accepted,
      c.paidKnown ? c.paid : null,
      c.paidPct === null ? null : c.remaining,
      c.paidPct === null ? null : c.excess,
      c.overdueKnown || c.overdue ? c.overdue : null,
      c.overdueKnown || c.upcoming ? c.upcoming : null,
      c.turnover,
      c.paidKnown ? c.unallocated : null,
      allocated ? c.open : null,
      day(c.nextDue),
      day(c.lastPayment),
      c.reconciliationStatus,
      c.terms.basis,
      day(c.terms.date),
      c.terms.vat,
      c.plan.limit,
      c.groupTotal,
      day(c.checkedThrough),
      c.terms.approved ? "Утверждён" : "Черновик",
      c.calculationNote,
      balanceDate,
      c.plan.legacy?.paidAmount,
      datedOpening ? c.opening : null,
      datedOpening ? c.openingUnallocated : null,
    ]);
    if (c.needsReview || c.issues.length || !c.receiptsChecked)
      review.push([
        id,
        label(c),
        null,
        c.issues.join(" · ") || "Проверить полноту журнала",
        day(c.plan.legacy?.asOf),
        c.plan.legacy?.paidAmount,
      ]);
    for (const s of c.stages) {
      stages.push([
        id,
        p.number,
        key("Э", s.id, c.id),
        s.assignment,
        s.name,
        s.amount,
        day(s.start),
        day(s.end),
        day(s.actualEnd),
        pct(s.percent),
        c.acceptedPct === null ? null : share(s.accepted, s.amount),
        allocated ? share(s.paid, s.amount) : null,
        s.billed,
        c.acceptedPct === null ? null : s.accepted,
        c.paidKnown && (s.paid || allocated) ? s.paid : null,
        allocated ? s.remaining : null,
        day(s.due),
        c.overdueKnown || s.overdue ? s.overdue : null,
        s.action,
      ]);
    }
    const parts = (values: { stageId: string; amount: number }[]) =>
      values.map((a) => key("Э", a.stageId, c.id)).join(", ");
    for (const line of c.lines) {
      const lineKey = key("Г", line.id, c.id);
      const lineKnown = c.paidPct !== null && !line.needsAllocation;
      const dueKnown = lineKnown && (!line.remaining || !!line.due);
      lines.push([
        id,
        p.number,
        lineKey,
        line.kind,
        parts(line.parts),
        line.basis,
        line.amount,
        day(line.original),
        day(line.due),
        day(line.forecast),
        line.billed,
        line.toBill,
        c.paidKnown && (line.paid || lineKnown) ? line.paid : null,
        lineKnown ? line.remaining : null,
        dueKnown ? line.overdue : null,
        dueKnown ? line.daysLate : null,
        line.status,
        hidden ? "" : line.manager,
        line.action,
        hidden ? "" : line.explanation,
      ]);
      if (line.overdue > 0)
        late.push([
          id,
          p.number,
          p.customer,
          lineKey,
          line.kind,
          day(line.due),
          line.overdue,
          line.daysLate,
          buckets[ageIndex(line.daysLate)]?.label,
          hidden ? "" : line.manager,
          line.action,
        ]);
      if (line.needsAllocation)
        review.push([id, label(c), lineKey, line.action || "Требует распределения", day(line.due), null]);
    }
    for (const d of c.documents) {
      docs.push([
        id,
        p.number,
        key("ДОК", d.id, c.id),
        d.kind,
        d.number,
        day(d.date),
        d.amount,
        parts(d.parts),
        day(d.sent),
        day(d.signed),
        day(d.accepted),
        day(d.received),
        key("ПР", d.acceptanceId, c.id),
        d.lineIds?.map((line) => key("Г", line, c.id)).join(", "),
        d.billed ? "Да" : "",
      ]);
    }
    // Opening allocations explain the stage amounts but are not bank operations.
    if (!hidden)
      for (const part of c.openingAllocations) {
        allocationRows.push([
          null,
          null,
          id,
          p.number,
          key("Г", part.lineId, c.id),
          key("Э", part.stageId, c.id),
          null,
          day(c.plan.legacy?.asOf),
          part.amount,
          "Входящее сальдо",
        ]);
      }
    for (const flow of c.flows) {
      const op = flow.operation,
        a = flow.allocation;
      const item = receipts.get(op.id) ?? { op, amount: 0, flows: [] };
      item.amount += flow.amount;
      item.flows.push(flow);
      receipts.set(op.id, item);
      allocationRows.push([
        key("О", op.id),
        key("Р", a.id, op.id),
        id,
        p.number,
        key("Г", a.lineId, c.id),
        key("Э", a.stageId, c.id),
        day(flow.date),
        day(a.date || op.date),
        flow.amount,
        a.stageId ? "По этапу" : "Не распределено по этапам",
      ]);
    }
  }
  const currency = snapshot.totals[0].currency;
  if (all)
    for (const op of snapshot.operations) {
      if (
        op.currency === currency &&
        !op.cancelled &&
        op.date <= snapshot.date &&
        !receipts.has(op.id) &&
        !op.allocations.length
      ) {
        receipts.set(op.id, { op, amount: 0, flows: [] });
      }
    }
  for (const { op, amount, flows } of receipts.values()) {
    const mixed = op.allocations.some((a) => !byContract.has(a.contractId));
    // Other contracts may be named anywhere in free text on a shared transaction.
    const safe = !hidden && !mixed && new Set(flows.map((f) => f.allocation.contractId)).size <= 1;
    const unassigned = all && !mixed ? (op.refundOf ? -op.amount : op.amount) - amount : 0;
    const sample = flows.length ? byContract.get(flows[0].allocation.contractId)?.record.payload : null;
    const id = key("О", op.id);
    paymentRows.push([
      id,
      day(op.date),
      safe ? op.number : "",
      op.refundOf ? "Возврат" : "Поступление",
      amount + unassigned,
      amount,
      unassigned,
      safe ? sample?.customer || op.payer : "",
      safe ? sample?.performingLegalEntity || op.recipient : "",
      safe ? op.purpose : "",
      safe ? op.confirmation : "",
      safe ? op.source : "",
      safe ? op.externalId : "",
      op.refundOf && receipts.has(op.refundOf) ? key("О", op.refundOf) : "",
      op.replacesOpening ? "Заменяет часть сальдо" : "",
    ]);
    if (unassigned) review.push(["", "Без назначения", id, "Установить договор", day(op.date), unassigned]);
  }
  const section = (name: string, columns: Column[], rows: Cell[][], sub = subtitle): Section => ({
    name,
    subtitle: sub,
    columns,
    rows,
  });
  const contractId = text("ID договора", 39),
    number = text("№ договора", 19),
    planId = text("ID строки", 39);
  const opId = text("ID операции", 39),
    stageId = text("ID этапа", 39),
    overdue = money("Просрочено", true, true);
  return [
    section(
      "Договоры",
      [
        contractId,
        number,
        date("Дата договора"),
        text("Исполнитель", 32),
        text("Заказчик", 32),
        text("Ответственный"),
        money("База"),
        rate("Выполнено"),
        rate("Принято"),
        rate("Оплачено"),
        money("Выставлено"),
        money("Принято в деньгах"),
        money("С начала договора"),
        money("Осталось получить"),
        money("Переплата"),
        overdue,
        money("В течение 30 дней"),
        money("За период"),
        money("Без этапа"),
        money("Открытые строки"),
        date("Ближайший срок"),
        date("Последнее поступление"),
        text("Сверка поступлений", 42),
        text("Основание условий", 38),
        date("Версия от"),
        text("НДС"),
        money("Лимит", false),
        money("Заказы", false),
        date("Сверено по"),
        text("График"),
        text("Ограничения расчёта", 45),
        date("Дата сальдо"),
        money("Исходное сальдо", false),
        money("Из сальдо в расчёте", false),
        money("Осталось распределить из сальдо", false),
      ],
      contracts,
    ),
    section(
      "Этапы",
      [
        contractId,
        number,
        stageId,
        text("№ ТЗ"),
        text("Этап", 32),
        money("Цена"),
        date("Начало"),
        date("Срок работ"),
        date("Завершено"),
        rate("Выполнено"),
        rate("Принято"),
        rate("Оплачено"),
        money("Выставлено"),
        money("Принято в деньгах"),
        money("Поступления"),
        money("Осталось"),
        date("Срок платежа"),
        overdue,
        text("Действие", 42),
      ],
      stages,
    ),
    section(
      "График",
      [
        contractId,
        number,
        planId,
        text("Вид"),
        text("Этапы", 40),
        text("Основание", 40),
        money("По графику"),
        date("Исходный план"),
        date("Срок"),
        date("Прогноз"),
        money("Выставлено"),
        money("К выставлению"),
        money("Зачтено"),
        money("Остаток"),
        overdue,
        count("Дней"),
        text("Статус"),
        text("Ответственный"),
        text("Действие", 36),
        text("Расчёт срока", 46),
      ],
      lines,
    ),
    section(
      "Акты и счета",
      [
        contractId,
        number,
        text("ID документа", 39),
        text("Тип"),
        text("№ документа"),
        date("Дата"),
        money("В документе", false),
        text("Этапы", 42),
        date("Отправлен"),
        date("Подписан"),
        date("Принят"),
        date("Получен"),
        text("ID приёмки", 39),
        text("Строки графика", 42),
        text("Выставлено"),
      ],
      docs,
      subtitle + "   ·   Суммы документов могут относиться к одной приёмке.",
    ),
    section(
      "Платежи",
      [
        opId,
        date("Дата"),
        text("№ документа"),
        text("Вид"),
        money("По выборке"),
        money("На договоры"),
        money("Без назначения"),
        text("Плательщик", 32),
        text("Получатель", 32),
        text("Назначение", 42),
        text("Подтверждение", 32),
        text("Источник"),
        text("Внешний ID"),
        text("Возврат по ID", 39),
        text("Сальдо"),
      ],
      paymentRows,
      subtitle + "   ·   Одна строка на операцию. Суммы по другим договорам исключены.",
    ),
    section(
      "Распределения",
      [
        opId,
        text("ID распределения", 39),
        contractId,
        number,
        planId,
        stageId,
        date("Дата операции"),
        date("Дата зачёта или сальдо"),
        money("Зачтено"),
        text("Вид зачёта", 30),
      ],
      allocationRows,
    ),
    section(
      "Просрочка",
      [
        contractId,
        number,
        text("Заказчик", 32),
        planId,
        text("Вид"),
        date("Срок"),
        overdue,
        count("Дней"),
        text("Интервал, дней"),
        text("Ответственный"),
        text("Действие", 42),
      ],
      late,
    ),
    section(
      "На сверку",
      [
        contractId,
        text("Договор", 36),
        text("Строка или операция", 39),
        text("Причина", 50),
        date("Дата"),
        money("Сумма для проверки", false),
      ],
      review,
    ),
  ];
}

/** No source records, filenames, attachments or stable raw IDs are sent to the
 * renderer in a redacted report. Versions are checked separately at publication. */
export function buildPaymentWorkbook(options: PaymentExportOptions) {
  const { mode, hidden, currentPlan = false } = options;
  const snapshot = hidden ? restrictedSnapshot(options.snapshot) : options.snapshot;
  const items = snapshot.contracts.filter((c) => !c.excluded);
  if (!items.length || (mode === "contract" && items.length !== 1)) throw Error("Укажите договоры для выгрузки.");
  if (snapshot.totals.length !== 1 || items.some((c) => c.currency !== snapshot.totals[0].currency))
    throw Error("Выберите одну валюту для отчёта.");
  const totals = snapshot.totals[0];
  const amounts = reportAmounts(totals);
  const timeline = series(snapshot, currentPlan, options.monthly).map(({ label, plan, fact, forecast }) => ({
    label,
    plan,
    fact,
    forecast,
  }));
  if (!timeline.length) throw Error("Проверьте границы периода.");
  const deviations = items
    .filter((c) => c.needsReview || c.action || c.overdue || c.issues.length || c.lines.some((l) => l.needsAllocation))
    .sort(order);
  const header =
    mode === "contract"
      ? [label(items[0]), items[0].record.payload.performingLegalEntity].filter(Boolean).join("   ·   ")
      : hidden
        ? "Ограниченный отчёт"
        : options.filters?.trim() || "Все договоры";
  const actions = deviations.slice(0, 5).map((c) => ({
    label: label(c),
    action: c.action || c.issues[0] || "Уточнить статус",
    amount: c.overdue || c.openingUnallocated || c.unallocated || null,
  }));
  const sections: Section[] = [
    {
      name: "Отклонения",
      subtitle: header,
      columns: [
        text("№ договора"),
        text("Заказчик", 32),
        text("Ответственный", 26),
        ...(!totals.currency ? [money("Цена из карточки", false), money("Оплачено по карточке", false)] : []),
        money("Осталось"),
        money("Просрочено", true, true),
        date("Старейший срок"),
        date("Ближайший срок"),
        count("Платежей с просрочкой"),
        text("Действие", 54),
        text("Причина", 46),
        money("С начала договора"),
        date("Сверено по"),
        text("Сверка поступлений", 42),
        text("График"),
      ],
      rows: deviations.map((c) => [
        c.record.payload.number,
        c.record.payload.customer,
        hidden ? "" : c.record.payload.responsible,
        ...(!totals.currency ? [cardAmounts(c, hidden).price, cardAmounts(c, hidden).paid] : []),
        c.paidPct === null ? null : c.remaining,
        c.overdueKnown || c.overdue ? c.overdue : null,
        day(c.firstOverdue),
        day(c.nextDue),
        c.overdueKnown || c.overdue ? c.lines.filter((l) => l.overdue > 0).length : null,
        c.action,
        c.issues.join(" · "),
        c.paidKnown ? c.paid : null,
        day(c.checkedThrough),
        c.reconciliationStatus,
        c.terms.approved ? "Утверждён" : "Черновик",
      ]),
    },
  ];
  if (mode !== "manager")
    sections.push(...detailSheets(snapshot, hidden, Boolean(mode === "full" && options.allContracts), header));
  return {
    title: mode === "contract" ? "Контроль оплат   ·   " + label(items[0]) : "Контроль оплат   ·   " + kindName[mode],
    currency: totals.currency,
    date: snapshot.date,
    from: snapshot.from,
    to: snapshot.to,
    filters: header,
    coverage: receiptCoverage(totals),
    coverageNote: coverageNote(snapshot),
    received: amounts.paid,
    currentPlan,
    turnover: totals.turnover,
    remaining: amounts.remaining,
    overdue: amounts.overdue,
    upcoming: amounts.upcoming,
    billed: totals.billed,
    progress: pct(totals.progressPct),
    accepted: pct(totals.acceptedPct),
    paid: pct(totals.paidPct),
    timeline,
    aging: aging(snapshot),
    actions,
    sections,
  };
}

export async function exportPayments(options: PaymentExportOptions): Promise<string | null> {
  const { snapshot, mode, revision = 0 } = options;
  if (!snapshot.contracts.some((c) => !c.excluded)) throw Error("Нет выбранных договоров.");
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))
    throw Error("Выгрузка Excel доступна в настольном приложении.");
  const path = await chooseSavePath(
    "Сохранить отчёт по оплатам",
    "Контроль_оплат_" + snapshot.date + "_" + kindName[mode] + ".xlsx",
    ["xlsx"],
  );
  if (!path) return null;
  const versions = snapshot.contracts.map(({ record: { id, updatedAt } }) => ({ id, updatedAt }));
  const report = buildPaymentWorkbook(options);
  await invoke<void>("write_payment_workbook", { report, versions, revision, path });
  return path;
}
