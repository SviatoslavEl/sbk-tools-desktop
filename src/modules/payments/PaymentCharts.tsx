import { periodLabel } from "./paymentReport";
import { useImperativeHandle, useMemo, useState, type CSSProperties } from "react";
import { Dialog } from "../../components/Dialog";
import { useViewState } from "../../hooks/useViewState";
import { daysBetween } from "./calendar";
import { chartRows, metrics, type ChartRow, type ChartSource, type Dimension } from "./chartData";
import type { Graphic, SeriesKey } from "./chartLayout";
import { coverageNote, receiptCoverage, seriesColor } from "./insights";
import { Breakdown, type OverviewProps } from "./Overview";
import { PaymentPlot, valueText, type Unit } from "./PaymentPlot";
import { dateText, title } from "./selection";
import type { Snapshot } from "./types";
import "./charts.css";

const subjects = {
  flow: "Динамика платежей",
  money: "Оплаты и остатки",
  aging: "Просрочка по дням",
  rates: "Ход исполнения",
};
const dimensions = {
  customer: "По заказчикам",
  performer: "По нашим юрлицам",
  manager: "По ответственным",
  contract: "По договорам",
};
const columns = {
  customer: "Заказчик",
  performer: "Наше юрлицо",
  manager: "Ответственный по договору",
  contract: "Договор",
};
const views: { type: Graphic | "table"; label: string; icon: string }[] = [
  { type: "column", label: "Столбцы", icon: "M3 19V9h3v10zM10 19V4h3v15zM17 19v-7h3v7z" },
  { type: "line", label: "Линии", icon: "M2 17l6-8 5 4 8-9M3 21h18" },
  { type: "area", label: "Области", icon: "M3 19V9l5 4 5-9 4 7 4-4v12z" },
  { type: "bar", label: "Полосы", icon: "M3 4h15v3H3zM3 11h9v3H3zM3 18h18v3H3z" },
  {
    type: "ring",
    label: "Кольцо",
    icon: "M11 3a9 9 0 1 0 10 10h-5a4 4 0 1 1-5-5zM14 3v5a4 4 0 0 1 2 2h5a9 9 0 0 0-7-7z",
  },
  { type: "table", label: "Таблица", icon: "M3 4h18v16H3zM3 10h18M3 15h18M10 10v10" },
];
interface Setting {
  kind: Graphic;
  keys: string[];
  slice?: string;
}
const defaults: Record<ChartSource, Setting> = {
  flow: { kind: "column", keys: ["plan", "fact", "forecast"] },
  money: { kind: "bar", keys: ["paid", "remaining", "overdue"] },
  rates: { kind: "column", keys: ["progressPct", "acceptedPct", "paidPct"] },
  aging: { kind: "bar", keys: ["amount"] },
};

// Calculate across the full filtered selection, including groups on other pages.
// Rates are weighted by the contract value in the ledger, not by the number of groups.
function seriesTotal(rows: ChartRow[], key: string, snapshot: Snapshot) {
  if (key === "progressPct" || key === "acceptedPct" || key === "paidPct") {
    return snapshot.totals[0]?.[key] ?? null;
  }
  let sum: number | null = null;
  for (const row of rows) {
    const value = row.values[key];
    if (value != null) sum = (sum ?? 0) + value;
  }
  return sum;
}

function DataTable({
  heading,
  rows,
  keys,
  unit,
  currency,
  select,
}: {
  heading: string;
  rows: ChartRow[];
  keys: SeriesKey[];
  unit: Unit;
  currency: string;
  select: (row: ChartRow) => void;
}) {
  const [limit, more] = useState(60);
  return (
    <>
      <div className="pay-scroll">
        <table className="pay-table">
          <thead>
            <tr>
              <th>{heading}</th>
              {keys.map((k) => (
                <th key={k.key} className="num">
                  {k.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((r) => (
              <tr key={r.id}>
                <td>
                  <button className="pay-text" onClick={() => select(r)}>
                    {r.drill?.title || r.label}
                  </button>
                </td>
                {keys.map((k) => (
                  <td className="num" key={k.key}>
                    {valueText(r.values[k.key], unit, currency)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > limit && (
        <button className="secondary" onClick={() => more(limit + 60)}>
          Показать ещё · {rows.length - limit}
        </button>
      )}
    </>
  );
}

function GroupDetails({
  snapshot,
  rows,
  keys,
  unit,
  source,
  open,
  inspect,
  close,
}: {
  snapshot: Snapshot;
  rows: ChartRow[];
  keys: SeriesKey[];
  unit: Unit;
  source: ChartSource;
  open: (id: string) => void;
  inspect: (row: ChartRow) => void;
  close: () => void;
}) {
  const contracts = rows.length === 1 ? rows[0].contracts : undefined;
  const details = contracts
    ? chartRows({ ...snapshot, contracts }, source, "contract", false, false).map((r) => {
        const c = r.contracts![0];
        return { ...r, label: title(c) + " · " + c.record.payload.customer };
      })
    : rows;
  return (
    <Dialog title={contracts ? rows[0].label : "Остальные группы"} onClose={close} width="910px">
      <div className="dialog-body pay-area">
        <DataTable
          heading={contracts ? "Договор и заказчик" : "Группа"}
          rows={details}
          keys={keys}
          unit={unit}
          currency={snapshot.totals[0].currency}
          select={(r) => (contracts ? open(r.contracts![0].id) : inspect(r))}
        />
      </div>
    </Dialog>
  );
}

export function PaymentCharts(props: OverviewProps & { hidden: boolean }) {
  const { snapshot, monthly, setMonthly, currentPlan, setCurrentPlan, hidden } = props;
  const [source, changeSource] = useViewState<ChartSource>("payments.chart.source", "flow");
  const [dimension, group] = useViewState<Dimension>("payments.chart.dimension", "customer");
  const [config, configure] = useViewState("payments.chart.settings", defaults);
  const [offset, move] = useState(0);
  const [detail, show] = useState<{ rows: ChartRow[]; origin: Snapshot }>();
  const [asTable, showTable] = useState(false);
  const selected = config[source];
  const { kind } = selected;
  const ring = kind === "ring";
  const activeKeys = ring ? [selected.slice || selected.keys[0]] : selected.keys;
  const isGrouped = source === "money" || source === "rates";
  const effectiveDimension = hidden && ["performer", "manager"].includes(dimension) ? "customer" : dimension;
  const options = metrics[source].map(({ key, label }, i) => ({ key, label, color: seriesColor(source, key, i) }));
  const keys = options.filter((k) => activeKeys.includes(k.key));
  const primary = keys[0].key;
  const unit: Unit = source === "rates" ? "rates" : primary === "count" ? "count" : "money";
  const rows = useMemo(() => {
    const list = chartRows(snapshot, source, effectiveDimension, monthly, currentPlan);
    if (source === "flow") {
      // A future week has no actual yet. A past week cannot contain a forecast.
      for (const row of list) {
        if (row.drill?.start && row.drill.start > snapshot.date) row.values.fact = null;
        if (row.drill?.end && row.drill.end < snapshot.date) row.values.forecast = null;
      }
    }
    return isGrouped
      ? list.sort(
          (a, b) =>
            (b.values[primary] ?? -Infinity) - (a.values[primary] ?? -Infinity) || a.label.localeCompare(b.label, "ru"),
        )
      : list;
  }, [snapshot, source, effectiveDimension, monthly, currentPlan, isGrouped, primary]);
  function update(patch: Partial<Setting>) {
    configure({ ...config, [source]: { ...selected, ...patch } });
    move(0);
  }
  function toggle(key: string) {
    if (source === "aging") update({ keys: [key], slice: key });
    else if (ring) update({ slice: key });
    else if (!selected.keys.includes(key)) update({ keys: [...selected.keys, key] });
    else if (selected.keys.length > 1) update({ keys: selected.keys.filter((v) => v !== key) });
  }
  function chooseGraphic(next: Graphic | "table") {
    if (next === "table") {
      showTable(!asTable);
      return;
    }
    showTable(false);
    if (next === kind) return;
    update({ kind: next, slice: next === "ring" ? primary : undefined });
  }
  function inspect(selection: ChartRow[]) {
    const first = selection[0];
    if (selection.length === 1 && first.contracts?.length === 1) props.open(first.contracts[0].id);
    else show({ origin: snapshot, rows: selection });
  }
  const picked = detail?.origin === snapshot ? detail.rows : undefined;
  const close = () => show(undefined);
  const total = snapshot.totals[0];
  const currency = total?.currency ?? "";
  const pageSize = kind === "bar" || isGrouped ? 8 : 12;
  const start = Math.min(offset, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
  const paging = kind !== "ring" && rows.length > pageSize && !asTable;
  const visible = paging ? rows.slice(start, start + pageSize) : rows;
  const period = source === "flow" || (source === "money" && activeKeys.includes("turnover"));
  const caption = [
    !props.meeting && period && dateText(snapshot.from) + " — " + dateText(snapshot.to),
    !props.meeting && (period ? "на " : "На ") + dateText(snapshot.date),
    isGrouped && effectiveDimension === "manager" && "Ответственный по договору",
    source === "rates" && "Итоги с учётом стоимости договоров",
    total && receiptCoverage(total),
    currency && total.paidKnown && "С начала договоров " + valueText(total.paid, "money", currency),
    coverageNote(snapshot),
    ring && !asTable && "Доли по одному показателю",
    paging && "Итоги по всей выборке",
  ]
    .filter(Boolean)
    .join(" · ");
  const heading =
    source === "flow"
      ? monthly
        ? "Месяц"
        : "Неделя"
      : source === "aging"
        ? "Дни просрочки"
        : columns[effectiveDimension];
  useImperativeHandle(props.pdf, () => () => [
    {
      title: subjects[source],
      heading,
      subtitle:
        source === "flow"
          ? periodLabel(monthly, currentPlan)
          : isGrouped
            ? dimensions[effectiveDimension] + (source === "rates" ? " · Итоги с учётом стоимости договоров" : "")
            : "По дням просрочки",
      unit,
      kind: asTable ? ("table" as const) : kind,
      keys: keys.map((k) => ({ ...k, total: seriesTotal(rows, k.key, snapshot) })),
      rows: [
        ...rows.map((r) => ({ label: r.label, detail: r.drill?.title, values: r.values })),
        ...(asTable && rows.length
          ? [
              {
                label: "Итого по выборке",
                values: Object.fromEntries(keys.map((k) => [k.key, seriesTotal(rows, k.key, snapshot)])),
              },
            ]
          : []),
      ],
      format: (n: number | null) => (n === null ? "—" : valueText(n, unit, currency)),
    },
  ]);
  const lockedMonthly = daysBetween(snapshot.from, snapshot.to) > 730;
  return (
    <section className="pay-box payviz" aria-label="Конструктор графиков">
      <div className="payviz-head">
        <div className="payviz-controls">
          <h3 aria-label={subjects[source]}>
            <select
              aria-label="Данные графика"
              value={source}
              onChange={(e) => {
                changeSource(e.target.value as ChartSource);
                move(0);
              }}
            >
              {Object.entries(subjects).map(([v, n]) => (
                <option key={v} value={v}>
                  {n}
                </option>
              ))}
            </select>
          </h3>
          {isGrouped && (
            <select
              aria-label="Группировка графика"
              value={effectiveDimension}
              onChange={(e) => {
                group(e.target.value as Dimension);
                move(0);
              }}
            >
              {Object.entries(dimensions)
                .filter(([v]) => !hidden || v === "customer" || v === "contract")
                .map(([v, n]) => (
                  <option key={v} value={v}>
                    {n}
                  </option>
                ))}
            </select>
          )}
          {source === "flow" && (
            <>
              <select
                aria-label="Интервал графика"
                value={monthly ? "months" : "weeks"}
                disabled={lockedMonthly}
                title={lockedMonthly ? "Для периода больше двух лет показаны месяцы" : undefined}
                onChange={(e) => {
                  setMonthly(e.target.value === "months");
                  move(0);
                }}
              >
                <option value="weeks">По неделям</option>
                <option value="months">По месяцам</option>
              </select>
              <select
                aria-label="План для сравнения"
                value={currentPlan ? "current" : "initial"}
                onChange={(e) => setCurrentPlan(e.target.value === "current")}
              >
                <option value="initial">Исходный план</option>
                <option value="current">Действующий план</option>
              </select>
            </>
          )}
        </div>
        <div className="payviz-types" role="group" aria-label="Тип диаграммы">
          {views.map((v) => (
            <button
              key={v.type}
              aria-label={v.label}
              disabled={v.type === "ring" && source === "rates"}
              title={
                v.type === "ring" && source === "rates" ? "Проценты исполнения не образуют доли одного целого" : v.label
              }
              aria-pressed={asTable ? v.type === "table" : v.type === kind}
              onClick={() => chooseGraphic(v.type)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
                aria-hidden="true"
              >
                <path d={v.icon} fill={v.type === "area" ? "currentColor" : "none"} fillOpacity=".2" />
              </svg>
              <span>{v.label}</span>
            </button>
          ))}
        </div>
      </div>
      {caption && (
        <div className="payviz-caption">
          <span>{caption}</span>
          {paging && (
            <span className="payviz-pages">
              <button disabled={!start} aria-label="Предыдущие группы" onClick={() => move(start - pageSize)}>
                ‹
              </button>
              {start + 1}–{start + visible.length} из {rows.length}
              <button
                disabled={start + pageSize >= rows.length}
                aria-label="Следующие группы"
                onClick={() => move(start + pageSize)}
              >
                ›
              </button>
            </span>
          )}
        </div>
      )}
      <div className="payviz-keys" role="group" aria-label="Показатели графика">
        {options.map((k) => {
          const active = activeKeys.includes(k.key);
          const locked = active && keys.length === 1;
          const amount =
            active && (!ring || asTable) && rows.length
              ? valueText(seriesTotal(rows, k.key, snapshot), unit, currency)
              : "";
          return (
            <button
              key={k.key}
              aria-pressed={active}
              aria-label={k.label}
              aria-description={amount || undefined}
              onClick={() => toggle(k.key)}
              disabled={locked}
              title={
                locked
                  ? ring || source === "aging"
                    ? "Выберите другой показатель"
                    : "Для отключения выберите ещё один показатель"
                  : active
                    ? "Скрыть показатель"
                    : "Показать показатель"
              }
              style={{ "--series-color": k.color } as CSSProperties}
            >
              <span>
                <i aria-hidden="true" />
                {k.label}
              </span>
              {amount && <strong>{amount}</strong>}
            </button>
          );
        })}
      </div>
      {!rows.length ? (
        <p className="payviz-empty" role="status">
          Нет договоров. Измените дату или фильтры.
        </p>
      ) : asTable ? (
        <DataTable
          heading={heading}
          rows={rows}
          keys={keys}
          unit={unit}
          currency={currency}
          select={(r) => inspect([r])}
        />
      ) : visible.every((r) => keys.every((k) => r.values[k.key] == null)) ? (
        <p className="payviz-empty" role="status">
          {source === "flow"
            ? "Нет данных по выбранным показателям за этот период. Измените период или выберите другой показатель."
            : "Выбранные показатели пока нельзя рассчитать. Проверьте условия договоров и даты сверки."}
        </p>
      ) : (
        <PaymentPlot rows={visible} keys={keys} unit={unit} currency={currency} kind={kind} onRows={inspect} />
      )}
      {picked &&
        (picked[0].drill && picked.length === 1 ? (
          <Breakdown {...props} drill={picked[0].drill} close={close} />
        ) : (
          <GroupDetails
            rows={picked}
            keys={keys}
            source={source}
            snapshot={snapshot}
            unit={unit}
            open={props.open}
            inspect={(row) => inspect([row])}
            close={close}
          />
        ))}
    </section>
  );
}
