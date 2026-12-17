// The solver searches prices up to the same limit as the chat calculator.
export const MAX_AMOUNT = 1_000_000_000_000;
export const AMOUNT_RANGE = "Укажите сумму от 0 до 1 000 000 000 000 ₽.";

export function amountIssue(value: number | string): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_AMOUNT) return AMOUNT_RANGE;
  if (typeof value === "string" ? (value.split(".")[1]?.length ?? 0) > 2
      : Math.round(numeric * 100) / 100 !== numeric) {
    return "Укажите не больше двух знаков после запятой.";
  }
  return "";
}
