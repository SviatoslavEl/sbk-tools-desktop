import { groupNumberText } from "../../components/GroupedNumberInput";

const amountFormat = new Intl.NumberFormat("ru-RU", {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Display formatting only. Legacy imports may already include grouping or a currency suffix. */
export function contractAmountText(
  value: unknown,
  display: "field" | "column" = "field",
  currency?: string,
): string {
  let amount: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "—";
    amount = groupNumberText(amountFormat.format(value));
  } else {
    if (typeof value !== "string" || !value.trim()) return "—";
    // Keep ambiguous imports intact and avoid converting long decimal strings to floats.
    const match =
      /^([−-]?(?:\d+|\d{1,3}(?:[ \u00a0\u2007\u2009\u202f]\d{3})+))(?:[.,](\d+))?(?:\s*(?:₽|руб\.?))?$/iu.exec(
        value.trim(),
      );
    if (!match) return value;
    const [, whole, fraction = ""] = match;
    amount = groupNumberText(`${whole}.${fraction.padEnd(2, "0")}`);
  }
  return display === "column"
    ? `${amount.replace(/,00$/, "").replace(/\u202f/g, "\u00a0")} ${currencyLabel(currency)}`
    : amount;
}

export function currencyLabel(currency?: string) {
  return currency === "RUB" ? "₽" : currency?.trim() || "валюта не указана";
}

export function parseContractCurrency(raw: string, explicit: string) {
  function code(text: string) {
    const value = text.toUpperCase().trim();
    if (/^(?:РУБ\.?|РУБЛЕЙ|РУБЛЯ|₽|RUB)$/u.test(value)) return "RUB";
    if (value === "€") return "EUR";
    return /^[A-Z]{3}$/.test(value) ? value : "";
  }
  const embedded = code(
    raw.split("\n")[0].match(/(?:^|\d|\s)(руб\.?|рублей|рубля|₽|€|[A-Z]{3})\s*$/iu)?.[1] || "",
  );
  const field = code(explicit);
  return explicit.trim() ? (embedded && embedded !== field ? "" : field) : embedded;
}
