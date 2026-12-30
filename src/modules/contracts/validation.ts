import { paymentProjection } from "./paymentGuard";
import type { ContractData } from "./types";

import { todayIso } from "../payments/calendar";
import { openingDateFor, receiptsAt, termsAt } from "../payments/terms";
import { currencyLabel } from "./contractAmount";

export function cents(value?: number | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const n = Math.round(value * 100);
  return Number.isSafeInteger(n) && Math.abs(value * 100 - n) < 0.001 ? n : null;
}

/** adjustedAmount stores the current agreed price, never the delta or frame limit. */
export function effectiveAmount(c: ContractData) {
  const value = cents(c.adjustedAmount ?? c.amount);
  return value === null ? null : value / 100;
}

export interface ContractCheck {
  code: string;
  severity: "warning" | "error";
  message: string;
}

export function contractChecks(item: ContractData, date?:string): ContractCheck[] {
  const checks: ContractCheck[] = [];
  if (item.startDate && item.endDate && item.endDate < item.startDate)
    checks.push({ code: "date-order", severity: "error", message: "Дата окончания раньше даты начала." });
  const full = effectiveAmount(item),
    { outstanding, overpayment } = contractBalance(item,date);
  if (full === null || cents(item.amount) === null)
    checks.push({
      code: "invalid-price",
      severity: "error",
      message: "Проверьте исходную и действующую цены. Укажите неотрицательную сумму с точностью до копейки.",
    });
  if (cents(item.paidAmount) === null)
    checks.push({ code: "invalid-payment", severity: "error", message: "Проверьте сумму оплаты." });
  if (overpayment != null && overpayment > 0)
    checks.push({
      code: "overpayment",
      severity: "warning",
      message: `Переплата ${overpayment.toLocaleString("ru-RU")} ${currencyLabel(item.currency)}.`,
    });
  // Detailed schedules reconcile independent events. A past payment followed
  // by a full refund, for example, leaves a date but no net income.
  if (item.payments) {
    if (outstanding === null) checks.push({
      code:"payment-review", severity:"warning",
      message:"В разделе «Этапы и оплаты» проверьте базу, валюту и сверку поступлений."
    });
    return checks;
  }
  if (item.paymentStatus === "Полностью оплачено" && full !== 0 && item.paidAmount <= 0)
    checks.push({
      code: "paid-zero",
      severity: "error",
      message: "Указана полная оплата, но оплаченная сумма равна нулю.",
    });
  else if (item.paymentStatus === "Полностью оплачено" && outstanding)
    checks.push({
      code: "unpaid",
      severity: "warning",
      message: "Оплачено меньше действующей цены договора.",
    });
  if (item.paymentStatus === "Просрочено" && !item.paymentPlannedDate)
    checks.push({
      code: "overdue-no-date",
      severity: "error",
      message: "Для просроченной оплаты не указана плановая дата.",
    });
  if (item.paymentStatus === "Не выставлено" && item.paymentActualDate)
    checks.push({
      code: "actual-not-issued",
      severity: "error",
      message: "Указана фактическая оплата при статусе «Не выставлено».",
    });
  if (item.actsStatus === "Подписаны полностью" && item.stage === "Подготовка")
    checks.push({
      code: "acts-preparation",
      severity: "error",
      message: "Акты полностью подписаны, хотя договор ещё на стадии подготовки.",
    });
  return checks;
}

export function confirmedPaymentBase(item:ContractData, date?:string) {
  const plan=item.payments;
  if (!plan) return cents(effectiveAmount(item));
  const projection=paymentProjection(item);
  if (projection) return !date || date === projection.day ? projection.base : null;
  const day=date||todayIso();
  const terms=termsAt(plan,day);
  if (!terms?.approved || terms.amount<=0 || !Number.isSafeInteger(terms.amount) || !terms.currency ||
      (item.currency && item.currency.trim().toUpperCase() !== terms.currency) ||
      !receiptsAt(plan,day).checked) return null;
  return terms.amount;
}

export function contractBalance(item: ContractData, date?:string) {
  const total = confirmedPaymentBase(item, date);
  const plan = item.payments;
  let paid = cents(item.paidAmount);
  if (date && plan && !paymentProjection(item)) {
    // A stored card has only the latest total and the original dated opening balance.
    // Other historical totals must come from currentContracts with the ledger for that day.
    if (plan.legacy?.paidAmount && openingDateFor(plan) === date) {
      const { paidAmount, replaced } = plan.legacy;
      paid = !replaced && paidAmount > 0 && Number.isSafeInteger(paidAmount) ? paidAmount : null;
    } else if (item.paymentActualDate > date || (plan.reconciledAt && plan.reconciledAt > date) ||
        plan.pendingReconciliations?.some(day => day > date)) {
      paid = null;
    }
  }
  if (total === null || paid === null) return { outstanding: null, overpayment: null };
  return { outstanding: Math.max(0, total - paid) / 100, overpayment: Math.max(0, paid - total) / 100 };
}
