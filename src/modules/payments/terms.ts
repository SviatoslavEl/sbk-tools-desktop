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
  const approved = !!date && !!amount && !ambiguous && !!currency;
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
      paidAmount: parseMoney(c.paidAmount) ?? 0,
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

export function operationsAt(operations: Operation[], date: string): Operation[] {
  return operations
    .filter((op) => !op.cancelled && isDate(op.date) && op.date <= date)
    .map((op) => {
      const next = op.history?.find((h) => h.date > date);
      const allocations = (next?.allocations ?? op.allocations).filter((part) => !part.date || part.date <= date);
      return { ...op, history: op.history?.filter((h) => h.date <= date), allocations };
    });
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
