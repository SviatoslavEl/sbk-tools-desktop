// The solver searches prices up to the same limit as the chat calculator.
export const MAX_AMOUNT = 1_000_000_000_000;
export const AMOUNT_RANGE = "Укажите сумму от 0 до 1 000 000 000 000 ₽.";

export function amountIssue(value: number | string, decimals: 2 | 4 = 2): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > MAX_AMOUNT) return AMOUNT_RANGE;
  if (typeof value === "string" ? (value.split(".")[1]?.length ?? 0) > decimals
      : Math.round(numeric * 10 ** decimals) / 10 ** decimals !== numeric) {
    return decimals === 4 ? "Укажите не больше четырёх знаков после запятой." : "Укажите не больше двух знаков после запятой.";
  }
  return "";
}
