import { addDays, addMonths, isDate, isWorkingDay, ruCalendar, type ProductionCalendar } from "./calendar";
import { equalParts, weightedParts } from "./money";
import type { DueEvent, Line, Rule, Terms } from "./types";

export type ScheduleTemplate = "after" | "half" | "advance" | "monthly" | "custom";
export interface ScheduleOptions {
  advance?: number;
  months?: number;
  firstDate?: string;
  rule?: Rule;
  retention?: number;
  retentionDate?: string;
}

export function buildSchedule(terms: Terms, template: ScheduleTemplate, options: ScheduleOptions = {}): Line[] {
  if (template === "custom") return terms.lines;
  const { stages, amount } = terms;
  const advance = template === "half" ? equalParts(amount, 2)[0] : template === "advance" ? (options.advance ?? 0) : 0;
  const retention = options.retention ?? 0;
  if (
    !stages.length ||
    ![advance, retention, amount].every((x) => Number.isSafeInteger(x) && x >= 0) ||
    advance + retention > amount ||
    stages.some((s) => s.amount < 0) ||
    stages.reduce((sum, stage) => sum + stage.amount, 0) !== amount
  )
    return [];
  const lines: Line[] = [];
  let budget = stages.map((stage) => stage.amount);

  // The headroom of each stage is consumed only once. The last cent of a
  // rounded split cannot exceed the remaining price of that stage.
  const allocate = (sum: number) => {
    const parts = weightedParts(sum, budget);
    let remaining = sum;
    for (let i = 0; i < parts.length; i++) {
      parts[i] = Math.min(parts[i], budget[i]);
      remaining -= parts[i];
    }
    for (let i = parts.length - 1; i >= 0 && remaining; i--) {
      const room = Math.min(remaining, budget[i] - parts[i]);
      parts[i] += room;
      remaining -= room;
    }
    budget = budget.map((x, i) => x - parts[i]);
    return parts;
  };

  function add(kind: Line["kind"], amounts: number[], due?: string, rule?: Rule) {
    const parts = amounts.flatMap((part, i) => (part ? [{ stageId: stages[i].id, amount: part }] : []));
    if (!parts.length) return;
    lines.push({
      id: crypto.randomUUID(),
      kind,
      amount: parts.reduce((s, p) => s + p.amount, 0),
      parts,
      original: due,
      due,
      rule,
      changes: [],
      invoiceRequired: kind === "Расчёт",
    });
  }
  if (advance) add("Аванс", allocate(advance), options.firstDate || terms.date);
  const hold = retention ? allocate(retention) : [];
  if (template === "monthly") {
    const count = options.months ?? 12;
    if (!Number.isInteger(count) || count < 1 || count > 1200) return [];
    equalParts(amount - retention, count).forEach((sum, index) => {
      if (sum) add("Промежуточный", allocate(sum), addMonths(options.firstDate || terms.date, index));
    });
  } else {
    budget.forEach((value, index) => {
      if (value)
        add(
          "Расчёт",
          budget.map((x, i) => (i === index ? x : 0)),
          undefined,
          options.rule ?? {
            events: ["acceptance"],
            days: 0,
            working: false,
            includeFirst: false,
            roll: "none",
          },
        );
    });
  }
  if (retention) add("Удержание", hold, options.retentionDate || undefined);
  return lines;
}

const labels: Record<DueEvent, string> = {
  advance: "поступление аванса",
  contract: "заключение договора",
  acceptance: "приёмка заказчиком",
  invoice: "выставление счёта",
  received: "получение счёта",
};

export function resolveDue(
  rule: Rule,
  events: Partial<Record<DueEvent, string | undefined>>,
  overrides?: ProductionCalendar,
): { due?: string; explanation: string } {
  const sources = rule.events
    .map((key) => events[key])
    .filter(isDate)
    .sort();
  if (!rule.events.length || sources.length !== rule.events.length) {
    return {
      explanation:
        "Уточнить срок. Требуется " +
        rule.events
          .filter((key) => !isDate(events[key]))
          .map((key) => labels[key])
          .join(", "),
    };
  }
  if (!Number.isInteger(rule.days) || rule.days < 0 || rule.days > 36500)
    return { explanation: "Уточнить срок. Проверьте отсрочку." };
  const calendar = overrides ? { ...ruCalendar, ...overrides } : ruCalendar;
  const first = sources[sources.length - 1];
  let due = first;
  const missing = () => ({ explanation: "Уточнить срок. Нет календаря на " + due.slice(0, 4) + " год." });
  if (rule.working) {
    if (rule.days && !rule.includeFirst) due = addDays(due, 1);
    for (let remaining = rule.days; remaining > 0;) {
      const isWork = isWorkingDay(due, calendar);
      if (isWork === null) return missing();
      if (isWork) remaining--;
      if (remaining > 0) due = addDays(due, 1);
    }
  } else if (rule.days) {
    due = addDays(due, rule.days - Number(rule.includeFirst));
  }
  const before = due;
  if (rule.roll !== "none") {
    while (true) {
      const work = isWorkingDay(due, calendar);
      if (work === null) return missing();
      if (work) break;
      due = addDays(due, rule.roll === "next" ? 1 : -1);
    }
  }
  const detail = rule.events.map((key) => labels[key] + " " + events[key]).join(", ");
  return {
    due,
    explanation:
      (sources.length > 1 ? "Позднейшее событие из " : "") +
      detail +
      ". От " +
      first +
      " отсчитано " +
      rule.days +
      (rule.working ? " раб. дн." : " кал. дн.") +
      (rule.includeFirst ? " включая первый день" : " со следующего дня") +
      (before !== due ? ". Перенос с " + before : "") +
      " → " +
      due,
  };
}
