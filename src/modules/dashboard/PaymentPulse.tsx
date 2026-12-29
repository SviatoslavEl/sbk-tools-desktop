import { DashboardIcon } from "./DashboardIcon";
import { useId, useMemo, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { addDays, daysBetween } from "../payments/calendar";
import { coverageNote, receiptCoverage, reportAmounts } from "../payments/insights";
import { formatChartMoney } from "../payments/money";
import { dateText, detailItems, title } from "../payments/selection";
import { aging } from "../payments/series";
import type { Snapshot } from "../payments/types";
import { itemTitles } from "./layout";
import "./paymentPulse.css";

const measures = itemTitles.payments;
type Measure = keyof typeof measures;
const allMeasures = Object.keys(measures) as Measure[];

export function paymentPulseMeasures(requested: readonly string[] = allMeasures) {
  return [...new Set(requested)].filter((key): key is Measure => allMeasures.some((id) => id === key));
}

/** The home query always starts on the first of this month. Keep each currency isolated. */
export function paymentPulse(receipts: Snapshot, currency: string) {
  const snapshot = {
    ...receipts,
    contracts: receipts.contracts.filter((c) => !c.excluded && c.currency === currency),
    totals: receipts.totals.filter((t) => t.currency === currency),
  };
  const flow = Array<number>(daysBetween(snapshot.from, snapshot.date) + 1).fill(0);
  const due = Array<number>(5).fill(0);
  let hasMonthlyEntries = false;
  let oldest = 0;
  let next = "";
  const end = addDays(snapshot.date, 29);
  for (const c of snapshot.contracts) {
    for (const f of c.flows)
      if (f.date >= snapshot.from && f.date <= snapshot.date) {
        hasMonthlyEntries = true;
        flow[daysBetween(snapshot.from, f.date)] += f.amount;
      }
    if (c.paidPct === null) continue;
    for (const line of c.lines) {
      if (line.overdue > 0) oldest = Math.max(oldest, line.daysLate);
      if (!line.remaining || line.needsAllocation || !line.due || line.due < snapshot.date || line.due > end) continue;
      due[Math.floor(daysBetween(snapshot.date, line.due) / 6)] += line.remaining;
      if (!next || next > line.due) next = line.due;
    }
  }
  const accumulated = [0];
  for (const amount of flow) accumulated.push(accumulated[accumulated.length - 1] + amount);
  return { snapshot, accumulated, due, oldest, next, ages: aging(snapshot), hasMonthlyEntries };
}

function Inflow({ values, from, to, currency }: { values: number[]; from: string; to: string; currency: string }) {
  const [day, highlight] = useState<number>();
  const index = day !== undefined && day < values.length ? day : undefined;
  const id = useId();
  const floor = Math.min(...values),
    ceiling = Math.max(...values);
  const pointY = (n: number) => 36 - ((n - floor) / (ceiling - floor)) * 31;
  if (ceiling === floor) return <span className="home-none">Поступления равны возвратам</span>;
  const points = values
    .map((n, i) => (i === 0 ? "M0 " + pointY(0) : "H" + (i * 256) / (values.length - 1) + "V" + pointY(n)))
    .join(" ");
  return (
    <>
      <svg
        viewBox="0 0 260 40"
        preserveAspectRatio="none"
        aria-hidden="true"
        onPointerMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          const fraction = (event.clientX - bounds.left) / bounds.width;
          highlight(Math.max(1, Math.min(values.length - 1, Math.ceil(fraction * (values.length - 1)))));
        }}
        onPointerCancel={() => highlight(undefined)}
        onPointerLeave={() => highlight(undefined)}
      >
        <defs>
          <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity=".4" />
            <stop offset="100%" stopColor="currentColor" stopOpacity=".015" />
          </linearGradient>
        </defs>
        <path d={points + "V" + pointY(0) + "H0Z"} fill={"url(#" + id + ")"} />
        <path d={"M0 " + pointY(0) + "H260"} fill="none" stroke="#c7dafe" opacity=".58" strokeDasharray="3 4" />
        <path
          d={points}
          fill="none"
          stroke="currentColor"
          strokeLinejoin="round"
          strokeWidth="2.4"
          vectorEffect="non-scaling-stroke"
        />
        {index !== undefined && (
          <path d={"M" + (index * 256) / (values.length - 1) + " 0V40"} stroke="currentColor" strokeDasharray="2 2" />
        )}
        <circle
          cx={index !== undefined ? (index * 256) / (values.length - 1) : 256}
          cy={pointY(values[index ?? values.length - 1])}
          r="3.2"
          stroke="white"
          fill="currentColor"
        />
      </svg>
      <span className="home-caption">
        {index === undefined
          ? "С " + dateText(from).slice(0, 5) + " по " + dateText(to).slice(0, 5) + " · с возвратами"
          : "На " + dateText(addDays(from, index - 1)).slice(0, 5) + " · " + formatChartMoney(values[index], currency)}
      </span>
    </>
  );
}

function Bands({
  sums,
  labels,
  currency,
  start,
  caption,
}: {
  sums: number[];
  labels: string[];
  currency: string;
  start?: string;
  caption: string;
}) {
  const [index, highlight] = useState<number>();
  const period = (i: number) =>
    start
      ? dateText(addDays(start, 6 * i)).slice(0, 5) + "–" + dateText(addDays(start, 6 * i + 5)).slice(0, 5)
      : labels[i] + " дн.";
  const max = Math.max(...sums);
  return (
    <>
      <span
        className="home-bands"
        onPointerLeave={() => highlight(undefined)}
        onPointerCancel={() => highlight(undefined)}
      >
        {sums.map((n, i) => (
          <span key={i} onPointerEnter={() => highlight(i)}>
            <i>
              <b style={{ height: (max > 0 ? (n / max) * 100 : 0) + "%" }} />
            </i>
            <small>{labels[i]}</small>
          </span>
        ))}
      </span>
      <span className="home-caption">
        {index === undefined ? caption : period(index) + " · " + formatChartMoney(sums[index], currency)}
      </span>
    </>
  );
}

interface Props {
  receipts: Snapshot;
  visibleMeasures?: readonly string[];
  go?: (id?: string) => void;
  loading: boolean;
  error: boolean;
}
function Drill({
  kind,
  snapshot,
  close,
  go,
}: {
  kind: Measure;
  snapshot: Snapshot;
  close: () => void;
  go: Props["go"];
}) {
  const rows = useMemo(() => detailItems(snapshot, { kind, title: measures[kind] }), [snapshot, kind]);
  const [limit, more] = useState(40);
  const total = snapshot.totals[0];
  const count = new Set(rows.map(({ c }) => c.id)).size;
  const partial = total.overdueKnown < total.count;
  return (
    <Dialog
      title={measures[kind] + " · " + formatChartMoney(total[kind], total.currency)}
      width="770px"
      description={"На " + dateText(snapshot.date) + " · договоров " + count}
      onClose={close}
    >
      <div className="dialog-body home-payment-items">
        {rows.slice(0, limit).map(({ c, label, date, amount }, i) => (
          <button
            type="button"
            key={i}
            onClick={() => {
              close();
              go?.(c.id);
            }}
            disabled={!go}
          >
            <span>
              <strong>
                {title(c)}
                {c.record.payload.customer && " · " + c.record.payload.customer}
              </strong>
              <small>
                {dateText(date)} · {label}
              </small>
            </span>
            <strong>{formatChartMoney(amount, c.currency)}</strong>
            <ToolIcon name="arrow-right" width={15} height={15} />
          </button>
        ))}
        {!rows.length && (
          <p>
            {kind === "turnover"
              ? "За месяц нет подтверждённых операций."
              : partial
                ? "По известным срокам нет платежей для этого показателя."
                : "Нет операций по этому показателю."}
          </p>
        )}
        {limit < rows.length && (
          <button className="secondary" type="button" onClick={() => more(limit + 40)}>
            Показать ещё · {rows.length - limit}
          </button>
        )}
      </div>
    </Dialog>
  );
}

export function PaymentPulse({ receipts, go, loading, error, visibleMeasures = allMeasures }: Props) {
  const [unit, setUnit] = useState("RUB");
  const [kind, pick] = useState<Measure>();
  const total = receipts.totals.find((t) => t.currency === unit) ?? receipts.totals[0];
  const currency = total?.currency ?? "";
  const pulse = useMemo(() => paymentPulse(receipts, currency), [receipts, currency]);
  const { accumulated, due, oldest, next, ages, snapshot } = pulse;
  const amounts = total && reportAmounts(total);
  const available = (key: Measure) =>
    !!currency && (key === "turnover" ? !!total?.checked || pulse.hasMonthlyEntries : amounts?.[key] != null);
  const stamp = dateText(receipts.date);
  const visible = paymentPulseMeasures(visibleMeasures);
  const partial = !!total && total.overdueKnown < total.count;
  const knownScope = total && total.overdueKnown < total.checked ? "По известным срокам" : "По сверенным договорам";
  const otherPartial = receipts.totals.some((t) => t.currency !== currency && t.overdueKnown < t.count);
  const otherUnchecked = receipts.totals.some((t) => t.currency !== currency && t.checked < t.count);
  if (!visible.length) return null;
  return (
    <section className="dashboard-receipts" aria-label="Контроль оплат" data-workspace-viewer-allowed>
      <div className="home-section-head">
        <h2>
          <ToolIcon name="payments" />
          Контроль оплат
        </h2>
        <span className="home-as-of">на {stamp}</span>
        {total && (
          <span className={"home-checked" + (total.checked === total.count ? " complete" : "")}>
            {total.checked === total.count ? (
              <ToolIcon name="check" width={13} height={13} />
            ) : (
              <DashboardIcon name="warning" size={13} />
            )}
            {receiptCoverage(total)}
          </span>
        )}
        {currency && amounts?.paid != null && visible.includes("turnover") && (
          <span className="home-as-of">С начала договоров · {formatChartMoney(amounts.paid, currency)}</span>
        )}
        {(partial || otherPartial) && (
          <span className="home-partial" role="status">
            {partial
              ? total.checked === total.count ? "Проверьте график и сроки" : "Данные неполные"
              : otherUnchecked ? "Есть несверенные договоры в других группах" : "В других группах не все сроки определены"}
          </span>
        )}
        {receipts.totals.length > 1 && (
          <select
            value={currency}
            aria-label="Валюта показателей"
            onChange={(event) => {
              pick(undefined);
              setUnit(event.target.value);
            }}
          >
            {receipts.totals.map(({ currency }) => (
              <option key={currency} value={currency}>
                {currency || "Без валюты"}
              </option>
            ))}
          </select>
        )}
        {go && (
          <button type="button" className="home-open" onClick={() => go()} aria-label="Открыть сводку">
            <span>Открыть сводку</span>
            <span className="home-open-short">Сводка</span> <ToolIcon name="arrow-right" width={15} height={15} />
          </button>
        )}
      </div>
      {total && !currency ? (
        <p className="home-no-contracts">
          <span className="home-measure-icon">
            <DashboardIcon name="warning" />
          </span>
          Валюта не указана. Для расчёта итогов откройте сводку и проверьте условия договоров.
        </p>
      ) : total ? (
        <div className="home-pulse" data-count={visible.length}>
          {visible.map((key) => {
            const ready = available(key);
            const amount = ready ? formatChartMoney(total[key], currency) : !total.checked ? "На сверку" : "Нет расчёта";
            return (
              <button
                type="button"
                className={"home-measure " + key}
                key={key}
                onClick={() => pick(key)}
                disabled={!ready}
                aria-label={
                  measures[key] + " · " + amount +
                  (ready && partial ? (key === "turnover" ? " · по журналу" : " · " + knownScope.toLowerCase()) : "")
                }
              >
                <span className="home-key">
                  <span className="home-measure-icon">
                    <DashboardIcon name={key} />
                  </span>
                  {measures[key]}
                  {ready && <ToolIcon name="arrow-right" width={15} height={15} />}
                </span>
                <strong className={amount.length > 18 ? "home-long" : undefined}>{amount}</strong>
                {!ready ? (
                  <span className="home-none">
                    {!total.checked ? "Подтвердите поступления по договорам" : "Проверьте график, распределение и сроки"}
                  </span>
                ) : key === "turnover" ? (
                  pulse.hasMonthlyEntries ? (
                    <Inflow values={accumulated} from={receipts.from} to={receipts.date} currency={currency} />
                  ) : (
                    <span className="home-none">За месяц нет подтверждённых операций</span>
                  )
                ) : key === "overdue" ? (
                  <>
                    {oldest ? (
                      <>
                        <Bands
                          sums={ages.map((b) => b.amount)}
                          labels={ages.map((b) => b.label)}
                          currency={currency}
                          caption={"Дни просрочки · макс. " + oldest}
                        />
                      </>
                    ) : (
                      <span className="home-none">
                        {partial ? knownScope + " просрочек нет" : "Платежей с истёкшим сроком нет"}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {next ? (
                      <>
                        <Bands
                          start={receipts.date}
                          sums={due}
                          labels={due.map((_, i) => dateText(addDays(receipts.date, i * 6)).slice(0, 5))}
                          currency={currency}
                          caption={"По 6 дней · ближайший " + dateText(next).slice(0, 5)}
                        />
                      </>
                    ) : (
                      <span className="home-none">
                        {partial ? knownScope + " нет открытых платежей" : "Нет открытых платежей"} со
                        сроком до {dateText(addDays(receipts.date, 29))} включительно
                      </span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <p className="home-no-contracts">
          <span className="home-measure-icon">
            <DashboardIcon name="turnover" />
          </span>
          {loading
            ? "Обновляем показатели…"
            : error
              ? "Не удалось получить данные договоров."
              : "Суммы появятся после добавления договоров в реестр."}
        </p>
      )}
      {total && kind && available(kind) && visible.includes(kind) && (
        <Drill kind={kind} snapshot={snapshot} go={go} close={() => pick(undefined)} />
      )}
      {currency && total?.count === 1 && snapshot.contracts[0]?.checkedThrough && (
        <small className="home-as-of">{coverageNote(snapshot)}</small>
      )}
    </section>
  );
}
