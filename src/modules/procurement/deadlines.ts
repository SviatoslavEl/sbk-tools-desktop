import type { ProcurementData } from "./types";

// Keep dates in the procurement's calendar. Untimed legacy entries stay due
// through the whole local day, including on days with a DST transition.
function localClock(now: Date, zone = "") {
  const name = (zone || "").trim().replace(/^(?:МСК|MSK)$/iu, "Europe/Moscow");
  const offset = /^(?:UTC|GMT)([+-])(\d{1,2})(?::([0-5]\d))?$/i.exec(name);
  if (offset && +offset[2] <= 14) {
    const mins = (+offset[2] * 60 + Number(offset[3] || 0)) * (offset[1] === "-" ? -1 : 1);
    const stamp = new Date(now.getTime() + mins * 60000).toISOString();
    return { day: stamp.slice(0, 10), time: stamp.slice(11, 16) };
  }
  if (name) {
    try {
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
        timeZone: name, year: "numeric", month: "2-digit", day: "2-digit",
        hourCycle: "h23", hour: "2-digit", minute: "2-digit",
      }).formatToParts(now).map(({ type, value }) => [type, value]));
      return { day: [parts.year, parts.month, parts.day].join("-"), time: parts.hour + ":" + parts.minute };
    } catch {
      /* Unknown legacy value: use the same local calendar in every view. */
    }
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    day: [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-"),
    time: pad(now.getHours()) + ":" + pad(now.getMinutes()),
  };
}

export function calendarDate(now: Date, zone = ""): string {
  return localClock(now, zone).day;
}
export function calendarDaysUntil(
  value: string,
  now = new Date(),
  zone?: string,
): number | null {
  return daysRelativeTo(value, calendarDate(now, zone));
}

function daysRelativeTo(value: string, today: string): number | null {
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
    (date.getTime() - Date.parse(today + "T00:00:00Z")) /
      86_400_000,
  );
}

export function submissionPending(item: Pick<ProcurementData, "status">) {
  return item.status === "Черновик" || item.status === "Подготовка";
}

export function procurementDeadline(
  item: Pick<ProcurementData, "status" | "submissionDeadline" | "submissionTime" | "timeZone">,
  now = new Date(),
) {
  const clock = localClock(now, item.timeZone);
  const days = daysRelativeTo(item.submissionDeadline, clock.day);
  const time = item.submissionTime?.trim() || "";
  const reached = days === 0 && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(time)
    && clock.time >= time.padStart(5, "0");
  const pending = submissionPending(item);
  const overdue = pending && days != null && (days < 0 || reached);
  const label =
    !pending || days == null
      ? ""
      : days < 0
        ? `просрочено на ${Math.abs(days)} дн.`
        : days === 0
          ? (reached ? "срок истёк" : "сегодня")
          : `через ${days} дн.`;
  const tone =
    overdue
      ? "danger"
      : pending && days != null && days <= 7
        ? "warning"
        : "neutral";
  return { days, pending, overdue, label, tone };
}
