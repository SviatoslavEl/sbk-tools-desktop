/** ISO dates are calendar labels. Arithmetic never crosses a local DST boundary. */
const dayMs = 86_400_000;

export function todayIso(timeZone?: string, now = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function addDays(date: string, days: number) {
  if (!isDate(date) || !Number.isInteger(days)) return "";
  const result = new Date(Date.parse(date) + days * dayMs);
  return Number.isFinite(result.getTime()) && result.getUTCFullYear() >= 1 && result.getUTCFullYear() <= 9999
    ? result.toISOString().slice(0, 10)
    : "";
}

export function daysBetween(from: string, to: string) {
  return (Date.parse(to) - Date.parse(from)) / dayMs;
}

/** Preserve the anchor day in short months: Jan 31 + 2 months is Mar 31. */
export function addMonths(date: string, months: number): string {
  if (!isDate(date) || !Number.isInteger(months)) return "";
  const d = new Date(date);
  const number = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months + 1, 0);
  d.setUTCDate(Math.min(number, d.getUTCDate()));
  return Number.isFinite(d.getTime()) && d.getUTCFullYear() >= 1 && d.getUTCFullYear() <= 9999
    ? d.toISOString().slice(0, 10)
    : "";
}

/** Пятидневка РФ. ТК РФ, ст. 112. Дополнительные дни по постановлениям Правительства РФ.
 * 2024 №1314 https://www.consultant.ru/document/cons_doc_LAW_455140/
 * 2025 №1335 https://www.consultant.ru/document/cons_doc_LAW_487367/
 * 2026 №1466 https://www.consultant.ru/document/cons_doc_LAW_515170/
 * 2027 №1187 https://base.garant.ru/414931980/
 * Учитываются также понедельники вслед за нерабочими праздничными днями.
 */
const holidays = new Set(
  "01-01 01-02 01-03 01-04 01-05 01-06 01-07 01-08 02-23 03-08 05-01 05-09 06-12 11-04".split(" "),
);
export interface ProductionYear {
  off: string[];
  work: string[];
}
export type ProductionCalendar = Record<number, ProductionYear>;
export const ruCalendar: ProductionCalendar = {
  2024: { off: ["04-29", "04-30", "05-10", "12-30", "12-31"], work: ["04-27", "11-02", "12-28"] },
  2025: { off: ["05-02", "05-08", "06-13", "11-03", "12-31"], work: ["11-01"] },
  2026: { off: ["01-09", "03-09", "05-11", "12-31"], work: [] },
  2027: { off: ["02-22", "05-03", "05-10", "06-14", "11-05", "12-31"], work: ["02-20"] },
};

export function isWorkingDay(date: string, calendar: ProductionCalendar = ruCalendar): boolean | null {
  if (!isDate(date)) return null;
  const data = calendar[Number(date.slice(0, 4))];
  if (!data) return null;
  const key = date.slice(5);
  if (data.work.includes(key)) return true;
  if (holidays.has(key) || data.off.includes(key)) return false;
  return ![0, 6].includes(new Date(date).getUTCDay());
}
