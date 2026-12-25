import { useMemo, useState } from "react";
import { useViewState } from "../../hooks/useViewState";
import { dateText, title, percent } from "./selection";
import { formatMoney } from "./money";
import type { ViewActions } from "./Overview";
import type { Ledger, Operation } from "./types";
import type { PaymentDialogProps } from "./PaymentDialog";

interface RowProps extends ViewActions {
  selected: string[];
  select: (ids: string[]) => void;
}
export function Register({ snapshot: s, selected, select, open, pay }: RowProps) {
  const [limit, more] = useState(60);
  const [sort, setSort] = useViewState("payments.sort", "overdue");
  const [reverse, flip] = useViewState("payments.reverse", false);
  const rows = useMemo(
    () =>
      s.contracts.slice().sort((a, b) => {
        const n =
          sort === "customer"
            ? a.record.payload.customer.localeCompare(b.record.payload.customer)
            : sort === "nextDue"
              ? (a.nextDue || "9999").localeCompare(b.nextDue || "9999")
              : sort === "base"
                ? b.base - a.base
                : sort === "remaining"
                  ? b.remaining - a.remaining
                  : b.overdue - a.overdue;
        return reverse ? -n : n;
      }),
    [s, sort, reverse],
  );
  const active = rows.filter((c) => !c.excluded),
    all = active.length > 0 && active.every((c) => selected.includes(c.id));
  function head(name: string, label: string) {
    return (
      <button
        className="pay-text"
        onClick={() => {
          flip(sort === name ? !reverse : false);
          setSort(name);
        }}
      >
        {label}
        {sort === name ? (reverse ? " ↑" : " ↓") : ""}
      </button>
    );
  }
  return (
    <section className="pay-box">
      <div className="pay-heading">
        <h3>Договоры · {active.length}</h3>
        <span>
          В графике платежей · {active.reduce((a, c) => a + c.lines.length, 0)} · отмечено{" "}
          {active.filter((c) => selected.includes(c.id)).length}
        </span>
      </div>
      <div className="pay-scroll">
        <table className="pay-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Отметить все договоры выборки"
                  checked={all}
                  disabled={!active.length}
                  onChange={() => select(all ? [] : active.map((c) => c.id))}
                />
              </th>
              <th>{head("customer", "Договор и заказчик")}</th>
              <th className="num">{head("base", "Цена")}</th>
              <th>Вып. / принято / оплачено</th>
              <th className="num">{head("remaining", "Осталось")}</th>
              <th>{head("nextDue", "Открытый срок")}</th>
              <th className="num">{head("overdue", "Просрочено")}</th>
              <th>Действие</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((c) => {
              const p = c.record.payload,
                m = (n: number | null) => formatMoney(n, c.currency);
              return (
                <tr key={c.id}>
                  <td>
                    <input
                      aria-label={"Отметить " + title(c)}
                      type="checkbox"
                      disabled={c.excluded}
                      checked={!c.excluded && selected.includes(c.id)}
                      onChange={() =>
                        select(selected.includes(c.id) ? selected.filter((id) => id !== c.id) : [...selected, c.id])
                      }
                    />
                  </td>
                  <td>
                    <button className="pay-text" onClick={() => open(c.id)}>
                      {title(c)} · {p.customer}
                    </button>
                    <small>{p.responsible || "Без ответственного"}</small>
                    <details>
                      <summary>Этапы · {c.stages.length}</summary>
                      {c.stages.map((st) => (
                        <button key={st.id} className="pay-text" onClick={() => open(c.id, st.id)}>
                          {st.name} · {m(st.amount)}
                        </button>
                      ))}
                    </details>
                  </td>
                  <td className="num">
                    {m(c.base || null)}
                    {c.plan.limit != null && <small>Лимит {m(c.plan.limit)}</small>}
                    {c.groupTotal != null && <small>Заказы {m(c.groupTotal)}</small>}
                  </td>
                  <td>
                    {[c.progressPct, c.acceptedPct, c.paidPct].map((v) => (v == null ? "—" : percent(v))).join(" / ")}
                    <small>
                      {c.excluded ? "Вне итога" : c.needsReview ? "На сверку" : c.record.payload.actsStatus}
                    </small>
                  </td>
                  <td className="num">
                    {c.paidPct === null ? "Нет данных" : m(c.remaining)}
                    {c.excess > 0 && <small>Переплата {m(c.excess)}</small>}
                  </td>
                  <td>
                    {dateText(c.nextDue)}
                    <small>{c.lines.filter((l) => l.overdue > 0).length || "Нет"} просроч.</small>
                  </td>
                  <td className={"num " + (c.overdue ? "pay-late" : "")}>
                    {c.paidPct == null ? "На сверку" : m(c.overdue)}
                    {c.firstOverdue && <small>срок {dateText(c.firstOverdue)}</small>}
                  </td>
                  <td>
                    <button className="pay-text" onClick={() => open(c.id)}>
                      {c.action || "Открыть"}
                    </button>
                    {pay && !c.excluded && (
                      <button className="secondary" onClick={() => pay(c.id)}>
                        + Оплата
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!rows.length && <p>Нет договоров. Измените отбор или добавьте карточку в реестре опыта.</p>}
      {limit < rows.length && (
        <button className="secondary" onClick={() => more(limit + 100)}>
          Показать ещё · {rows.length - limit}
        </button>
      )}
    </section>
  );
}

export type PayInput = Pick<PaymentDialogProps, "mode" | "original" | "contractId" | "stageId" | "lineId">;
interface Props extends ViewActions {
  ledger: Ledger;
  edit?: (value: PayInput) => void;
  importFile: () => void;
  migration: () => void;
  all: boolean;
  currency: string;
}
export function Journal({ snapshot: s, ledger, open, edit, importFile, migration, all, currency }: Props) {
  const [limit, more] = useState(60);
  const [review, toggle] = useState(false);
  const [allTime, setTime] = useViewState("payment.allTime", false);
  const index = useMemo(() => new Map(s.contracts.filter((c) => !c.excluded).map((c) => [c.id, c])), [s]);
  const visible = useMemo(
    () =>
      s.operations
        .flatMap((op) => {
          if (currency !== op.currency || (!allTime && (op.date < s.from || op.date > s.to))) return [];
          const parts = op.allocations.filter((a) => index.has(a.contractId));
          const left = op.amount - op.allocations.reduce((v, p) => v + p.amount, 0);
          if ((!parts.length && !(all && left)) || (review && !left && !parts.some((a) => !a.lineId || !a.stageId)))
            return [];
          return [{ op, parts, left, partial: parts.length !== op.allocations.length || (!all && left > 0) }];
        })
        .sort((a, b) => b.op.date.localeCompare(a.op.date)),
    [s, all, allTime, review, index, currency],
  );
  const original = useMemo(() => new Map(ledger.operations.map((o) => [o.id, o])), [ledger]);
  function act(mode: PayInput["mode"], op: Operation) {
    edit?.({ mode, original: original.get(op.id) ?? op });
  }
  return (
    <section className="pay-box">
      <div className="pay-heading">
        <h3>Платежи · {visible.length}</h3>
        <div className="pay-options">
          {edit && (
            <button className="primary" onClick={() => edit({ mode: "new" })}>
              Внести оплату
            </button>
          )}
          <button className="secondary" onClick={importFile}>
            Импорт XLSX / CSV
          </button>
          <button className="secondary" onClick={migration}>
            Проверка переноса
          </button>
        </div>
      </div>
      <div className="pay-options">
        <label>
          <input type="checkbox" checked={allTime} onChange={() => setTime(!allTime)} /> С начала учёта по{" "}
          {dateText(s.date)}
        </label>
        <label>
          <input type="checkbox" checked={review} onChange={() => toggle(!review)} /> Требуют распределения
        </label>
      </div>
      <div className="pay-scroll">
        <table className="pay-table">
          <thead>
            <tr>
              <th>Дата, номер</th>
              <th>Плательщик и получатель</th>
              <th className="num">Поступило</th>
              <th>Зачтено по договорам</th>
              <th>Подтверждение</th>
              {edit && <th>Действие</th>}
            </tr>
          </thead>
          <tbody>
            {visible.slice(0, limit).map(({ op, parts, partial, left }) => {
              const fmt = (n: number) => formatMoney(n, op.currency);
              const p = index.get(parts[0]?.contractId)?.record.payload;
              return (
                <tr key={op.id}>
                  <td>
                    {dateText(op.date)}
                    <small>
                      {op.refundOf ? "Возврат" : "Платёж"} № {op.number || "б/н"}
                    </small>
                  </td>
                  <td>
                    {op.payer === p?.customerCompanyId ? p.customer : op.payer}
                    <small>
                      {op.recipient === p?.performingLegalEntityId ? p.performingLegalEntity : op.recipient}
                    </small>
                  </td>
                  <td className="num">
                    {fmt((op.refundOf ? -1 : 1) * (partial ? parts.reduce((v, a) => v + a.amount, 0) : op.amount))}
                    {partial ? (
                      <small>Доля выборки</small>
                    ) : (
                      left > 0 && <small className="pay-late">Распределить {fmt(left)}</small>
                    )}
                  </td>
                  <td>
                    {parts.map((a) => (
                      <button className="pay-text" key={a.id} onClick={() => open(a.contractId, a.stageId)}>
                        {title(index.get(a.contractId)!)} · {fmt(a.amount)}
                      </button>
                    ))}
                  </td>
                  <td>
                    {partial ? "Часть операции" : op.confirmation}
                    <small>{op.reason || op.source}</small>
                  </td>
                  {edit && (
                    <td>
                      {partial ? (
                        "Снимите отбор для правки"
                      ) : (
                        <div className="pay-options">
                          {!op.refundOf && (
                            <button className="pay-text" onClick={() => act(left ? "allocate" : "correct", op)}>
                              {left ? "Распределить" : "Корректировка"}
                            </button>
                          )}
                          {!op.refundOf && (
                            <button className="pay-text" onClick={() => act("refund", op)}>
                              Возврат
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!visible.length && <p>Нет поступлений в этом отборе. Проверьте период или загрузите выписку.</p>}
      {limit < visible.length && (
        <button className="secondary" onClick={() => more(limit + 100)}>
          Ещё операции · {visible.length - limit}
        </button>
      )}
      <details>
        <summary>История финансовых изменений · {ledger.audit.length}</summary>
        {ledger.audit
          .slice()
          .reverse()
          .map((entry, i) => (
            <p key={i}>
              {new Date(entry.at).toLocaleString("ru-RU")} · {entry.author} · {entry.action} · {entry.source}
            </p>
          ))}
      </details>
    </section>
  );
}
