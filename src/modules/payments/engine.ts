import type { ContractData } from "../contracts/types";
import { addDays, isDate } from "./calendar";
import { buildLines, distributeOverdue, documentGroups, isAcceptance, progressAt, sum } from "./obligations";
import { defaultPlan, documentsAt, operationsAt, termsAt } from "./terms";
import type {
  Basis,
  ContractRecord,
  ContractResult,
  Flow,
  Line,
  LineResult,
  Operation,
  PaymentQuery,
  Snapshot,
  StageResult,
  Totals,
} from "./types";

export { defaultPlan } from "./terms";
export { validatePlan, validateOperations } from "./invariants";

/** Первоначальные условия с событиями, ставшими известными на дату среза.
 * Допсоглашения и обещания не переписывают этот план задним числом. */
export function originalLines(c: ContractResult, date: string): Line[] {
  const first = c.plan.versions
    .filter((t) => t.approved && t.date <= date)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!first) return [];
  const original = first.lines.map((line) => ({
    ...line,
    changes: [],
    forecast: undefined,
    due: line.original || line.due,
  }));
  if (!original.some((l) => l.rule)) return original;
  return buildLines(
    { ...first, lines: original },
    date,
    c.record.payload.date,
    c.record.payload.responsible,
    c.stages,
    c.documents,
    c.flows,
    false,
    0,
  );
}

function firstAction(lines: LineResult[]) {
  const priority = (l: LineResult) =>
    l.overdue ? 0 : l.needsAllocation ? 1 : l.status === "Срок сегодня" ? 2 : l.toBill || !l.due ? 3 : 4;
  return lines
    .filter((l) => l.remaining > 0)
    .sort((a, b) => priority(a) - priority(b) || (a.due || "9999").localeCompare(b.due || "9999"))[0];
}

function acceptedAtStage(docs: Basis[], id: string) {
  return sum(docs, (d) => sum(d.parts, (p) => (p.stageId === id ? p.amount : 0)));
}

function calculateContract(record: ContractRecord, entries: Flow[], query: PaymentQuery): ContractResult {
  const { date, from, to } = query;
  const c = record.payload;
  const plan = c.payments ?? defaultPlan(record);
  const current = termsAt(plan, date);
  const terms = current ?? { ...plan.versions[0], amount: 0, approved: false, lines: [], stages: [] };
  const { currency } = terms;
  const issues: string[] = [];
  if (!current) issues.push("На отчётную дату нет действующих условий");
  if (!currency) issues.push("Уточнить валюту договора");
  if (!terms.approved) issues.push("Подтвердить базу и утвердить график");
  if (!terms.amount) issues.push("Уточнить цену");
  const usable = terms.approved && terms.amount > 0 && !!currency;
  const base = usable ? terms.amount : 0;

  // Unknown legacy dates never produce invented transactions. Restore the
  // detail of a reconciliation balance exactly once, and only on explicit match.
  const legacy = plan.legacy;
  const openingDate = legacy?.asOf;
  const hasOpening = !!legacy?.paidAmount;
  const knownOpening = hasOpening && isDate(openingDate) && openingDate <= date;
  const unreconciled = hasOpening && !knownOpening;
  if (unreconciled)
    issues.push(!openingDate ? "История не детализирована. Уточнить дату сальдо" : "Срез раньше исходного сальдо");
  let replaced = legacy?.replaced ?? 0;
  let collision = false;
  const flows = entries.filter((f) => {
    if (f.operation.currency !== currency) {
      issues.push("Валюта поступления не совпадает с договором");
      return false;
    }
    if (knownOpening && f.date <= openingDate) {
      if (!f.operation.replacesOpening) {
        collision = true;
        return false;
      }
      replaced += f.amount;
    }
    return true;
  });
  if (knownOpening && (replaced < 0 || replaced > legacy!.paidAmount)) collision = true;
  const opening = knownOpening ? Math.max(0, legacy!.paidAmount - replaced) : 0;
  if (collision) issues.push("Сверить прежнее сальдо с выпиской");
  const paid = opening + sum(flows, (f) => f.amount);
  const checked =
    usable && plan.reconciled && (!plan.reconciledAt || plan.reconciledAt <= date) && !collision && !unreconciled;
  if (!checked) issues.push("Поступления не сверены");
  const dates = flows
    .filter((f) => f.amount > 0)
    .map((f) => f.date)
    .sort();
  const documents = documentsAt(plan.documents, date);
  const { accepted: acts, invoices } = documentGroups(documents);

  const stages: StageResult[] = terms.stages.map((stage) => {
    const paid = sum(flows, (f) => (f.allocation.stageId === stage.id ? f.amount : 0));
    return {
      ...stage,
      ...progressAt(stage, date),
      paid,
      remaining: Math.max(0, stage.amount - paid),
      accepted: acceptedAtStage(acts, stage.id),
      billed: acceptedAtStage(invoices, stage.id),
      overdue: 0,
      action: "",
    };
  });
  const unallocated = paid - sum(stages, (s) => s.paid);
  const unmatched =
    opening +
    sum(flows, (f) =>
      !terms.lines.some((l) => l.id === f.allocation.lineId) && !terms.stages.some((s) => s.id === f.allocation.stageId)
        ? f.amount
        : 0,
    );
  const lines = buildLines(terms, date, c.date, c.responsible, stages, documents, flows, checked, unmatched);
  const open = sum(lines, (l) => l.remaining);
  if (unallocated > 0) issues.push("Не распределено по этапам");
  if (lines.some((l) => l.needsAllocation)) issues.push("Требует распределения по графику");
  if (open !== Math.max(0, base - paid) && open > 0 && checked)
    issues.push("Сверить открытые строки с остатком договора");
  if (lines.some((l) => !l.due && l.remaining)) issues.push("Уточнить срок платежа");

  distributeOverdue(stages, lines, flows);
  for (const stage of stages) {
    const scope = lines.filter((l) => l.parts.some((p) => p.stageId === stage.id) && l.remaining > 0);
    stage.due = scope
      .map((l) => l.due)
      .filter(isDate)
      .sort()[0];
    stage.action = firstAction(scope)?.action || "";
  }
  const weights = stages.some((s) => s.weight != null);
  const progressKnown = usable && stages.length && stages.every((s) => s.percent !== null);
  const progressPct = progressKnown
    ? sum(stages, (s) => (s.percent ?? 0) * (weights ? (s.weight ?? 0) / 100 : s.amount / base))
    : null;
  const performed = Math.round(sum(stages, (s) => (s.amount * (s.percent ?? 0)) / 100));
  const accepted = sum(acts, (doc) => sum(doc.parts, (p) => p.amount));
  const billed = sum(invoices, (doc) => sum(doc.parts, (p) => p.amount));
  const acceptanceKnown =
    usable &&
    (acts.length > 0 ||
      (!!c.payments && (!legacy || ["Подготовлены", "Направлены", "Не подготовлены"].includes(legacy.actsStatus))));
  if (accepted > base && usable) issues.push("Сумма приёмки превышает базу");
  if (!acceptanceKnown && legacy?.actsStatus?.includes("Подписаны"))
    issues.push("Уточнить суммы и даты приёмки по актам");
  const upcomingEnd = addDays(date, 29);
  const overdue = sum(lines, (l) => l.overdue);
  const relevant = lines
    .filter((l) => l.remaining && l.due)
    .map((l) => l.due!)
    .sort();
  const pending = documents.find((d) => isAcceptance(d) && (d.sent || d.signed) && !d.accepted);
  const next = firstAction(lines);
  const action =
    next?.overdue || next?.needsAllocation
      ? next.action
      : pending
        ? "Получить ответную подпись по " + (pending.kind === "Акт" ? "акту" : pending.kind)
        : issues[0] && (!checked || !usable)
          ? issues[0]
          : next?.action || issues[0] || "";
  return {
    id: record.id,
    record,
    plan,
    terms,
    currency,
    base,
    stages,
    lines,
    documents,
    flows,
    unallocated,
    open,
    issues,
    action,
    excluded: record.archived || !current,
    needsReview: issues.length > 0,
    lastPayment: dates[dates.length - 1],
    firstOverdue: lines
      .filter((l) => l.overdue)
      .map((l) => l.due!)
      .sort()[0],
    nextDue: relevant.find((d) => d >= date),
    performed,
    progressPct,
    accepted,
    acceptedPct: acceptanceKnown ? (accepted * 100) / base : null,
    billed,
    paid,
    paidPct: checked ? (paid * 100) / base : null,
    remaining: usable ? Math.max(0, base - paid) : 0,
    excess: usable ? Math.max(0, paid - base) : 0,
    overdue,
    upcoming: checked
      ? sum(lines, (l) => (!l.needsAllocation && l.due && l.due >= date && l.due <= upcomingEnd ? l.remaining : 0))
      : 0,
    turnover: sum(flows, (f) => (f.date >= from && f.date <= to ? f.amount : 0)),
  };
}

function groupContracts(contracts: ContractResult[]) {
  const index = new Map(contracts.filter((c) => !c.excluded).map((c) => [c.id, c]));
  const parents = new Map<ContractResult, ContractResult[]>();
  for (const c of index.values()) {
    if (!c.plan.parentId) continue;
    const parent = index.get(c.plan.parentId);
    if (!parent || parent.plan.parentId || parent.currency !== c.currency) {
      c.issues.push("Проверьте связь с рамочным договором и валюту");
      c.needsReview = true;
      continue;
    }
    const items = parents.get(parent) ?? [];
    items.push(c);
    parents.set(parent, items);
  }
  for (const [parent, children] of parents) {
    parent.groupTotal = sum(children, (c) => c.base);
    if (parent.plan.groupBy === "parent")
      children.forEach((c) => {
        c.excluded = true;
      });
    else parent.excluded = true;
  }
}

export function summarize(contracts: ContractResult[]): Totals[] {
  const groups = new Map<string, ContractResult[]>();
  for (const c of contracts) {
    if (c.excluded) continue;
    const group = groups.get(c.currency) ?? [];
    group.push(c);
    groups.set(c.currency, group);
  }
  return [...groups].map(([currency, rows]) => {
    const measure = (key: "progressPct" | "acceptedPct" | "paidPct") => {
      const known = rows.filter((c) => c[key] != null);
      const base = sum(known, (c) => c.base);
      const numerator =
        key === "progressPct"
          ? sum(known, (c) => c.progressPct! * c.base)
          : 100 * sum(known, (c) => (key === "acceptedPct" ? c.accepted : c.paid));
      return { base, pct: base ? numerator / base : null, count: known.length };
    };
    const progress = measure("progressPct"),
      acceptance = measure("acceptedPct"),
      payment = measure("paidPct");
    return {
      currency,
      count: rows.length,
      checked: payment.count,
      base: sum(rows, (c) => c.base),
      performed: sum(rows, (c) => c.performed),
      progressBase: progress.base,
      progressPct: progress.pct,
      accepted: sum(rows, (c) => c.accepted),
      acceptedPct: acceptance.pct,
      acceptedBase: acceptance.base,
      paid: sum(rows, (c) => c.paid),
      paidPct: payment.pct,
      paidBase: payment.base,
      remaining: sum(rows, (c) => (c.paidPct == null ? 0 : c.remaining)),
      overdue: sum(rows, (c) => c.overdue),
      excess: sum(rows, (c) => c.excess),
      upcoming: sum(rows, (c) => c.upcoming),
      billed: sum(rows, (c) => c.billed),
      turnover: sum(rows, (c) => c.turnover),
    };
  });
}

export function calculatePayments(records: ContractRecord[], operations: Operation[], query: PaymentQuery): Snapshot {
  const journal = operationsAt(operations, query.date);
  const index = new Map<string, Flow[]>();
  const seen = new Set<string>();
  for (const operation of journal) {
    if (!operation.confirmation?.trim() || seen.has(operation.id)) continue;
    seen.add(operation.id);
    for (const allocation of operation.allocations) {
      const flows = index.get(allocation.contractId) ?? [];
      flows.push({
        id: allocation.id,
        date: operation.date,
        operation,
        allocation,
        amount: operation.refundOf ? -allocation.amount : allocation.amount,
      });
      index.set(allocation.contractId, flows);
    }
  }
  const contracts = records.map((record) => calculateContract(record, index.get(record.id) ?? [], query));
  groupContracts(contracts);
  return {
    date: query.date,
    from: query.from,
    to: query.to,
    contracts,
    operations: journal,
    totals: summarize(contracts),
  };
}

export function compatible(result: ContractResult): Partial<ContractData> {
  const c = result.record.payload;
  if (!c.payments && !result.flows.length) return {};
  const legacy = result.plan.legacy;
  const paidKnown = result.flows.length > 0 || result.paidPct != null || !!legacy?.asOf;
  const sent = result.documents.some((doc) => isAcceptance(doc) && doc.sent && !doc.accepted);
  const actsStatus = result.accepted
    ? result.accepted >= result.base && result.base > 0
      ? "Подписаны полностью"
      : "Подписаны частично"
    : sent
      ? "Направлены"
      : c.actsStatus;
  const paymentStatus = result.overdue
    ? "Просрочено"
    : result.paid && result.paid >= result.base && result.base
      ? "Полностью оплачено"
      : result.paid
        ? "Частично оплачено"
        : result.billed || result.lines.some((l) => !!l.due)
          ? "Ожидается"
          : "Не выставлено";
  return {
    paidAmount: paidKnown ? result.paid / 100 : (legacy?.paidAmount ?? 0) / 100,
    paymentStatus: paidKnown
      ? paymentStatus
      : (legacy?.paymentStatus as ContractData["paymentStatus"]) || c.paymentStatus,
    paymentPlannedDate:
      result.lines
        .filter((l) => l.remaining > 0)
        .map((l) => l.due)
        .filter(isDate)
        .sort()[0] || "",
    paymentActualDate: result.lastPayment || (!paidKnown ? legacy?.paymentActualDate || "" : ""),
    actsStatus,
  };
}
