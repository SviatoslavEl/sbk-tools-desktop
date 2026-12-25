import type { ProcurementData } from "./types";

// Use calendar dates, not elapsed 24-hour periods: UTC offsets and DST must not
// move a task into yesterday/tomorrow. The displayed deadline is date-only.
// A date without a zone belongs to the device's local calendar (legacy schedules).
export function calendarDate(now: Date, zone = ""): string {
  const name = zone.trim().replace(/^(?:МСК|MSK)$/iu, "Europe/Moscow");
  const offset = /^(?:UTC|GMT)([+-])(\d{1,2})(?::([0-5]\d))?$/i.exec(name);
  if (offset && +offset[2] <= 14) {
    const mins =
      (+offset[2] * 60 + Number(offset[3] || 0)) * (offset[1] === "-" ? -1 : 1);
    return new Date(now.getTime() + mins * 60000).toISOString().slice(0, 10);
  }
  if (name) {
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone: name,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now);
    } catch {
      /* Unknown legacy value: use the same local calendar in every view. */
    }
  }
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}
export function calendarDaysUntil(
  value: string,
  now = new Date(),
  zone?: string,
): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return Math.round(
    (date.getTime() - Date.parse(calendarDate(now, zone) + "T00:00:00Z")) /
      86_400_000,
  );
}

export function submissionPending(item: Pick<ProcurementData, "status">) {
  return item.status === "Черновик" || item.status === "Подготовка";
}

export function procurementDeadline(
  item: Pick<ProcurementData, "status" | "submissionDeadline" | "timeZone">,
  now = new Date(),
) {
  const days = calendarDaysUntil(item.submissionDeadline, now, item.timeZone);
  const pending = submissionPending(item);
  const label =
    !pending || days == null
      ? ""
      : days < 0
        ? `просрочено на ${Math.abs(days)} дн.`
        : days === 0
          ? "сегодня"
          : `через ${days} дн.`;
  const tone =
    pending && days != null && days < 0
      ? "danger"
      : pending && days != null && days <= 7
        ? "warning"
        : "neutral";
  return { days, pending, label, tone };
}
