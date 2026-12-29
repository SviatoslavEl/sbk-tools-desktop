import type { ChartRow, ChartSource } from "./chartData";
import { palette } from "./chartLayout";
import type { series } from "./series";
import { addDays } from "./calendar";
import { dateText } from "./selection";
import type { Snapshot, Totals } from "./types";

/** A missing estimate is different from a verified zero. With incomplete dates
 * keep amounts already established on the dated part of the schedule. */
export function reportAmounts(t: Totals) {
  return {
    paid: t.paidKnown ? t.paid : null,
    turnover: t.turnover,
    remaining: t.calculable ? t.remaining : null,
    excess: t.calculable ? t.excess : null,
    overdue: t.overdueKnown || t.overdue ? t.overdue : null,
    upcoming: t.overdueKnown || t.upcoming ? t.upcoming : null,
  };
}

export function receiptCoverage(t: Totals) {
  return "Поступления · Сверено " + t.checked + " из " + t.count;
}

export function coverageNote(s: Snapshot) {
  const t = s.totals[0];
  if (!t) return "";
  if (t.count === 1) {
    const c = s.contracts.find((row) => !row.excluded)!;
    return [c.reconciliationStatus, c.calculationNote].filter(Boolean).join(" · ");
  }
  return [
    t.paidKnown < t.count && "Суммы известны по " + t.paidKnown + " из " + t.count,
    t.calculable < t.count && "Процент оплаты и остаток по " + t.calculable + " из " + t.count,
    t.overdueKnown < t.count && "Просрочка по известным срокам",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function seriesColor(source: ChartSource, key: string, index: number) {
  const tones: Record<string, number> = {
    plan: 0,
    fact: 1,
    forecast: 2,
    paid: 1,
    remaining: 0,
    overdue: 3,
    upcoming: 2,
    turnover: 4,
    billed: 5,
    base: 6,
    excess: 7,
    paidPct: 1,
    progressPct: 0,
    acceptedPct: 4,
  };
  return source === "aging" ? palette[3] : palette[tones[key] ?? index];
}

// Combine adjacent intervals only when a long range would make the labels collide.
// The same bounds drive the plotted amounts, the tooltip and the detail dialog.
export function overviewFlow(buckets: ReturnType<typeof series>, date: string, currentPlan: boolean, running: boolean) {
  const rows: ChartRow[] = [];
  const size = Math.max(1, Math.ceil(buckets.length / 12));
  const totals = { plan: 0, fact: 0, forecast: 0 };
  for (let i = 0; i < buckets.length; i += size) {
    const chunk = buckets.slice(i, i + size);
    const first = chunk[0],
      last = chunk[chunk.length - 1];
    const start = running ? buckets[0].start : first.start;
    const values = running ? totals : { plan: 0, fact: 0, forecast: 0 };
    for (const entry of chunk) {
      values.plan += entry.plan;
      values.fact += entry.fact;
      values.forecast += entry.forecast;
    }
    // A cumulative amount belongs to the end of the interval. Use that same
    // label in the plot and comparison table, including shortened last weeks.
    const monthly = /^\d{2}\.\d{4}$/.test(last.label);
    const label = running ? (monthly ? last.label : dateText(last.end).slice(0, last.label.length)) : first.label;
    rows.push({
      id: first.start,
      label,
      drill: { kind: "period", start, end: last.end, currentPlan, title: dateText(start) + " — " + dateText(last.end) },
      values: {
        ...values,
        fact: first.start > date ? null : values.fact,
        forecast: last.end < date ? null : values.forecast,
      },
    });
  }
  return { rows, size };
}

export function quickPeriod(date: string, months: 1 | 3 | 12) {
  const year = Number(date.slice(0, 4)),
    month = Number(date.slice(5, 7));
  const start = Math.floor((month - 1) / months) * months;
  return {
    from: new Date(Date.UTC(year, start, 1)).toISOString().slice(0, 10),
    to: new Date(Date.UTC(year, start + months, 0)).toISOString().slice(0, 10),
  };
}

export function summaryInfo(s: Snapshot) {
  let lateDays = 0,
    lateItems = 0,
    waiting = 0,
    receipts = 0,
    refunds = 0,
    openContracts = 0,
    undated = 0,
    advances = 0,
    lateAccepted = 0;
  let next = "";
  const end = addDays(s.date, 29);
  for (const c of s.contracts) {
    if (c.excluded) continue;
    if (c.remaining > 0 && c.paidPct != null) openContracts++;
    for (const f of c.flows)
      if (f.date >= s.from && f.date <= s.to) {
        if (f.amount >= 0) receipts += f.amount;
        else refunds -= f.amount;
      }
    for (const l of c.lines) {
      if (l.remaining && !l.due) undated++;
      if (l.overdue > 0) {
        lateDays = Math.max(lateDays, l.daysLate);
        lateItems++;
        if (l.kind === "Аванс") advances += l.overdue;
      }
      if (c.paidPct != null && l.remaining > 0 && !l.needsAllocation && l.due && l.due >= s.date && l.due <= end) {
        waiting++;
        if (!next || l.due < next) next = l.due;
      }
    }
    for (const stage of c.stages) lateAccepted += Math.min(stage.overdue, Math.max(0, stage.accepted - stage.paid));
  }
  return { lateDays, lateItems, receipts, refunds, waiting, next, openContracts, undated, advances, lateAccepted };
}

export function items(n: number, forms: [string, string, string] = ["платёж", "платежа", "платежей"]) {
  const digit = n % 10;
  return n + " " + forms[n % 100 >= 11 && n % 100 <= 14 ? 2 : digit === 1 ? 0 : digit >= 2 && digit <= 4 ? 1 : 2];
}
