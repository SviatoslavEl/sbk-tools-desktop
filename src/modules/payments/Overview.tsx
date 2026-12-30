import { ageTones as tones, overviewPanels } from "./paymentReport";
import type { ChartPdfPanel } from "../../lib/chartPdf";
import { coverageNote, items, overviewFlow, receiptCoverage, reportAmounts, summaryInfo } from "./insights";
import { PaymentPlot } from "./PaymentPlot";
import { useImperativeHandle, useMemo, useState, type Ref } from "react";
import { Dialog } from "../../components/Dialog";
import { formatChartMoney } from "./money";
import { daysBetween } from "./calendar";
import { aging, series } from "./series";
import { dateText, detailItems, percent, ranking, title, type Drill } from "./selection";
import type { Snapshot } from "./types";

export type ViewActions = {
  snapshot: Snapshot;
  open: (id: string, stageId?: string) => void;
  pay?: (id: string, stageId?: string, lineId?: string) => void;
};
export type OverviewProps = ViewActions & {
  pdf?: Ref<() => ChartPdfPanel[]>;
  monthly: boolean;
  currentPlan: boolean;
  setMonthly: (next: boolean) => void;
  setCurrentPlan: (next: boolean) => void;
  meeting: boolean;
};
export function short(amount: number, currency: string) {
  const v = Math.abs(amount);
  const [factor, suffix] =
    v >= 1e14
      ? [1e14, " трлн"]
      : v >= 1e11
        ? [1e11, " млрд"]
        : v >= 1e8
          ? [1e8, " млн"]
          : v >= 1e5
            ? [1e5, " тыс."]
            : [100, ""];
  return (
    (amount / factor).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) +
    suffix +
    " " +
    (currency === "RUB" ? "₽" : currency)
  );
}
export function Breakdown({ snapshot, open, pay, drill, close }: ViewActions & { drill: Drill; close: () => void }) {
  const rows = detailItems(snapshot, drill);
  const [max, setMax] = useState(100);
  return (
    <Dialog title={drill.title} width="980px" onClose={close}>
      <div className="dialog-body pay-area">
        <div className="pay-scroll">
          <table className="pay-table">
            <thead>
              <tr>
                <th>Договор · заказчик</th>
                <th>Основание или статус</th>
                <th>{drill.kind === "paid" ? "Сверено по" : "Дата"}</th>
                <th>Ответственный</th>
                <th className="num">Сумма</th>
                {pay && <th />}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, max).map(({ c, label, stageId, line, date, amount, manager }, i) => (
                <tr key={i}>
                  <td>
                    <button className="pay-text" onClick={() => open(c.id, stageId)}>
                      {title(c)} · {c.record.payload.customer}
                    </button>
                    <small>{c.stages.find((s) => s.id === stageId)?.name}</small>
                  </td>
                  <td>{label}</td>
                  <td>{dateText(date)}</td>
                  <td>{manager || c.record.payload.responsible || "—"}</td>
                  <td className="num">{formatChartMoney(amount, c.currency)}</td>
                  {pay && (
                    <td>
                      {line?.remaining ? (
                        <button className="secondary" onClick={() => pay(c.id, stageId, line.id)}>
                          Внести оплату
                        </button>
                      ) : null}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <p>В этом интервале нет подходящих записей. {coverageNote(snapshot)}</p>}
        {rows.length > max && (
          <button className="secondary" onClick={() => setMax(max + 100)}>
            Ещё строки · {rows.length - max}
          </button>
        )}
      </div>
    </Dialog>
  );
}
const icons = {
  turnover: "M5 6h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10 M21 11h-5a2 2 0 0 0 0 4h5",
  remaining: "M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17l-3.5-2-3.5 2-3.5-2z M9 8h6 M9 12h4",
  overdue: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2",
  upcoming:
    "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2 M3 10h18 M8 3v4 M16 3v4 M9 15l2 2 4-4",
};
const circumference = 2 * Math.PI * 62;
type PickDetail = (drill: Drill) => void;
function AgingRing({
  ages,
  currency,
  pick,
  checked,
}: {
  ages: ReturnType<typeof aging>;
  currency: string;
  pick: PickDetail;
  checked: boolean;
}) {
  const [hot, hover] = useState<number>();
  const total = ages.reduce((s, b) => s + b.amount, 0);
  const count = ages.reduce((s, b) => s + b.count, 0);
  const selected = hot == null ? undefined : ages[hot];
  const open = (age: number) => pick({ kind: "aging", age, title: "Просрочка · " + ages[age].label + " дн." });
  const label = (i: number) =>
    ages[i].label +
    " дн. · " +
    (checked ? items(ages[i].count) + " · " + formatChartMoney(ages[i].amount, currency) : "Нет расчёта");
  return (
    <div className="pay-age-body">
      <div className="pay-wheel">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <g fill="none" transform="rotate(-90 80 80)">
            <circle cx="80" cy="80" r="62" stroke="#edf0f7" strokeWidth="20" />
            {ages.map((b, i) => {
              if (!b.amount || !total) return null;
              const before = ages.slice(0, i).reduce((sum, a) => sum + a.amount, 0);
              const length = (circumference * b.amount) / total;
              const gap = total === b.amount ? 0 : Math.min(3, length * 0.08);
              return (
                <circle
                  key={b.label}
                  cx="80"
                  cy="80"
                  r="62"
                  stroke={tones[i]}
                  strokeWidth={hot === i ? 26 : 21}
                  strokeDasharray={String(length - gap) + " " + String(circumference - length + gap)}
                  strokeDashoffset={(-circumference * before) / total - gap / 2}
                  opacity={hot == null || hot === i ? 1 : 0.5}
                  onMouseEnter={() => hover(i)}
                  onMouseLeave={() => hover(undefined)}
                  onClick={() => open(i)}
                >
                  <title>{label(i)}</title>
                </circle>
              );
            })}
          </g>
        </svg>
        <div>
          <b className={!selected && total ? "pay-wheel-sum" : undefined}>
            {!checked
              ? "—"
              : selected && total
                ? percent(Math.round((selected.amount * 1000) / total) / 10)
                : short(total, currency)}
          </b>
          <span>{!checked ? "Нет расчёта" : items(selected?.count ?? count)}</span>
        </div>
      </div>
      <div className="pay-bands">
        {ages.map((b, i) => (
          <button
            key={b.label}
            aria-label={label(i)}
            title={label(i)}
            onMouseEnter={() => hover(i)}
            onMouseLeave={() => hover(undefined)}
            onFocus={() => hover(i)}
            onBlur={() => hover(undefined)}
            data-hot={hot === i}
            onClick={() => open(i)}
          >
            <i style={{ background: tones[i] }} />
            {b.label} дн.<strong>{!checked || !b.amount ? "—" : short(b.amount, currency)}</strong>
          </button>
        ))}
      </div>
    </div>
  );
}
const flowKeys = [
  { key: "plan", label: "План", color: "#b2a1ff" },
  { key: "fact", label: "Факт", color: "#41ebd2" },
  { key: "forecast", label: "Прогноз", color: "#ffc36b" },
] as const;
function FlowPanel({
  props,
  trend,
  running,
  accumulate,
  buckets,
  pick,
}: {
  props: OverviewProps;
  trend: ReturnType<typeof overviewFlow>;
  running: boolean;
  accumulate: (v: boolean) => void;
  buckets: ReturnType<typeof series>;
  pick: PickDetail;
}) {
  const { snapshot: s, currentPlan, monthly, setMonthly, setCurrentPlan } = props;
  const t = s.totals[0];
  const totals = {
    plan: buckets.reduce((v, b) => v + b.plan, 0),
    fact: t.turnover,
    forecast: buckets.reduce((v, b) => v + b.forecast, 0),
  };
  const delta = t.turnover - totals.plan;
  const keys = flowKeys.filter((k) => k.key !== "forecast" || totals.forecast > 0);
  return (
    <section className="pay-box pay-flow">
      <header>
        <h3>Динамика поступлений</h3>
        <div>
          <select
            aria-label="График платежей для сравнения"
            value={currentPlan ? "current" : "initial"}
            onChange={(e) => setCurrentPlan(e.target.value === "current")}
          >
            <option value="initial">Исходный план</option>
            <option value="current">Действующий план</option>
          </select>
          <select
            aria-label="Шаг сводного графика"
            value={monthly ? "months" : "weeks"}
            onChange={(e) => setMonthly(e.target.value === "months")}
          >
            <option disabled={daysBetween(s.from, s.to) > 730} value="weeks">
              По неделям
            </option>
            <option value="months">По месяцам</option>
          </select>
        </div>
      </header>
      <div className="pay-flow-key">
        {keys.map((k) => (
          <span key={k.key} title={k.label + " · " + formatChartMoney(totals[k.key], t.currency)}>
            <i style={{ borderColor: k.color }} />
            {k.label} <b>{short(totals[k.key], t.currency)}</b>
          </span>
        ))}
      </div>
      <div role="group" aria-label="График поступлений">
        <PaymentPlot
          compact
          rows={trend.rows}
          unit="money"
          currency={t.currency}
          keys={keys}
          kind={trend.rows.length < 2 ? "column" : "area"}
          onRows={([r]) => r.drill && pick(r.drill)}
        />
      </div>
      <footer>
        <span>
          {!totals.plan ? (
            "План на период не задан"
          ) : delta === 0 ? (
            "План периода выполнен"
          ) : (
            <>
              {delta < 0 ? "До плана за период " : "Сверх плана за период "}
              <b title={formatChartMoney(Math.abs(delta), t.currency)}>{short(Math.abs(delta), t.currency)}</b>
            </>
          )}
        </span>
        {trend.size > 1 && (
          <span>
            По {trend.size} {monthly ? "мес." : "нед."}
          </span>
        )}
        <label>
          <input type="checkbox" checked={running} onChange={(e) => accumulate(e.target.checked)} />
          Накопительно
        </label>
      </footer>
    </section>
  );
}

function PlanTable({
  trend,
  s,
  running,
  totalPlan,
  pick,
}: {
  trend: ReturnType<typeof overviewFlow>;
  s: Snapshot;
  running: boolean;
  totalPlan: number;
  pick: PickDetail;
}) {
  const { currency, turnover } = s.totals[0];
  const abbr = (n: number) => short(n, currency).replace(/ [^ ]+$/, "");
  const total = turnover - totalPlan;
  return (
    <div className="pay-grid-wrap">
      <table className="pay-plan-table">
        <thead>
          <tr>
            <th>{running ? "По дату" : "С даты"}</th>
            <th>План</th>
            <th>Факт</th>
            <th>Разница</th>
          </tr>
        </thead>
        <tbody>
          {trend.rows.map(({ id, drill, label, values }) => {
            const { plan, fact } = values;
            const diff = fact == null || plan == null ? null : fact - plan;
            return (
              <tr key={id} onClick={() => drill && pick(drill)}>
                <td>
                  <button className="pay-text" title={drill?.title} aria-label={"Расшифровать " + drill?.title}>
                    {label}
                  </button>
                </td>
                <td title={plan == null ? undefined : formatChartMoney(plan, currency)}>
                  {plan == null ? "—" : abbr(plan)}
                </td>
                <td title={fact == null ? undefined : formatChartMoney(fact, currency)}>
                  {fact == null ? "—" : abbr(fact)}
                </td>
                <td
                  title={diff == null ? undefined : formatChartMoney(diff, currency)}
                  data-sign={Math.sign(diff ?? 0)}
                >
                  {diff == null ? "—" : (diff > 0 ? "+" : "") + abbr(diff)}
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <th>Итого</th>
            <td title={formatChartMoney(totalPlan, currency)}>{abbr(totalPlan)}</td>
            <td title={formatChartMoney(turnover, currency)}>{abbr(turnover)}</td>
            <td title={formatChartMoney(total, currency)} data-sign={Math.sign(total)}>
              {(total > 0 ? "+" : "") + abbr(total)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export function Overview(props: OverviewProps) {
  const { snapshot: s, currentPlan, monthly, meeting, open, pay } = props;
  const [drill, setDrill] = useState<Drill>();
  const [showPlan, switchPlan] = useState(false);
  const info = useMemo(() => summaryInfo(s), [s]);
  const buckets = useMemo(() => series(s, currentPlan, monthly), [s, currentPlan, monthly]);
  const [running, accumulate] = useState(false);
  const trend = useMemo(
    () => overviewFlow(buckets, s.date, currentPlan, running),
    [buckets, s.date, currentPlan, running],
  );
  const leaders = useMemo(() => ranking(s), [s]);
  const ages = useMemo(() => aging(s), [s]);
  const actions = useMemo(
    () =>
      s.contracts
        .filter((c) => !c.excluded && (c.action || c.needsReview || c.overdue))
        .sort((a, b) => b.overdue - a.overdue || (a.nextDue || "9999").localeCompare(b.nextDue || "9999")),
    [s],
  );
  const [limit, setLimit] = useState(5);
  useImperativeHandle(props.pdf, () => () => overviewPanels(s, currentPlan, monthly, running, showPlan));
  const t = s.totals[0];
  if (!t)
    return (
      <p className="pay-empty">
        Нет договоров для сводки. Проверьте дату, валюту и отбор. Добавьте договор в разделе «Реестр договоров».
      </p>
    );
  const fmt = (n: number) => formatChartMoney(n, t.currency),
    abbr = (n: number) => short(n, t.currency);
  const totalPlan = buckets.reduce((v, b) => v + b.plan, 0);
  const amounts = reportAmounts(t);
  const coverage = coverageNote(s);
  const missing = !t.checked
    ? "Проверьте поступления"
    : !t.calculable
      ? "Проверьте условия графика"
      : "Уточните распределение и сроки";
  const review = s.contracts.filter((c) => !c.excluded && c.needsReview).length;
  const { lateDays, lateItems, refunds, waiting, next, openContracts, undated, advances, lateAccepted } = info;
  const cards = [
    [
      "turnover",
      "Поступило за период",
      refunds
        ? "Возвраты −" + abbr(refunds)
        : totalPlan
          ? percent((100 * t.turnover) / totalPlan) + " плана периода"
          : "С учётом возвратов",
    ],
    ["remaining", "Остаток к оплате", items(openContracts, ["договор", "договора", "договоров"])],
    [
      "overdue",
      "Просрочено",
      lateItems ? items(lateItems) + " · до " + lateDays + " дн." : "Нет долгов с истёкшим сроком",
    ],
    [
      "upcoming",
      "К получению · 30 дней",
      next ? items(waiting) + " · с " + dateText(next).slice(0, 5) : "Нет платежей со сроком",
    ],
  ] as const;
  return (
    <div className="pay-overview">
      <div className="pay-top">
        <div className="pay-metrics">
          {cards.map(([kind, label, sub]) => {
            const noData = amounts[kind] == null;
            const note = noData
              ? missing
              : (kind === "overdue" || kind === "upcoming") && t.overdueKnown < t.count
                ? "По известным срокам"
                : kind === "remaining" && t.calculable < t.count
                  ? "По " + t.calculable + " из " + t.count + " договоров"
                  : sub;
            const amount = noData ? "Нет расчёта" : fmt(t[kind]);
            return (
              <button
                key={kind}
                className={"pay-box metric " + kind}
                title={label + " · " + amount + " · " + note}
                onClick={() => setDrill({ kind, title: label })}
              >
                <span>
                  {label}
                  <i>
                    <svg
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d={icons[kind]} />
                    </svg>
                  </i>
                </span>
                <strong>{!noData && amount.length > 16 ? abbr(t[kind]) : amount}</strong>
                <small>{note}</small>
              </button>
            );
          })}
        </div>
      </div>
      <div className="pay-overline">
        <span>{receiptCoverage(t)}</span>
        {amounts.paid !== null && (
          <button onClick={() => setDrill({ kind: "paid", title: "Поступления с начала договоров" })}>
            С начала договоров · {fmt(amounts.paid)}
          </button>
        )}
        {coverage && <span>{coverage}</span>}
      </div>
      <div className="pay-graphs">
        <FlowPanel
          props={props}
          trend={trend}
          running={running}
          accumulate={accumulate}
          buckets={buckets}
          pick={setDrill}
        />
        <section className={"pay-box " + (showPlan ? "pay-grid-panel" : "pay-ages")}>
          <header>
            <h3>{showPlan ? "План и факт · " + (t.currency === "RUB" ? "₽" : t.currency) : "Просрочка по срокам"}</h3>
            <button
              className="pay-switch"
              title={showPlan ? "Показать распределение по срокам" : "Сравнить поступления с планом в таблице"}
              onClick={() => switchPlan(!showPlan)}
            >
              {showPlan ? "К просрочке" : "План-факт"}
            </button>
          </header>
          {showPlan ? (
            <>
              <PlanTable trend={trend} running={running} s={s} totalPlan={totalPlan} pick={setDrill} />
              <footer>
                {s.to > s.date ? "Итог включает план до " + dateText(s.to) : "Разница между фактом и планом за период"}
              </footer>
            </>
          ) : (
            <>
              <AgingRing ages={ages} currency={t.currency} pick={setDrill} checked={amounts.overdue !== null} />
              <footer>
                {amounts.overdue !== null ? (
                  <>
                    <span>
                      Авансы <b>{abbr(advances)}</b>
                    </span>
                    <span>
                      По принятым работам <b>{abbr(lateAccepted)}</b>
                    </span>
                  </>
                ) : (
                  missing
                )}
              </footer>
            </>
          )}
        </section>
      </div>
      <div className="pay-box pay-rates">
        {(
          [
            ["progressPct", "Выполнено", t.progressBase],
            ["acceptedPct", "Принято", t.acceptedBase],
            ["paidPct", "Оплачено", t.paidBase],
          ] as const
        ).map(([kind, label, base]) => {
          const count = s.contracts.filter((c) => !c.excluded && c[kind] != null).length;
          return (
            <button
              key={kind}
              onClick={() => setDrill({ kind, title: label + " · охват расчёта" })}
              title={label + " · база " + (count ? fmt(base) : "—") + " · " + count + " из " + t.count}
            >
              <span>{label}</span>
              <strong>{kind === "paidPct" && t.paidPct == null ? "—" : percent(t[kind])}</strong>
              <i>
                <b style={{ width: Math.min(100, Math.max(0, t[kind] ?? 0)) + "%" }} />
              </i>
              <small>{kind === "paidPct" && !count ? missing : "Договоры · " + count + " из " + t.count}</small>
            </button>
          );
        })}
      </div>
      <div className="pay-overline">
        <button onClick={() => setDrill({ kind: "billed", title: "Выставлено к оплате" })}>
          Выставлено к оплате · {fmt(t.billed)}
        </button>
        {amounts.excess !== null && amounts.excess > 0 && (
          <button onClick={() => setDrill({ kind: "excess", title: "Переплата" })}>Переплата · {fmt(t.excess)}</button>
        )}
        {!!undated && (
          <button onClick={() => setDrill({ kind: "noDate", title: "Не установлен срок" })}>
            Без срока · {undated}
          </button>
        )}
        {!!review && (
          <button onClick={() => setDrill({ kind: "review", title: "Договоры с замечаниями" })}>
            Договоры с замечаниями · {review}
          </button>
        )}
      </div>
      <div className="pay-graphs pay-action-grid">
        <section className="pay-box pay-tasks">
          <header>
            <h3>Приоритетные действия</h3>
            <span>{items(actions.length, ["договор", "договора", "договоров"])}</span>
          </header>
          {actions.slice(0, meeting ? 5 : limit).map((c) => {
            const line = c.lines.find((l) => l.overdue) || c.lines.find((l) => l.remaining);
            const stageId = line?.parts[0]?.stageId;
            return (
              <div className="pay-task" key={c.id}>
                <button onClick={() => open(c.id, stageId)}>
                  <span>
                    <b>{c.record.payload.customer || "Без заказчика"}</b>
                    <small>
                      {title(c)} · {line?.manager || c.record.payload.responsible || "Не назначен"}
                    </small>
                  </span>
                  <span>
                    {c.overdue > 0 && <b className="pay-late">{abbr(c.overdue)}</b>}
                    <small>{c.action || line?.action || "Сверить данные"}</small>
                  </span>
                </button>
                {pay && (
                  <button className="pay-text" onClick={() => pay(c.id, stageId, line?.id)}>
                    + Оплата
                  </button>
                )}
              </div>
            );
          })}
          {!actions.length && <p>Срочных действий нет.</p>}
          {!meeting && limit < actions.length && (
            <button className="pay-text" onClick={() => setLimit(limit + 25)}>
              Показать ещё · {actions.length - limit}
            </button>
          )}
        </section>
        <section className="pay-box pay-leaders">
          <header>
            <h3>Просрочка по заказчикам</h3>
          </header>
          {leaders.map((row) => (
            <button
              key={row.ids.join("|")}
              title={row.name + " · " + fmt(row.amount)}
              onClick={() => setDrill({ kind: "customer", title: row.name, customers: row.ids })}
            >
              <span>{row.name}</span>
              <strong>{abbr(row.amount)}</strong>
              <i>
                <b style={{ width: (100 * row.amount) / leaders[0].amount + "%" }} />
              </i>
            </button>
          ))}
          {!leaders.length && <p>{amounts.overdue == null ? missing : "По известным срокам просрочек нет."}</p>}
        </section>
      </div>
      <details className="pay-box">
        <summary>Точные суммы по интервалам</summary>
        <div className="pay-scroll">
          <table className="pay-table">
            <thead>
              <tr>
                <th>Период</th>
                <th className="num">План</th>
                <th className="num">Факт</th>
                <th className="num">Прогноз</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr key={b.start}>
                  <td>
                    {dateText(b.start)} — {dateText(b.end)}
                  </td>
                  <td className="num">{fmt(b.plan)}</td>
                  <td className="num">{b.start > s.date ? "—" : fmt(b.fact)}</td>
                  <td className="num">
                    {b.end < s.date || (amounts.upcoming == null && !b.forecast) ? "—" : fmt(b.forecast)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {drill && <Breakdown {...props} drill={drill} close={() => setDrill(undefined)} />}
    </div>
  );
}
