import { contractNumber } from "./contractLabel";
import { isDate } from "./calendar";
import { parseMoney } from "./money";
import type { Basis, ContractRecord, Operation, PaymentPlan, Terms } from "./types";

/**
 * A virtual projection: no UUID, update, conversion of old statuses into confirmed
 * events, or implicit reconciliation. IDs survive the first real payment.
 */
export function defaultPlan(record: ContractRecord): PaymentPlan {
  const c = record.payload;
  const number = contractNumber(c.number);
  const price = parseMoney(c.adjustedAmount ?? c.amount);
  const own = parseMoney(c.ourShareAmount);
  const amount = Math.max(0, own || price || 0);
  const ambiguous = !!own && own !== price;
  const stageId = "whole-" + record.id;
  const currency = c.currency?.trim().toUpperCase() || "";
  const date = isDate(c.date) ? c.date : "";
  const paidAmount = parseMoney(c.paidAmount) ?? 0;
  // A transferred total contains no approval of the suggested schedule.
  // Previously saved versions keep their own explicit approval state.
  const approved = !paidAmount && !!date && !!amount && !ambiguous && !!currency;
  return {
    reconciled: false,
    limit: parseMoney(c.frameLimit) ?? undefined,
    versions: [
      {
        id: "original-" + record.id,
        date,
        basis: "Карточка договора" + (number ? " № " + number : ""),
        amount,
        currency,
        approved,
        vat: c.taxBase ? { gross: "С НДС", net: "Без НДС", exempt: "Не облагается НДС" }[c.taxBase] : undefined,
        stages: [
          {
            id: stageId,
            amount,
            name: "Весь договор",
            manager: c.responsible,
            progress: [],
            start: c.startDate,
            end: c.endDate,
            assignment: c.assignmentId,
            scope: c.workScope,
          },
        ],
        lines: amount
          ? [
              {
                id: "balance-" + record.id,
                amount,
                kind: "Расчёт",
                parts: [{ stageId, amount }],
                changes: [],
                original: c.paymentPlannedDate || undefined,
                due: c.paymentPlannedDate || undefined,
              },
            ]
          : [],
      },
    ],
    documents: [],
    legacy: {
      source: "Реестр опыта",
      paidAmount,
      actsStatus: c.actsStatus,
      paymentStatus: c.paymentStatus,
      paymentPlannedDate: c.paymentPlannedDate,
      paymentActualDate: c.paymentActualDate,
    },
  };
}

export function termsAt(plan: PaymentPlan, date: string) {
  let draft: Terms | undefined;
  let approved: Terms | undefined;
  for (const terms of plan.versions) {
    if (terms.date > date) continue;
    if (terms.approved) {
      if (!approved || approved.date <= terms.date) approved = terms;
    } else if (!draft || draft.date <= terms.date) draft = terms;
  }
  return approved ?? draft;
}

/** Keep actual checkpoints for historical reports. Withdrawing confirmation
 * or correcting the opening date invalidates the previous checkpoints. */
export function reconcilePlan(plan: PaymentPlan, asOf: string, confirmed: boolean, date: string): PaymentPlan {
  const legacy = plan.legacy ? { ...plan.legacy, asOf: asOf || undefined } : undefined;
  const prior = confirmed && plan.reconciled && plan.legacy?.asOf === legacy?.asOf
    ? [...new Set([...(plan.priorReconciliations ?? []), plan.reconciledAt].filter(isDate))]
        .filter((d) => d < date).sort()
    : [];
  const pending = plan.pendingReconciliations?.filter((day) => !confirmed || day !== date);
  return {
    ...plan,
    legacy,
    reconciled: confirmed,
    pendingReconciliations: pending?.length ? pending : undefined,
    reconciledAt: confirmed ? date : undefined,
    priorReconciliations: prior.length ? prior : undefined,
  };
}

/** A balance cannot attest to a payment which had not happened yet. */
export function openingDateFor(plan: PaymentPlan) {
  const { asOf, paymentActualDate } = plan.legacy ?? {};
  return isDate(asOf) && (!isDate(paymentActualDate) || paymentActualDate <= asOf) ? asOf : undefined;
}

/** Before dated reconciliation, a journal with no opening balance only
 * carried a flag. Never infer a verification date from a bank or balance date. */
export function receiptsAt(plan: PaymentPlan, date: string) {
  const asOf = plan.legacy?.paidAmount ? openingDateFor(plan) : undefined;
  const verified = plan.reconciledAt;
  const checkedThrough = plan.reconciled && isDate(verified)
    ? verified <= date ? verified : plan.priorReconciliations?.filter((d) => isDate(d) && d <= date).sort().pop()
    : undefined;
  const openingValid = !plan.legacy?.paidAmount ||
    (isDate(asOf) && asOf <= date && !!checkedThrough && asOf <= checkedThrough);
  const undatedJournal = verified === undefined && !plan.legacy?.paidAmount;
  return {
    checkedThrough,
    checked: plan.reconciled && openingValid && (undatedJournal || checkedThrough === date),
  };
}

export function needsRecheck(plan: PaymentPlan, date: string, checkedThrough?: string) {
  return plan.pendingReconciliations?.some((day) => day <= date && (!checkedThrough || day > checkedThrough));
}

function allocationsAt(op: Operation, date: string) {
  const next = op.history?.find((h) => h.date > date);
  return (next?.allocations ?? op.allocations).filter((part) => !part.date || part.date <= date);
}

export function operationsAt(operations: Operation[], date: string): Operation[] {
  return operations
    .filter((op) => !op.cancelled && isDate(op.date) && op.date <= date)
    .map((op) => ({ ...op, history: op.history?.filter((h) => h.date <= date), allocations: allocationsAt(op, date) }));
}

/** Compare only changed receipts, at their allocation as of each actual checkpoint.
 * Detail replacing an opening balance does not change the contract total. */
export function invalidateReceipts(
  plan: PaymentPlan,
  id: string,
  changes: [Operation | undefined, Operation][],
  today: string,
): PaymentPlan {
  if (!plan.reconciled) return plan;
  const opening = plan.legacy?.paidAmount && openingDateFor(plan);
  function share(op: Operation | undefined, date: string) {
    if (!op || op.cancelled || op.date > date || (opening && op.replacesOpening && op.date <= opening)) return 0;
    return allocationsAt(op, date).reduce((sum, a) => sum + (a.contractId === id ? a.amount : 0), 0);
  }
  const changed = (day: string) => changes.some(([old, next]) => share(old, day) !== share(next, day));
  // Older journals had no date. Never invent one to keep a stale approval.
  if (!plan.reconciledAt) return changed(today) ? { ...plan, reconciled: false } : plan;
  const kept: string[] = [];
  const pending = new Set(plan.pendingReconciliations);
  for (const day of [...(plan.priorReconciliations ?? []), plan.reconciledAt]) {
    if (changed(day)) pending.add(day);
    else kept.push(day);
  }
  const reconciledAt = kept.pop();
  return {
    ...plan,
    reconciled: !!reconciledAt,
    reconciledAt,
    priorReconciliations: kept.length ? kept : undefined,
    pendingReconciliations: pending.size ? [...pending].sort() : undefined,
  };
}

/** Corrections replace rather than add to the accepted quantity. Preserve the
 * version that was effective on the date of the report. */
export function documentsAt(documents: Basis[], date: string): Basis[] {
  const present = documents
    .filter((doc) => doc.date <= date)
    .map((doc) => ({
      ...doc,
      sent: doc.sent && doc.sent <= date ? doc.sent : undefined,
      signed: doc.signed && doc.signed <= date ? doc.signed : undefined,
      accepted: doc.accepted && doc.accepted <= date ? doc.accepted : undefined,
      received: doc.received && doc.received <= date ? doc.received : undefined,
    }));
  const replaced = new Set(present.filter((d) => d.accepted || d.kind === "Счёт").map((d) => d.corrects));
  return present.filter((d) => !replaced.has(d.id));
}
