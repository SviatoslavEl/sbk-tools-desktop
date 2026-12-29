import type { ChartPdfPanel, ChartPdfReport, ChartPdfRow } from "../../lib/chartPdf";
import { coverageNote, overviewFlow, receiptCoverage, reportAmounts, seriesColor, summaryInfo } from "./insights";
import { formatChartMoney } from "./money";
import { dateText, percent, ranking } from "./selection";
import { aging, series } from "./series";
import type { Snapshot } from "./types";

export const ageTones = ["#f5b22f", "#ff843d", "#f05666", "#cc356e", "#8a428d"];
export const periodLabel = (monthly: boolean, currentPlan: boolean) =>
  (monthly ? "По месяцам" : "По неделям") + "   ·   " + (currentPlan ? "Действующий план" : "Исходный план");

export function paymentReport(
  s: Snapshot,
  panels: ChartPdfPanel[],
  hidden: boolean,
  filters: string[],
  charts: boolean,
): ChartPdfReport {
  const t = s.totals[0];
  if (!t?.count) throw Error("Нет договоров для отчёта.");
  const context = hidden
    ? ["Ограниченный показ · только разрешённые суммы, без имён и реквизитов."]
    : filters.length ? filters : ["Все договоры выбранной валюты"];
  const coverage = coverageNote(s);
  return {
    title: !t.currency ? "Контроль оплат · сверка валюты" : charts ? "Контроль оплат · графики" : "Контроль оплат · сводка",
    subtitle: [
      dateText(s.from) + " — " + dateText(s.to),
      "Срез на " + dateText(s.date),
      t.currency || "Без валюты",
      receiptCoverage(t),
      t.currency && t.paidKnown ? "С начала договоров " + formatChartMoney(t.paid, t.currency) : "",
    ].filter(Boolean).join("   ·   "),
    filters: coverage ? [...context, coverage] : context,
    panels,
  };
}

export function overviewPanels(
  s: Snapshot,
  currentPlan: boolean,
  monthly: boolean,
  running: boolean,
  showPlan: boolean,
): ChartPdfPanel[] {
  const t = s.totals[0];
  const amounts = reportAmounts(t);
  const format = (n: number | null) => (n == null ? "—" : formatChartMoney(n, t.currency));
  const buckets = series(s, currentPlan, monthly);
  const { rows, size } = overviewFlow(buckets, s.date, currentPlan, running);
  const plan = buckets.reduce((v, r) => v + r.plan, 0);
  const forecast = buckets.reduce((v, r) => v + r.forecast, 0);
  const timeline = rows.map(({ values, label, drill }) => ({ values, label, detail: drill?.title }));
  const keys = [
    { key: "plan", label: "План", color: seriesColor("flow", "plan", 0), total: plan },
    { key: "fact", label: "Факт", color: seriesColor("flow", "fact", 1), total: t.turnover },
    ...(forecast > 0
      ? [{ key: "forecast", label: "Прогноз", color: seriesColor("flow", "forecast", 2), total: forecast }]
      : []),
  ];
  const sub = [
    periodLabel(monthly, currentPlan),
    size > 1 && "Группы по " + size + (monthly ? " мес." : " нед."),
    running && "Накопительно",
  ]
    .filter(Boolean)
    .join("   ·   ");
  const panels: ChartPdfPanel[] = [
    {
      title: "Динамика поступлений",
      subtitle: sub,
      cards: [
        { label: "Поступило за период", color: "#089a82", value: format(t.turnover) },
        { label: "Остаток к оплате", color: "#5755df", value: format(amounts.remaining) },
        { label: "Просрочено", color: "#e0526c", value: format(amounts.overdue) },
        { label: "К получению за 30 дней", color: "#e99726", value: format(amounts.upcoming) },
      ],
      heading: "Период",
      kind: timeline.length < 2 ? "column" : "area",
      unit: "money",
      keys,
      rows: timeline,
      format,
    },
  ];
  if (showPlan) {
    const comparison: ChartPdfRow[] = timeline.map(({ label, detail, values: { plan, fact } }) => ({
      label,
      detail,
      values: { plan, fact, diff: fact == null || plan == null ? null : fact - plan },
    }));
    comparison.push({ label: "Итого за период", values: { plan, fact: t.turnover, diff: t.turnover - plan } });
    panels.push({
      title: "План и факт",
      subtitle: sub,
      heading: "Период",
      kind: "table",
      unit: "money",
      keys: [...keys.slice(0, 2), { key: "diff", label: "Разница", color: "#3286d5" }],
      rows: comparison,
      format,
    });
  } else {
    const { advances, lateAccepted } = summaryInfo(s);
    panels.push({
      title: "Просрочка по срокам",
      subtitle: amounts.overdue !== null
        ? "Авансы " + format(advances) + "   ·   По принятым работам " + format(lateAccepted)
        : "Нет расчёта по срокам",
      heading: "Дни просрочки",
      kind: "ring",
      unit: "money",
      keys: [{ key: "amount", label: "Сумма долга", color: "#e0526c" }],
      rows: aging(s).map((b, i) => ({
        label: b.label + " дн.",
        color: ageTones[i],
        detail: b.label + " дн." + (amounts.overdue !== null ? " · платежей " + b.count : ""),
        values: { amount: amounts.overdue !== null ? b.amount : null },
      })),
      format,
    });
  }
  panels.push({
    title: "Ход исполнения",
    subtitle:
      "Проценты взвешены по стоимости договоров   ·   Выставлено к оплате " +
      format(t.billed) +
      (amounts.excess ? "   ·   Переплата " + format(amounts.excess) : ""),
    heading: "Показатель и база расчёта",
    kind: "bar",
    unit: "rates",
    keys: [{ key: "share", label: "Доля", color: "#5755df" }],
    rows: (
      [
        ["progressPct", "Выполнено", t.progressBase],
        ["acceptedPct", "Принято", t.acceptedBase],
        ["paidPct", "Оплачено", t.paidBase],
      ] as const
    ).map(([key, label, base]) => ({
      label,
      detail:
        label +
        " · база " +
        format(base || null) +
        " · " +
        s.contracts.filter((c) => !c.excluded && c[key] != null).length +
        " из " +
        t.count,
      values: { share: t[key] },
    })),
    format: percent,
  });
  const leaders = ranking(s);
  if (leaders.length)
    panels.push({
      title: "Просрочка по заказчикам",
      kind: "bar",
      heading: "Заказчик",
      unit: "money",
      keys: [{ key: "amount", label: "Просрочено", color: "#e0526c", total: t.overdue }],
      rows: leaders.map((r) => ({ label: r.name, values: { amount: r.amount } })),
      format,
    });
  return panels;
}
