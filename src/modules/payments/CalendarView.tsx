import { useState } from "react";
import { useViewState } from "../../hooks/useViewState";
import { addDays, daysBetween } from "./calendar";
import { dateText, title, type Item } from "./selection";
import { short, type ViewActions } from "./Overview";
import { formatMoney } from "./money";

export function calendarItems({ contracts, date }: ViewActions["snapshot"], forecast: boolean) {
  const days = new Map<string, Item[]>(),
    late: Item[] = [],
    unknown: Item[] = [];
  for (const c of contracts)
    if (!c.excluded)
      for (const l of c.lines) {
        if (!l.remaining) continue;
        const item: Item = {
          c,
          amount: l.remaining,
          date: l.due,
          label: l.kind,
          manager: l.manager,
          line: l,
          stageId: l.parts[0]?.stageId,
        };
        const day = forecast && l.forecast && l.forecast >= date ? l.forecast : l.due;
        if (c.paidPct === null || l.needsAllocation) {
          unknown.push(item);
          continue;
        }
        if (l.overdue && (!forecast || !day || day < date)) {
          late.push(item);
          continue;
        }
        if (!day || (forecast && day < date)) {
          unknown.push(item);
          continue;
        }
        const bucket = days.get(day) ?? [];
        bucket.push(item);
        days.set(day, bucket);
      }
  return { days, late, unknown };
}
const modes = ["Неделя", "Месяц", "90 дней"] as const;
export function CalendarView({ snapshot: s, open, pay, today }: ViewActions & { today: string }) {
  const [mode, change] = useViewState<(typeof modes)[number]>("payments.calendar.mode", "Месяц");
  const [forecast, toggle] = useViewState("payments.forecast", false);
  const [anchor, setAnchor] = useState(s.date);
  const [focus, setFocus] = useState(s.date);
  const weekday = (date: string) => (new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7;
  const start =
    mode === "Неделя" ? addDays(anchor, -weekday(anchor)) : mode === "Месяц" ? anchor.slice(0, 8) + "01" : anchor;
  const count =
    mode === "Неделя"
      ? 7
      : mode === "Месяц"
        ? new Date(Date.UTC(+anchor.slice(0, 4), +anchor.slice(5, 7), 0)).getUTCDate()
        : 90;
  const currency = s.totals[0]?.currency ?? "RUB";
  const end = addDays(start, count - 1);
  const { days, late, unknown } = calendarItems(s, forecast);
  function go(date: string) {
    setAnchor(date);
    setFocus(date);
  }
  const total = (rows: Item[]) => rows.reduce((v, r) => v + r.amount, 0);
  const table = (rows: Item[]) => (
    <div className="pay-scroll">
      <table className="pay-table">
        <thead>
          <tr>
            <th>Договор</th>
            <th>Основание</th>
            <th>Срок по договору</th>
            <th>Прогноз</th>
            <th className="num">Осталось</th>
            <th>Действие</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ c, line: l, stageId, amount }, i) => (
            <tr key={i}>
              <td>
                <button className="pay-text" onClick={() => open(c.id, stageId)}>
                  {title(c)} · {c.record.payload.customer}
                </button>
                <small>{l?.manager}</small>
              </td>
              <td>
                {l?.kind}
                <small>{l?.status}</small>
              </td>
              <td>{dateText(l?.due)}</td>
              <td>{dateText(l?.forecast)}</td>
              <td className="num">{formatMoney(amount, currency)}</td>
              <td>
                {l?.action}
                {pay && (
                  <button className="pay-text" onClick={() => pay(c.id, stageId, l?.id)}>
                    + Оплата
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  const details = days.get(focus) ?? [];
  return (
    <section className="pay-box">
      <div className="pay-heading">
        <div className="pay-options">
          {modes.map((m) => (
            <button
              key={m}
              aria-pressed={mode === m}
              onClick={() => {
                change(m);
                go(s.date);
              }}
            >
              {m}
            </button>
          ))}
          <button aria-pressed={forecast} onClick={() => toggle(!forecast)}>
            {forecast ? "Прогноз" : "Договорные сроки"} ⇄
          </button>
        </div>
        <div className="pay-options">
          <button aria-label="Предыдущий интервал" onClick={() => go(addDays(start, mode === "90 дней" ? -90 : -1))}>
            ←
          </button>
          <b>
            {dateText(start)} — {dateText(end)}
          </b>
          <button aria-label="Следующий интервал" onClick={() => go(addDays(end, 1))}>
            →
          </button>
          <button onClick={() => go(s.date)}>К дате отчёта</button>
          {s.date !== today && <button onClick={() => go(today)}>Сегодня</button>}
        </div>
      </div>
      <p className="pay-caption">
        {forecast
          ? "Ожидаемая дата имеет приоритет над сроком."
          : "Только подтверждённые сроки. Прогноз показывается отдельно."}{" "}
        Ближайшие 7 дней выделены тёмным, 30 дней — светлым.
      </p>
      <div className="pay-calendar">
        {["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((d) => (
          <b key={d}>{d}</b>
        ))}
        {Array.from({ length: count }, (_, i) => {
          const day = addDays(start, i),
            rows = days.get(day) ?? [],
            d = daysBetween(s.date, day);
          return (
            <button
              key={day}
              aria-pressed={focus === day}
              style={!i ? { gridColumn: weekday(start) + 1 } : undefined}
              className={d < 0 ? "past" : d < 7 ? "week" : d < 30 ? "month" : ""}
              title={dateText(day) + " · " + formatMoney(total(rows), currency)}
              onClick={() => setFocus(day)}
            >
              <span>
                {day.slice(8)}
                {mode === "90 дней" ? "." + day.slice(5, 7) : ""}
                {day === today ? " · сегодня" : d === 0 ? " · срез" : ""}
              </span>
              <strong>{rows.length ? short(total(rows), currency) : ""}</strong>
            </button>
          );
        })}
      </div>
      <h3>
        {dateText(focus)} · {details.length ? formatMoney(total(details), currency) : "Нет открытых платежей"}
      </h3>
      {!!details.length && table(details)}
      {!!late.length && (
        <details open>
          <summary className="pay-late">
            {forecast ? "Просрочка без актуального обещания" : "Пропущенные сроки"} ·{" "}
            {formatMoney(total(late), currency)}
          </summary>
          {table(late)}
        </details>
      )}
      {!!unknown.length && (
        <details>
          <summary>Без даты или на сверку · {unknown.length}</summary>
          {table(unknown)}
        </details>
      )}
    </section>
  );
}
