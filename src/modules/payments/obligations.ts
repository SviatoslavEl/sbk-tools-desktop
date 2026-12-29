import { daysBetween } from "./calendar";
import { weightedParts, formatMoney } from "./money";
import { resolveDue } from "./schedule";
import type { Basis, Flow, Line, LineResult, OpeningAllocation, Part, StageResult, Terms } from "./types";

export function sum<T>(items: T[], value: (item: T) => number) {
  return items.reduce((total, item) => total + value(item), 0);
}

export function progressAt(stage: Terms["stages"][number], date: string) {
  const progress = stage.progress.filter((p) => p.date <= date).sort((a, b) => a.date.localeCompare(b.date));
  const last = progress[progress.length - 1];
  if (!last) return { progress, percent: null };
  if (!last.tasks?.length) return { progress, percent: last.percent };
  const total = sum(last.tasks, (t) => t.weight);
  return { progress, percent: total > 0 ? (100 * sum(last.tasks, (t) => (t.done ? t.weight : 0))) / total : null };
}

export function isAcceptance(doc: Basis) {
  return doc.kind === "Акт" || doc.kind === "УПД" || doc.kind === "Иное";
}

/** Key by the result delivered to the customer, not the number of copies of its evidence. */
export function documentGroups(documents: Basis[]) {
  const accepted = new Map<string, Basis>(),
    invoices = new Map<string, Basis>();
  const corrected = new Set(documents.filter((d) => d.accepted && d.corrects).map((d) => d.acceptanceId || d.id));
  for (const doc of documents) {
    const key = doc.acceptanceId || doc.id;
    if (isAcceptance(doc) && doc.accepted) {
      const prior = accepted.get(key);
      if (doc.corrects || !prior || (!corrected.has(key) && prior.accepted! > doc.accepted)) accepted.set(key, doc);
    }
    if (doc.kind === "Счёт" || (doc.kind === "УПД" && doc.billed)) {
      const prior = invoices.get(key);
      if (!prior || doc.kind === "Счёт" || doc.corrects) invoices.set(key, doc);
    }
  }
  return { accepted: [...accepted.values()], invoices: [...invoices.values()] };
}

const sumForStage = (parts: Part[], stageId: string) => sum(parts, (p) => (p.stageId === stageId ? p.amount : 0));

interface Coverage {
  amount: number;
  byStage: Map<string, number>;
  date?: string;
  received?: string;
}

/** Распределяем объём документа ровно один раз. Сначала явные привязки,
 * далее строки соответствующего условия. Неполное закрытие не делает
 * просроченной всю строку и не закрывает следующие этапы. */
function documentCoverage(lines: Line[], documents: Basis[], forInvoice: boolean) {
  const result = new Map<string, Coverage>();
  if (!documents.length) return result;
  const priority = (l: Line) =>
    forInvoice
      ? Number(l.invoiceRequired || l.rule?.events.some((e) => e === "invoice" || e === "received"))
      : Number(l.rule?.events.includes("acceptance"));
  const sorted = [...lines].sort((a, b) => priority(b) - priority(a));
  const when = (d: Basis) => (forInvoice ? d.date : d.accepted!);
  const docs = [...documents].sort(
    (a, b) => Number(!!b.lineIds?.length) - Number(!!a.lineIds?.length) || when(a).localeCompare(when(b)),
  );
  for (const doc of docs) {
    const candidates = doc.lineIds?.length ? sorted.filter((l) => doc.lineIds!.includes(l.id)) : sorted;
    for (const part of doc.parts) {
      let left = part.amount;
      for (const line of candidates) {
        const used = result.get(line.id);
        const stageUsed = used?.byStage.get(part.stageId) || 0;
        const amount = Math.min(
          sumForStage(line.parts, part.stageId) - stageUsed,
          left,
          line.amount - (used?.amount || 0),
        );
        if (amount <= 0) continue;
        const current: Coverage = used ?? { amount: 0, byStage: new Map() };
        current.received =
          !doc.received || (current.amount && !current.received)
            ? undefined
            : (current.received || "") > doc.received
              ? current.received
              : doc.received;
        current.date = (current.date || "") > when(doc) ? current.date : when(doc);
        current.byStage.set(part.stageId, stageUsed + amount);
        current.amount += amount;
        result.set(line.id, current);
        left -= amount;
        if (!left) break;
      }
    }
  }
  return result;
}

/** Для условия «получение аванса» требуется весь предусмотренный аванс.
 * Более поздние поступления не сдвигают уже наступивший срок. */
function advanceDate(lines: Line[], flows: Flow[]) {
  const required = new Map(lines.filter((l) => l.kind === "Аванс").map((l) => [l.id, l.amount]));
  if (!required.size) return;
  for (const f of [...flows].sort((a, b) => a.date.localeCompare(b.date))) {
    const key = f.allocation.lineId;
    if (!key || !required.has(key)) continue;
    required.set(key, required.get(key)! - f.amount);
    if ([...required.values()].every((value) => value <= 0)) return f.date;
  }
}

export function buildLines(
  terms: Terms,
  date: string,
  contractDate: string,
  manager: string,
  stages: StageResult[],
  docs: Basis[],
  flows: Flow[],
  checked: boolean,
  unmatched: number,
  opening: OpeningAllocation[] = [],
  allocationAction = "Распределить поступление",
): LineResult[] {
  const { accepted, invoices } = documentGroups(docs);
  const advance = terms.lines.some((l) => l.rule?.events.includes("advance"))
    ? advanceDate(terms.lines, flows)
    : undefined;
  const acceptedByLine = documentCoverage(terms.lines, accepted, false);
  const billed = documentCoverage(terms.lines, invoices, true);
  const lineIds = new Set(terms.lines.map((l) => l.id));
  const assigned = new Map<string, number>(),
    byStage = new Map<string, number>();
  // A share of the opening balance pays down a line without providing
  // a bank transaction date for advance-triggered payment terms.
  for (const part of opening)
    assigned.set(part.lineId, (assigned.get(part.lineId) ?? 0) + part.amount);
  for (const { allocation, amount } of flows) {
    if (allocation.lineId && lineIds.has(allocation.lineId)) {
      const key = allocation.lineId;
      assigned.set(key, (assigned.get(key) ?? 0) + amount);
    } else if (allocation.stageId) {
      const key = allocation.stageId;
      byStage.set(key, (byStage.get(key) ?? 0) + amount);
    }
  }

  const overpaid = terms.lines.some((line) => (assigned.get(line.id) ?? 0) > line.amount);
  return terms.lines.map((line) => {
    const scope = stages.filter((s) => line.parts.some((p) => p.stageId === s.id));
    const changes = line.changes.filter((x) => x.date <= date).sort((a, b) => a.date.localeCompare(b.date));
    const amendment = changes.filter((x) => !x.promise).pop();
    const promise = changes.filter((x) => x.promise).pop();
    const change = changes[changes.length - 1];
    const act = acceptedByLine.get(line.id);
    const invoice = billed.get(line.id);
    const events = {
      contract: contractDate,
      advance,
      acceptance: act?.amount === line.amount ? act.date : undefined,
      invoice: invoice?.amount === line.amount ? invoice.date : undefined,
      received: invoice?.amount === line.amount ? invoice.received : undefined,
    };
    const computed = line.rule ? resolveDue(line.rule, events, terms.calendar) : undefined;
    const due = amendment?.due || (computed ? computed.due : line.due || line.original) || undefined;
    const forecast = promise?.due || line.forecast || undefined;
    const explanation = amendment
      ? "Допсоглашение " + amendment.basis + " от " + amendment.date
      : computed?.explanation || (due ? "Фиксированная дата " + due : "Уточнить срок");
    const paid = assigned.get(line.id) ?? 0;
    const remaining = Math.max(0, line.amount - paid);
    const needsAllocation =
      remaining > 0 && (overpaid || unmatched > 0 || scope.some((s) => (byStage.get(s.id) || 0) > 0));
    const daysLate = due && remaining ? Math.max(0, daysBetween(due, date)) : 0;
    const overdue = daysLate > 0 && checked && !needsAllocation ? remaining : 0;
    const invoiced = invoice?.amount ?? 0;
    const eligible =
      line.kind === "Аванс" || !line.rule?.events.includes("acceptance") ? line.amount : (act?.amount ?? 0);
    const toBill = line.invoiceRequired ? Math.max(0, eligible - invoiced) : 0;
    const pending = docs.find(
      (d) =>
        isAcceptance(d) &&
        (d.sent || d.signed) &&
        !d.accepted &&
        (!d.lineIds?.length || d.lineIds.includes(line.id)) &&
        d.parts.some((p) => scope.some((s) => s.id === p.stageId)),
    );
    const status = !remaining
      ? "Оплачено"
      : needsAllocation
        ? "Требует распределения"
        : !due
          ? "Уточнить срок"
          : !checked
            ? "На сверку"
            : overdue
              ? "Просрочено"
              : date === due
                ? "Срок сегодня"
                : paid > 0
                  ? "Частично оплачено"
                  : "Ожидается";
    const action = !remaining
      ? ""
      : change?.action ||
        (needsAllocation
          ? allocationAction
          : !checked
            ? "Сверить поступления"
            : overdue
              ? "Уточнить оплату " + formatMoney(overdue, terms.currency) + ", просрочка " + daysLate + " дн."
              : pending
                ? "Получить ответную подпись по " + (pending.kind === "Акт" ? "акту" : pending.kind)
                : toBill
                  ? "Выставить счёт" + (events.acceptance ? " после приёмки" : "")
                  : !due
                    ? line.rule?.events.includes("acceptance") && !events.acceptance
                      ? "Подтвердить приёмку"
                      : "Уточнить срок"
                    : date === due
                      ? "Проверить оплату сегодня"
                      : "Проверить оплату к сроку");
    const responsible = change?.manager || scope.find((s) => s.manager)?.manager || manager || "Не назначен";
    return {
      ...line,
      changes,
      due,
      forecast,
      explanation,
      paid,
      remaining,
      needsAllocation,
      daysLate,
      overdue,
      billed: invoiced,
      toBill,
      manager: responsible,
      status,
      action,
    };
  });
}

export function distributeOverdue(stages: StageResult[], lines: LineResult[], flows: Flow[], opening: OpeningAllocation[] = []) {
  const byId = new Map(stages.map((s) => [s.id, s]));
  for (const line of lines) {
    if (!line.overdue) continue;
    const weights = line.parts.map((p) =>
      Math.max(
        0,
        p.amount - sum(opening, (a) => a.lineId === line.id && a.stageId === p.stageId ? a.amount : 0) -
          sum(flows, (f) => (f.allocation.lineId === line.id && f.allocation.stageId === p.stageId ? f.amount : 0)),
      ),
    );
    const shares = weightedParts(line.overdue, weights);
    line.parts.forEach((p, i) => {
      const stage = byId.get(p.stageId);
      if (stage) stage.overdue += shares[i] ?? 0;
    });
  }
}
