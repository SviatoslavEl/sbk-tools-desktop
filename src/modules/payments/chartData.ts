import { summarize } from "./engine";
import { client, company, dateText, title, type Drill } from "./selection";
import { aging, series } from "./series";
import type { ContractResult, Snapshot } from "./types";

export type ChartSource = "flow" | "aging" | "money" | "rates";
export type Dimension = "customer" | "performer" | "manager" | "contract";

export const metrics: Record<ChartSource, { key: string; label: string }[]> = {
  flow: [
    { key: "plan", label: "План" },
    { key: "fact", label: "Факт" },
    { key: "forecast", label: "Прогноз" },
  ],
  aging: [
    { key: "amount", label: "Сумма" },
    { key: "count", label: "Число платежей" },
  ],
  money: [
    { key: "paid", label: "Оплачено" },
    { key: "remaining", label: "Остаток" },
    { key: "overdue", label: "Просрочено" },
    { key: "turnover", label: "За период" },
    { key: "upcoming", label: "На 30 дней" },
    { key: "billed", label: "Выставлено" },
    { key: "base", label: "Цена" },
    { key: "excess", label: "Переплата" },
  ],
  rates: [
    { key: "progressPct", label: "Выполнено" },
    { key: "acceptedPct", label: "Принято" },
    { key: "paidPct", label: "Оплачено" },
  ],
};

export interface ChartRow {
  id: string;
  label: string;
  values: Record<string, number | null>;
  contracts?: ContractResult[];
  drill?: Drill;
}

function category(contract: ContractResult, dimension: Dimension): [string, string] {
  const data = contract.record.payload;
  switch (dimension) {
    case "customer":
      return [client(contract), data.customer || "Заказчик не указан"];
    case "performer":
      return [company(contract), data.performingLegalEntity || "Юрлицо не указано"];
    case "manager": {
      // Stage and schedule owners can differ. Attribute a contract only once.
      const owner = data.responsible?.trim() || "";
      return [owner, owner || "Ответственный не указан"];
    }
    case "contract":
      return [contract.id, title(contract)];
  }
}

function measures(contracts: ContractResult[], source: "money" | "rates"): ChartRow["values"] {
  const [total] = summarize(contracts);
  if (source === "rates") {
    const { progressPct, acceptedPct, paidPct } = total;
    return { progressPct, acceptedPct, paidPct };
  }
  // Bank movements exist before reconciliation. Only confirmed balances can
  // establish how much is still due, including the amount past due.
  const paidKnown = total.checked || contracts.some((c) => c.flows.length || c.paid !== 0);
  return {
    paid: paidKnown ? total.paid : null,
    remaining: total.checked ? total.remaining : null,
    overdue: total.checked ? total.overdue : null,
    turnover: total.turnover,
    upcoming: total.checked ? total.upcoming : null,
    billed: total.billed,
    base: total.base || null,
    excess: total.checked ? total.excess : null,
  };
}

/** Values use the same units as the ledger (minor units, percent or count).
 * Always use the caller's filtered, optionally anonymized snapshot. */
export function chartRows(
  snapshot: Snapshot,
  source: ChartSource,
  dimension: Dimension,
  monthly: boolean,
  currentPlan: boolean,
): ChartRow[] {
  const included = snapshot.contracts.filter((c) => !c.excluded);
  if (!included.length || included.some((c) => c.currency !== included[0].currency)) return [];
  const checked = included.some((c) => c.paidPct !== null);
  if (source === "flow") {
    return series(snapshot, currentPlan, monthly).map(({ label, start, end, plan, fact, forecast }) => ({
      id: start,
      label,
      values: { plan, fact, forecast: checked ? forecast : null },
      drill: { kind: "period", start, end, currentPlan, title: dateText(start) + " — " + dateText(end) },
    }));
  }
  if (source === "aging") {
    return aging(snapshot).map(({ label, amount, count }, age) => ({
      id: String(age),
      label,
      values: { amount: checked ? amount : null, count: checked ? count : null },
      drill: { kind: "aging", age, title: "Просрочка · " + label + " дн." },
    }));
  }
  const groups = new Map<string, { label: string; contracts: ContractResult[] }>();
  for (const contract of included) {
    const [key, label] = category(contract, dimension);
    const group = groups.get(key);
    if (group) group.contracts.push(contract);
    else groups.set(key, { label, contracts: [contract] });
  }
  // Different legal entities and contracts sometimes have identical display
  // names. Distinguish them without exposing internal IDs in labels.
  const used = new Map<string, number>();
  return [...groups].map(([key, { label, contracts }]) => {
    const index = (used.get(label) ?? 0) + 1;
    used.set(label, index);
    return {
      id: dimension + ":" + key,
      label: index === 1 ? label : label + " (" + index + ")",
      values: measures(contracts, source),
      contracts,
    };
  });
}
