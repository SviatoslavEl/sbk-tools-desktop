import { addDays } from "./calendar";
import { originalLines, summarize } from "./engine";
import { ageIndex } from "./series";
import type { ContractResult, LineResult, Snapshot } from "./types";

export const quickLabels = [
  "Просрочено",
  "Срок на неделе",
  "Ждём подпись",
  "Принято без счёта",
  "Без сверки поступлений",
  "Есть замечания",
] as const;
export type Quick = (typeof quickLabels)[number];
export type Filter = { performer: string; customer: string; manager: string; quick: Quick[]; currency: string };
export const initialFilter: Filter = { performer: "", customer: "", manager: "", quick: [], currency: "" };
export const client = (c: ContractResult) => c.record.payload.customerCompanyId || c.record.payload.customer;
export const company = (c: ContractResult) =>
  c.record.payload.performingLegalEntityId || c.record.payload.performingLegalEntity;
export const title = (c: ContractResult) => c.record.payload.number || c.record.title || "Без номера";
export { dateText } from "../../lib/calendarDate";
export const percent = (n: number | null) =>
  n == null ? "Нет данных" : n.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + "%";
export function managers(c: ContractResult) {
  return Array.from(
    new Set(
      [c.record.payload.responsible, ...c.lines.map((l) => l.manager), ...c.stages.map((s) => s.manager)].filter(
        (v): v is string => !!v,
      ),
    ),
  );
}
export function matches(c: ContractResult, filter: Filter, date: string) {
  if (
    c.record.archived ||
    (filter.currency && c.currency !== filter.currency) ||
    (filter.customer && client(c) !== filter.customer) ||
    (filter.performer && company(c) !== filter.performer) ||
    (filter.manager && !managers(c).includes(filter.manager))
  )
    return false;
  return filter.quick.every((q) => {
    switch (q) {
      case "Просрочено":
        return c.overdue > 0;
      case "Срок на неделе":
        return c.lines.some((l) => l.due && l.remaining && l.due >= date && l.due <= addDays(date, 6));
      case "Ждём подпись":
        return c.documents.some((b) => (b.sent || b.signed) && !b.accepted && ["Акт", "УПД"].includes(b.kind));
      case "Принято без счёта":
        return (
          c.accepted > 0 &&
          c.lines.some(
            (l) =>
              l.toBill > 0 &&
              l.kind !== "Аванс" &&
              l.parts.some((part) => c.stages.some((st) => st.id === part.stageId && st.accepted > 0)),
          )
        );
      case "Без сверки поступлений":
        return !c.excluded && !c.receiptsChecked;
      case "Есть замечания":
        return c.needsReview || c.unallocated > 0;
    }
  });
}
export function subset(snapshot: Snapshot, contracts: ContractResult[]): Snapshot {
  return { ...snapshot, contracts, totals: summarize(contracts) };
}
export type Drill = {
  title: string;
  kind:
    | "aging"
    | "period"
    | "overdue"
    | "upcoming"
    | "remaining"
    | "turnover"
    | "paid"
    | "progressPct"
    | "acceptedPct"
    | "paidPct"
    | "customer"
    | "review"
    | "noDate"
    | "billed"
    | "excess";
  start?: string;
  end?: string;
  currentPlan?: boolean;
  age?: number;
  customers?: string[];
};
export interface Item {
  c: ContractResult;
  label: string;
  amount: number;
  date?: string;
  manager?: string;
  line?: LineResult;
  stageId?: string;
}
export function detailItems(snapshot: Snapshot, d: Drill): Item[] {
  const items: Item[] = [];
  const inRange = (when?: string) => !!when && when >= (d.start ?? snapshot.from) && when <= (d.end ?? snapshot.to);
  const last = addDays(snapshot.date, 29);
  for (const c of snapshot.contracts) {
    if (c.excluded) continue;
    const add = (line: LineResult, label: string, amount: number, date?: string) =>
      items.push({ c, line, label, date, amount, manager: line.manager, stageId: line.parts[0]?.stageId });
    if (d.kind === "paid") {
      if (c.paidKnown) items.push({ c, amount: c.paid, date: c.checkedThrough, label: c.reconciliationStatus });
    } else if (d.kind === "period" || d.kind === "turnover") {
      for (const f of c.flows)
        if (inRange(f.date))
          items.push({
            c,
            amount: f.amount,
            date: f.date,
            label: f.amount < 0 ? "Факт · возврат" : "Факт · поступление",
            stageId: f.allocation.stageId,
          });
      if (d.kind === "period") {
        if (!d.currentPlan)
          for (const l of originalLines(c, snapshot.date))
            if (inRange(l.due))
              items.push({
                c,
                label: "Исходный план · " + l.kind,
                amount: l.amount,
                date: l.due,
                stageId: l.parts[0]?.stageId,
              });
        for (const l of c.lines) {
          if (d.currentPlan && c.terms.approved && inRange(l.due))
            add(l, "Действующий план · " + l.kind, l.amount, l.due);
          const due = l.forecast && l.forecast >= snapshot.date ? l.forecast : l.due;
          if (c.paidPct != null && l.remaining && !l.needsAllocation && due && due >= snapshot.date && inRange(due))
            add(l, "Прогноз · " + l.kind, l.remaining, due);
        }
      }
    } else if (d.kind === "customer" && d.customers?.includes(client(c)))
      items.push({ c, label: "Просрочено", amount: c.overdue, date: c.firstOverdue });
    else if (d.kind === "review" && c.needsReview) items.push({ c, label: c.issues.join(" · "), amount: c.base });
    else if (d.kind === "remaining" && c.paidPct != null && c.remaining)
      items.push({ c, label: c.action || "Остаток", amount: c.remaining, date: c.nextDue });
    else if (d.kind === "billed" && c.billed) items.push({ c, label: "Выставлено", amount: c.billed });
    else if (d.kind === "excess" && c.paidPct !== null && c.excess)
      items.push({ c, label: "Переплата", amount: c.excess });
    else if (d.kind === "progressPct" || d.kind === "acceptedPct" || d.kind === "paidPct")
      items.push({
        c,
        label:
          d.kind === "paidPct" && c.paidPct == null
            ? (c.calculationNote || c.reconciliationStatus) + " · вне расчёта"
            : percent(c[d.kind]) + " · база",
        amount: c.base,
      });
    else
      for (const l of c.lines) {
        if (l.overdue && (d.kind === "overdue" || (d.kind === "aging" && ageIndex(l.daysLate) === d.age)))
          add(l, l.kind + " · " + l.daysLate + " дн.", l.overdue, l.due);
        if (
          d.kind === "upcoming" &&
          c.paidPct != null &&
          l.remaining &&
          !l.needsAllocation &&
          l.due &&
          l.due >= snapshot.date &&
          l.due <= last
        )
          add(l, l.kind, l.remaining, l.due);
        if (d.kind === "noDate" && l.remaining && !l.due) add(l, l.status, l.remaining);
      }
  }
  return items.sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999"));
}

export function ranking(s: Snapshot) {
  const groups = new Map<string, { name: string; ids: string[]; amount: number }>();
  for (const c of s.contracts)
    if (!c.excluded && c.overdue) {
      const id = client(c),
        v = groups.get(id) ?? { name: c.record.payload.customer || "Не указан", ids: [id], amount: 0 };
      v.amount += c.overdue;
      groups.set(id, v);
    }
  const rows = [...groups.values()].sort((a, b) => b.amount - a.amount);
  if (rows.length <= 10) return rows;
  const rest = rows.slice(10);
  return [
    ...rows.slice(0, 10),
    { name: "Остальные", ids: rest.flatMap((r) => r.ids), amount: rest.reduce((v, r) => v + r.amount, 0) },
  ];
}
