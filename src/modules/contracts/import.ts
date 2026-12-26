import { isDate } from "../payments/calendar";
import { parseMoney } from "../payments/money";
import { parseContractCurrency } from "./contractAmount";
import type { ContractData } from "./types";

/** Empty cells have no value. Invalid cells stay distinguishable from an explicit zero in the preview. */
export function importAmount(text: string): number {
  if (!text.trim()) return 0;
  // Some DOCX registers put a slash before the price and a dated note on a second line.
  const firstLine = text.trim().split(/[\r\n]/, 1)[0].replace(/^\/\s*/, "");
  const numeric = firstLine.replace(/(\d)\s*(?:₽|€|руб\.?|рублей|рубля|[A-Z]{3})$/iu, "$1");
  const cents = parseMoney(numeric);
  if (cents === null || cents < 0 || parseMoney(cents / 100) !== cents) return NaN;
  return cents / 100;
}

export function importDate(text: string, contractNumber = ""): string {
  const value = text.trim() || contractNumber.match(/(?:^|[^\d])(\d{2}\.\d{2}\.\d{4})(?!\d)/)?.[1] || "";
  const iso = value.replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, "$3-$2-$1");
  return isDate(iso) && !iso.startsWith("0000-") ? iso : "";
}

const months = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
export function importPeriodDate(text: string): string {
  const parts = text.trim().toLowerCase().match(/(?:^|\s)([а-яё]+)\s+(\d{4})(?!\d)/);
  if (!parts) return importDate(text);
  const month = months.indexOf(parts[1]) + 1;
  return importDate(parts[2] + "-" + String(month).padStart(2, "0") + "-01");
}

export function importQuote(text: string, key: "fxRate" | "fxUnits"): number | undefined {
  if (!text.trim()) return undefined;
  const match = /^(\d+|\d{1,3}(?:[ \u00a0\u2007\u2009\u202f]\d{3})+)(?:[.,](\d{1,6}))?$/.exec(text.trim());
  if (!match || (key === "fxUnits" && match[2])) return NaN;
  const scaled = Number(match[1].replace(/\s/g, "") + (key === "fxRate" ? (match[2] || "").padEnd(6, "0") : ""));
  if (!Number.isSafeInteger(scaled) || scaled <= 0) return NaN;
  return key === "fxRate" ? scaled / 1e6 : scaled;
}

const moneyFields = [
  ["amount", "amount", "Сумма"],
  ["ourShare", "ourShareAmount", "Стоимость нашей части"],
  ["paid", "paidAmount", "Оплачено"],
] as const;
const dateFields = [
  ["date", "date", "Дата договора"],
  ["start", "startDate", "Начало"],
  ["end", "endDate", "Окончание"],
  ["fxDate", "fxDate", "Дата курса"],
  ["paymentPlanned", "paymentPlannedDate", "Плановая дата оплаты"],
  ["paymentActual", "paymentActualDate", "Фактическая дата оплаты"],
  ["important", "nextImportantDate", "Важная дата"],
] as const;
type CheckedField = (typeof moneyFields)[number][0] | (typeof dateFields)[number][0]
  | "number" | "period" | "currency" | "fxRate" | "fxUnits";

/** Recheck the edited values, even after an unrelated field has been fixed in the row editor. */
export function contractImportIssues(
  raw: (field: CheckedField) => string,
  item: ContractData,
  mode: "add" | "update",
): string[] {
  const issues: string[] = [];
  for (const [field, key, label] of moneyFields) {
    const cents = parseMoney(item[key]);
    if (raw(field) && (cents === null || cents < 0))
      issues.push("В поле «" + label + "» нужна неотрицательная сумма с точностью до копейки.");
  }
  for (const [field, key, label] of dateFields) {
    if (raw(field) && !importDate(item[key] ?? ""))
      issues.push("В поле «" + label + "» нужна существующая дата в формате ДД.ММ.ГГГГ или ГГГГ-ММ-ДД.");
  }
  if (!raw("date") && /\d{2}\.\d{2}\.\d{4}/.test(raw("number")) && !item.date)
    issues.push("Проверьте дату в номере договора или укажите её в отдельном поле.");
  const [start, end] = raw("period").split("/");
  for (const [part, date] of [[start, item.startDate], [end, item.endDate]]) {
    if (part && /\d+[.-]\d+[.-]\d+/.test(part) && !date)
      issues.push("Проверьте дату в сроках выполнения договора.");
  }
  const scaledRate = (item.fxRate ?? 0) * 1e6;
  const roundedRate = Math.round(scaledRate);
  if (raw("fxRate") && (!Number.isSafeInteger(roundedRate) || roundedRate <= 0 ||
      Math.abs(scaledRate - roundedRate) > 0.001))
    issues.push("Укажите положительный курс с точностью до шести знаков.");
  if (raw("fxUnits") && (!Number.isSafeInteger(item.fxUnits) || (item.fxUnits ?? 0) <= 0))
    issues.push("Укажите целое положительное количество единиц валюты.");
  const hasCurrency = raw("currency") || parseContractCurrency(raw("amount"), "");
  if ((hasCurrency || (mode === "add" && raw("amount"))) && !/^[A-Z]{3}$/.test(item.currency ?? ""))
    issues.push("Уточните валюту, она не указана или расходится с денежной суммой.");
  return issues;
}
