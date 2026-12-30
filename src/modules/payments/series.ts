import { addDays, daysBetween, isDate } from "./calendar";
import { originalLines } from "./engine";
import type { Snapshot } from "./types";

export function series(
  snapshot: Snapshot,
  currentPlan = false,
  monthly = daysBetween(snapshot.from, snapshot.to) > 93,
) {
  const { from, to, date } = snapshot;
  const buckets: { label: string; start: string; end: string; plan: number; fact: number; forecast: number }[] = [];
  if (!isDate(from) || !isDate(to) || from > to) return buckets;
  const key = (value: string) =>
    monthly ? value.slice(0, 7) : addDays(value, -((new Date(value + "T00:00:00Z").getUTCDay() + 6) % 7));
  const map = new Map<string, (typeof buckets)[number]>();
  for (let start = from; start <= to;) {
    const stamp = key(start);
    const last = monthly
      ? new Date(Date.UTC(+stamp.slice(0, 4), +stamp.slice(5, 7), 0)).toISOString().slice(0, 10)
      : addDays(stamp, 6);
    const end = last < to ? last : to;
    const label = monthly
      ? start.slice(5, 7) + "." + start.slice(0, 4)
      : start.slice(5).split("-").reverse().join(".") +
        (from.slice(0, 4) !== to.slice(0, 4) ? "." + start.slice(0, 4) : "");
    const item = { start, end, label, plan: 0, fact: 0, forecast: 0 };
    buckets.push(item);
    map.set(stamp, item);
    if (end >= to || end < start) break;
    start = addDays(end, 1);
  }
  const byDay = new Map<string, (typeof buckets)[number]>();
  const add = (when: string | undefined, field: "plan" | "fact" | "forecast", amount: number) => {
    if (!when || when < from || when > to) return;
    let bucket = byDay.get(when);
    if (!bucket) {
      if (!isDate(when)) return;
      bucket = map.get(key(when));
      if (!bucket) return;
      byDay.set(when, bucket);
    }
    bucket[field] += amount;
  };
  for (const c of snapshot.contracts) {
    if (c.excluded) continue;
    if (currentPlan && c.terms.approved) for (const l of c.lines) add(l.due, "plan", l.amount);
    else if (!currentPlan) for (const l of originalLines(c, date)) add(l.due, "plan", l.amount);
    for (const l of c.lines) {
      const when = l.forecast && l.forecast >= date ? l.forecast : l.due;
      if (c.paidPct != null && when && when >= date && l.remaining > 0 && !l.needsAllocation)
        add(when, "forecast", l.remaining);
    }
    for (const flow of c.flows) add(flow.date, "fact", flow.amount);
  }
  return buckets;
}

export const bands = [1, 8, 31, 61, 91];
export function ageIndex(days: number) {
  return days < 1 ? -1 : bands.filter((day) => days >= day).length - 1;
}
export function aging(snapshot: Snapshot) {
  const buckets = ["1–7", "8–30", "31–60", "61–90", "91+"].map((label) => ({ label, amount: 0, count: 0 }));
  for (const c of snapshot.contracts)
    if (!c.excluded)
      for (const line of c.lines) {
        const bucket = buckets[ageIndex(line.daysLate)];
        if (bucket && line.overdue > 0) {
          bucket.amount += line.overdue;
          bucket.count++;
        }
      }
  return buckets;
}
