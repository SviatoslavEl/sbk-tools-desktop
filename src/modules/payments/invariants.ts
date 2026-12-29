import { isDate } from "./calendar";
import { documentGroups, sum } from "./obligations";
import { defaultPlan, documentsAt, openingDateFor, operationsAt, termsAt } from "./terms";
import type {
  Allocation,
  ContractRecord,
  ContractResult,
  OpeningAllocation,
  Operation,
  PaymentPlan,
  Terms,
} from "./types";

const money = (x: number) => Number.isSafeInteger(x) && x >= 0;

/** A shared receipt can be part of the opening balance on one contract
 * and new turnover on another. Changing just the stage is immaterial. */
export function changedOpeningShares(
  before: Operation,
  after: Operation,
  planFor: (id: string) => PaymentPlan | undefined,
) {
  const amounts = (op: Operation) => {
    const totals = new Map<string, number>();
    for (const part of op.allocations) {
      const legacy = planFor(part.contractId)?.legacy;
      if (legacy?.paidAmount && legacy.asOf && op.date <= legacy.asOf)
        totals.set(part.contractId, (totals.get(part.contractId) ?? 0) + part.amount);
    }
    return totals;
  };
  const old = before.replacesOpening ? amounts(before) : new Map<string, number>();
  const next = amounts(after);
  return [...new Set([...old.keys(), ...next.keys()])]
    .map((id) => ({ id, from: old.get(id) ?? 0, to: next.get(id) ?? 0 }))
    .filter(({ from, to }) => from !== to);
}
const uniqueIds = (rows: { id: string }[]) =>
  rows.every((row) => row.id?.trim()) && new Set(rows.map((r) => r.id)).size === rows.length;
const validDate = (date: string | undefined) => !date || isDate(date);
const amount = (rows: { amount: number }[]) => sum(rows, (row) => row.amount);
const percent = (x: number) => x >= 0 && x <= 100 && Number.isFinite(x);

// Journal entries may have a line or a stage without the other reference.
// Such a share still uses the corresponding budget once, including refunds.
export function openingBudget({ terms, flows }: Pick<ContractResult, "terms" | "flows">) {
  const stages = new Map(terms.stages.map((s) => [s.id, s.amount]));
  const lines = new Map(terms.lines.map((l) => [l.id, l.amount]));
  const parts = new Map<string, number>();
  const pair = (line: string, stage: string) => JSON.stringify([line, stage]);
  function subtract(map: Map<string, number>, key: string, value: number) {
    map.set(key, (map.get(key) ?? 0) - value);
  }
  for (const line of terms.lines)
    for (const part of line.parts) subtract(parts, pair(line.id, part.stageId), -part.amount);
  function reserve({ lineId, stageId }: Pick<Allocation, "lineId" | "stageId">, value: number) {
    if (lineId) subtract(lines, lineId, value);
    if (stageId) subtract(stages, stageId, value);
    if (lineId && stageId) subtract(parts, pair(lineId, stageId), value);
  }
  for (const flow of flows) reserve(flow.allocation, flow.amount);
  const available = (lineId: string, stageId: string) =>
    Math.max(0, Math.min(lines.get(lineId) ?? 0, stages.get(stageId) ?? 0, parts.get(pair(lineId, stageId)) ?? 0));
  return { reserve, available };
}

export function openingFits(
  result: Pick<ContractResult, "terms" | "flows">,
  allocations: OpeningAllocation[],
): boolean {
  if (!allocations.length) return true;
  if (!result.terms.approved) return false;
  const budget = openingBudget(result);
  const seen = new Set<string>();
  for (const part of allocations) {
    const key = JSON.stringify([part.lineId, part.stageId]);
    if (
      seen.has(key) ||
      !money(part.amount) ||
      !part.amount ||
      part.amount > budget.available(part.lineId, part.stageId)
    )
      return false;
    seen.add(key);
    budget.reserve(part, part.amount);
  }
  return true;
}

export function checkOpeningAllocations(result: ContractResult) {
  if (!openingFits(result, result.plan.legacy?.allocations ?? []))
    throw Error("Сумма распределения сальдо превышает остаток по утверждённому графику или этапу.");
}

function validateTerms(terms: Terms, issues: Set<string>) {
  const { approved, stages, lines } = terms;
  if (!money(terms.amount) || (approved && !terms.amount)) issues.add("Проверьте сумму договора в копейках.");
  if (approved && !(terms.basis?.trim() && isDate(terms.date) && /^[A-Z]{3}$/.test(terms.currency))) {
    issues.add("Для утверждения нужны дата, валюта и основание условий.");
  }
  if (!uniqueIds(stages) || !uniqueIds(lines)) issues.add("Проверьте идентификаторы этапов и графика.");
  if (
    approved &&
    stages.some((s) => s.weight != null) &&
    (stages.some((s) => s.weight == null || !percent(s.weight)) ||
      Math.abs(sum(stages, (s) => s.weight ?? 0) - 100) > 1e-8)
  ) {
    issues.add("Сумма весов этапов должна равняться 100%.");
  }
  if (approved && (amount(stages) !== terms.amount || amount(lines) !== terms.amount)) {
    issues.add("Цена этапов и сумма графика должны совпадать с базой договора до копейки.");
  }
  for (const stage of stages) {
    if (!stage.name?.trim() || !money(stage.amount)) issues.add("Проверьте название и сумму этапа.");
    if (
      ![stage.start, stage.end, stage.actualStart, stage.actualEnd].every(validDate) ||
      (stage.start && stage.end && stage.start > stage.end) ||
      (stage.actualStart && stage.actualEnd && stage.actualStart > stage.actualEnd)
    )
      issues.add("Проверьте даты этапа.");
    if (
      approved &&
      sum(lines, (l) => sum(l.parts, (part) => (part.stageId === stage.id ? part.amount : 0))) !== stage.amount
    ) {
      issues.add("Распределения по графику не равны цене этапа «" + stage.name + "».");
    }
    if (!uniqueIds(stage.progress)) issues.add("Повтор записи о выполнении.");
    let previous = 0;
    for (const progress of [...stage.progress].sort((a, b) => a.date.localeCompare(b.date))) {
      if (!isDate(progress.date) || !percent(progress.percent))
        issues.add("Выполнение должно быть от 0 до 100% с корректной датой.");
      if (
        progress.tasks?.length &&
        progress.tasks.some((t) => !(t.weight > 0) || !Number.isFinite(t.weight) || !t.name?.trim())
      ) {
        issues.add("Укажите названия и положительные веса задач.");
      }
      if (progress.percent < (progress.previous ?? previous) && !progress.reason?.trim())
        issues.add("Укажите причину уменьшения выполнения.");
      previous = progress.percent;
    }
  }
  for (const line of lines) {
    if (!money(line.amount) || line.parts.some((p) => !money(p.amount)))
      issues.add("Проверьте суммы распределения графика.");
    if (!approved) continue;
    if (
      !line.amount ||
      line.amount !== amount(line.parts) ||
      line.parts.some((p) => !stages.some((s) => s.id === p.stageId))
    ) {
      issues.add("Распределите всю сумму строки графика по существующим этапам.");
    }
    if (![line.original, line.due, line.forecast].every(validDate)) issues.add("Проверьте дату платежа.");
    if (
      line.rule &&
      (!line.rule.events.length || !Number.isInteger(line.rule.days) || line.rule.days < 0 || line.rule.days > 36500)
    ) {
      issues.add("Проверьте событие и число дней отсрочки.");
    }
    if (!uniqueIds(line.changes) || line.changes.some((h) => !isDate(h.date) || !isDate(h.due) || !h.basis?.trim())) {
      issues.add("Для изменения срока нужны дата и основание.");
    }
  }
}

export function openingDateIssue(plan: PaymentPlan) {
  if (!validDate(plan.legacy?.asOf)) return "Проверьте дату входящего сальдо.";
  if (plan.legacy?.paidAmount && plan.legacy.asOf && !openingDateFor(plan))
    return "Дата входящего сальдо не может быть раньше даты фактической оплаты из исходной карточки.";
}

export function validatePlan(plan: PaymentPlan): string[] {
  const issues = new Set<string>();
  if (!plan.versions.length || !uniqueIds(plan.versions)) issues.add("Укажите уникальную версию условий.");
  if (!validDate(plan.reconciledAt)) issues.add("Проверьте дату сверки.");
  const dateIssue = openingDateIssue(plan);
  if (dateIssue) issues.add(dateIssue);
  if (
    plan.reconciled &&
    plan.reconciledAt &&
    plan.legacy?.paidAmount &&
    plan.legacy.asOf &&
    plan.legacy.asOf > plan.reconciledAt
  )
    issues.add("Дата сверки не может быть раньше даты входящего сальдо.");
  if (
    plan.legacy &&
    (!money(plan.legacy.paidAmount) ||
      !money(plan.legacy.replaced ?? 0) ||
      (plan.legacy.replaced ?? 0) > plan.legacy.paidAmount)
  )
    issues.add("Проверьте начальное сальдо.");
  for (const terms of plan.versions) validateTerms(terms, issues);
  if (!uniqueIds(plan.documents)) issues.add("Повтор идентификатора документа.");
  const stages = new Set(plan.versions.flatMap((t) => t.stages.map((s) => s.id)));
  const lines = new Set(plan.versions.flatMap((t) => t.lines.map((l) => l.id)));
  for (const doc of plan.documents) {
    if (
      !isDate(doc.date) ||
      [doc.accepted, doc.signed, doc.received, doc.sent].some((date) => !validDate(date) || (date && date < doc.date))
    ) {
      issues.add("Проверьте даты документа.");
    }
    if (
      !money(doc.amount) ||
      doc.parts.some((p) => !stages.has(p.stageId) || !money(p.amount)) ||
      amount(doc.parts) > doc.amount ||
      (doc.kind === "Счёт" && amount(doc.parts) !== doc.amount)
    ) {
      issues.add("Проверьте распределение суммы документа по этапам.");
    }
    if (doc.lineIds?.some((id) => !lines.has(id))) issues.add("Не найдена строка графика для документа.");
    if (doc.corrects && !plan.documents.some((d) => d.id === doc.corrects && d.id !== doc.id && d.date <= doc.date)) {
      issues.add("Уточните исходный документ корректировки.");
    }
  }
  const terms = termsAt(plan, "9999-12-31");
  const legacy = plan.legacy;
  if (legacy?.allocations?.length) {
    if (!isDate(legacy.asOf) || !terms?.approved)
      issues.add("Для распределения сальдо укажите дату и утвердите график.");
    if (amount(legacy.allocations) > legacy.paidAmount - (legacy.replaced ?? 0))
      issues.add("Распределено больше суммы входящего сальдо.");
    const assigned = new Set<string>();
    for (const part of legacy.allocations) {
      const key = JSON.stringify([part.lineId, part.stageId]);
      if (assigned.has(key)) issues.add("Повтор распределения сальдо на одну строку и этап.");
      assigned.add(key);
      const line = terms?.lines.find((l) => l.id === part.lineId);
      const limit = amount(line?.parts.filter((p) => p.stageId === part.stageId) ?? []);
      if (!money(part.amount) || !part.amount || part.amount > limit)
        issues.add("Проверьте строку графика, этап и сумму распределения сальдо.");
    }
  }
  if (terms?.approved) {
    const { accepted } = documentGroups(documentsAt(plan.documents, "9999-12-31"));
    for (const stage of terms.stages) {
      if (amount(accepted.flatMap((d) => d.parts.filter((p) => p.stageId === stage.id))) > stage.amount) {
        issues.add("Принятая сумма больше цены этапа «" + stage.name + "». Свяжите документы одной приёмки.");
      }
    }
  }
  return [...issues];
}

function key(a: Allocation) {
  return JSON.stringify([a.contractId, a.lineId || "", a.stageId || ""]);
}

function validateRefunds(source: Operation, refunds: Operation[], issues: Set<string>) {
  const sequence = [source, ...refunds];
  const cutoffs = new Set<string>();
  for (const op of sequence) {
    for (const revision of op.history ?? []) cutoffs.add(revision.date);
    for (const part of op.allocations) if (part.date && part.date > op.date) cutoffs.add(part.date);
  }
  // Нельзя вернуть долю назначения до того, как она была распределена,
  // или перенести уже возвращённую часть на другой договор.
  if (cutoffs.size) {
    for (const refund of refunds) cutoffs.add(refund.date);
    for (const date of cutoffs) {
      const [original, ...other] = operationsAt(sequence, date);
      if (original?.id === source.id && other.length) validateShares(original, other, issues);
    }
  }
  validateShares(source, refunds, issues);
}

function validateShares(source: Operation, refunds: Operation[], issues: Set<string>) {
  const used = new Map<string, number>();
  for (const part of source.allocations) used.set(key(part), (used.get(key(part)) ?? 0) + part.amount);
  let free = source.amount - amount(source.allocations);
  for (const refund of refunds) {
    if (
      source.refundOf ||
      source.date > refund.date ||
      source.currency !== refund.currency ||
      source.payer !== refund.payer ||
      source.recipient !== refund.recipient ||
      !refund.reason?.trim()
    ) {
      issues.add("Уточните исходное поступление, дату, стороны и причину возврата.");
    }
    for (const part of refund.allocations) used.set(key(part), (used.get(key(part)) ?? 0) - part.amount);
    free -= refund.amount - amount(refund.allocations);
  }
  if (free < 0 || [...used.values()].some((value) => value < 0))
    issues.add("Возврат превышает доступный остаток исходного платежа или его распределения.");
}

/** Validate the full journal before a single atomic mutation. The UI can pass
 * just the active registry, so references to an archived contract are left to
 * the storage layer, which owns both active and archived IDs. */
export function validateOperations(operations: Operation[], records: ContractRecord[]): string[] {
  const issues = new Set<string>();
  const byContract = new Map(records.map((r) => [r.id, { record: r, plan: r.payload.payments ?? defaultPlan(r) }]));
  const active = operations.filter((o) => !o.cancelled);
  const byId = new Map(active.map((o) => [o.id, o]));
  if (!uniqueIds(operations)) issues.add("Платёж с таким ID уже существует.");
  const imported = new Set<string>(),
    allocations = new Set<string>();
  const refunds = new Map<string, Operation[]>();
  const restored = new Map<string, number>();
  for (const op of active) {
    if (!op.confirmation?.trim() || !isDate(op.date) || !money(op.amount) || !op.amount) {
      issues.add("Укажите дату, положительную сумму и подтверждение поступления.");
    }
    if (!op.payer?.trim() || !op.recipient?.trim() || !/^[A-Z]{3}$/.test(op.currency))
      issues.add("Проверьте стороны и валюту платежа.");
    if (op.externalId) {
      const ext = JSON.stringify([op.source || "", op.account || "", op.externalId]);
      if (imported.has(ext)) issues.add("В источнике и на этом счёте уже есть такой внешний ID.");
      imported.add(ext);
    }
    if (op.refundOf) {
      const rows = refunds.get(op.refundOf) ?? [];
      rows.push(op);
      refunds.set(op.refundOf, rows);
    }
    let previous = op.date;
    for (const change of op.history ?? []) {
      if (
        !isDate(change.date) ||
        change.date < previous ||
        !change.reason?.trim() ||
        !uniqueIds(change.allocations) ||
        change.allocations.some(
          (a) =>
            !money(a.amount) ||
            !a.amount ||
            !a.contractId ||
            !validDate(a.date) ||
            (a.date && (a.date < op.date || a.date > change.date)),
        ) ||
        amount(change.allocations) > op.amount
      ) {
        issues.add("Проверьте дату, причину и сумму перераспределения.");
      }
      previous = change.date;
    }
    if (amount(op.allocations) > op.amount) issues.add("Сумма распределений превышает сумму платежа.");
    const parties = new Set<string>();
    for (const a of op.allocations) {
      if (!a.id || allocations.has(a.id)) issues.add("Повтор идентификатора распределения.");
      allocations.add(a.id);
      if (!a.contractId || !money(a.amount) || !a.amount || !validDate(a.date) || (a.date && a.date < op.date)) {
        issues.add("Проверьте договор, сумму и дату распределения.");
      }
      const entry = byContract.get(a.contractId);
      if (!entry) continue;
      const { record, plan } = entry;
      if (op.replacesOpening && plan.legacy?.asOf && op.date <= plan.legacy.asOf) {
        const previous = restored.get(record.id) ?? plan.legacy.replaced ?? 0;
        restored.set(record.id, previous + (op.refundOf ? -a.amount : a.amount));
      }
      const c = record.payload;
      parties.add(
        JSON.stringify([c.customerCompanyId || c.customer, c.performingLegalEntityId || c.performingLegalEntity]),
      );
      const terms = termsAt(plan, a.date || op.date) ?? plan.versions[0];
      if (
        !terms ||
        op.currency !== terms.currency ||
        ![c.customerCompanyId, c.customer].includes(op.payer) ||
        ![c.performingLegalEntityId, c.performingLegalEntity].includes(op.recipient)
      ) {
        issues.add("У платежа и договора не совпадают плательщик, получатель или валюта.");
      }
      if (a.stageId && !plan.versions.some((t) => t.stages.some((s) => s.id === a.stageId)))
        issues.add("Этап распределения не найден.");
      if (
        a.lineId &&
        !plan.versions.some((t) =>
          t.lines.some((l) => l.id === a.lineId && (!a.stageId || l.parts.some((p) => p.stageId === a.stageId))),
        )
      ) {
        issues.add("Строка графика не найдена или не связана с этапом.");
      }
    }
    if (parties.size > 1) issues.add("Разделить платёж можно только между договорами одного плательщика и получателя.");
  }
  for (const [id, value] of restored) {
    const legacy = byContract.get(id)!.plan.legacy!;
    if (value < 0 || value > legacy.paidAmount)
      issues.add("Сумма операций, заменяющих входящее сальдо, выходит за его пределы.");
    else if (amount(legacy.allocations ?? []) > legacy.paidAmount - value)
      issues.add("Сумма уже распределена по этапам. Сначала уменьшите распределение сальдо.");
  }
  for (const [id, rows] of refunds) {
    const source = byId.get(id);
    if (!source) issues.add("Поступление для возврата не найдено или отменено.");
    else validateRefunds(source, rows, issues);
  }
  return [...issues];
}
