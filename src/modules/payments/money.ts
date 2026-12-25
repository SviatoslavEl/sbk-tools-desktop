/** Ввод в единицах валюты, хранение в сотых долях. Не округлять ошибочный ввод молча. */
export function parseMoney(value: string | number | undefined | null): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Allow insignificant floating point noise in legacy totals, not a third decimal digit.
    const normalized = value.toFixed(2);
    if (Math.abs(value - Number(normalized)) > 1e-8) return null;
    value = normalized;
  }
  if (typeof value !== "string") return null;
  const parts =
    /^([−+-]?)(\d+|\d{1,3}(?:[ \u00a0\u2007\u2009\u202f]\d{3})+)(?:[.,](\d{1,2}))?(?:\s*(?:₽|руб\.?|RUB))?$/iu.exec(
      value.trim(),
    );
  if (!parts) return null;
  const cents = Number(parts[2].replace(/\s/g, "") + (parts[3] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return cents && ["−", "-"].includes(parts[1]) ? -cents : cents;
}

export function formatMoney(cents: number | null | undefined, currency = "RUB"): string {
  if (cents == null || !Number.isSafeInteger(cents)) return "Нет данных";
  const digits = Math.abs(cents).toString().padStart(3, "0");
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
  const label = currency === "RUB" ? "₽" : currency;
  return (cents < 0 ? "-" : "") + whole + "," + digits.slice(-2) + (label ? "\u00a0" + label : "");
}

/** Keep digit groups readable even in large bold WebKit dashboard labels. */
export function formatChartMoney(cents: number | null | undefined, currency = "RUB"): string {
  return formatMoney(cents, currency).replace(/\u202f/g, "\u00a0");
}

/** Неравные веса могут быть заданы процентами, ценами или трудозатратами. */
export function weightedParts(cents: number, weights: number[]): number[] {
  if (!Number.isSafeInteger(cents) || !weights.length || weights.some((x) => !Number.isFinite(x) || x < 0)) return [];
  const total = weights.reduce((s, x) => s + x, 0);
  if (!(total > 0) || !Number.isFinite(total)) return [];
  const last = weights.reduce((index, w, i) => (w > 0 ? i : index), -1);
  let balance = Math.abs(cents);
  return weights.map((weight, i) => {
    const part = i === last ? balance : Math.min(balance, Math.round((Math.abs(cents) * weight) / total));
    balance -= part;
    return part === 0 ? 0 : part * Math.sign(cents);
  });
}

export function equalParts(cents: number, count: number): number[] {
  if (!Number.isInteger(count) || count < 1 || count > 10000) return [];
  return weightedParts(cents, Array<number>(count).fill(1));
}
