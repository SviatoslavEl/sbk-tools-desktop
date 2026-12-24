import type { ContractData } from "./types";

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

export function contractChecks(item: ContractData): ContractCheck[] {
  const checks: ContractCheck[] = [];
  if (item.startDate && item.endDate && item.endDate < item.startDate)
    checks.push({ code: "date-order", severity: "error", message: "Дата окончания раньше даты начала." });
  const full = effectiveAmount(item),
    { outstanding, overpayment } = contractBalance(item);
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

export function contractBalance(item: ContractData) {
  const total = cents(effectiveAmount(item)),
    paid = cents(item.paidAmount);
  if (total === null || paid === null) return { outstanding: null, overpayment: null };
  return { outstanding: Math.max(0, total - paid) / 100, overpayment: Math.max(0, paid - total) / 100 };
}
