import { selectableCell } from "../../components/selectableCell";
import { useMemo, useState } from "react";
import { useViewState } from "../../hooks/useViewState";
import { dateText, title, percent } from "./selection";
import { coverageNote } from "./insights";
import { openingDateFor } from "./terms";
import { formatMoney } from "./money";
import type { ViewActions } from "./Overview";
import type { ContractResult, Ledger, Operation } from "./types";
import type { PaymentDialogProps } from "./PaymentDialog";

interface RowProps extends ViewActions {
  selected: string[];
  select: (ids: string[]) => void;
}
// A draft from the old contract card can have a real price even when its
// currency is missing. Sort by the displayed value without changing the ledger.
function registerPrice(c: ContractResult) {
  return c.base || (!c.excluded && c.plan.legacy ? c.terms.amount : 0);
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
                ? registerPrice(b) - registerPrice(a)
                : sort === "remaining"
                  ? b.remaining - a.remaining
                  : b.overdue - a.overdue;
        return reverse ? -n : n;
      }),
    [s, sort, reverse],
  );
  const active = rows.filter((c) => !c.excluded),
    all = active.length > 0 && active.every((c) => selected.includes(c.id));
  function head(name: string, label: string, className = "") {
    const ascending = (name === "customer" || name === "nextDue") !== reverse;
    return (
      <th
        scope="col"
        className={className}
        aria-sort={sort === name ? (ascending ? "ascending" : "descending") : undefined}
      >
        <button
          className="pay-text"
          onClick={() => {
            flip(sort === name ? !reverse : false);
            setSort(name);
          }}
        >
          {label}
          {sort === name && <span aria-hidden="true">{ascending ? " ↑" : " ↓"}</span>}
        </button>
      </th>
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
        <table className="pay-table pay-contract-register" aria-label="Договоры и этапы">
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
              {head("customer", "Договор и заказчик", "pay-register-contract")}
              {head("base", "Цена", "num")}
              <th scope="col">Исполнение</th>
              {head("remaining", "Осталось", "num")}
              {head("nextDue", "Ближайший срок", "pay-register-due")}
              {head("overdue", "Просрочено", "num")}
              <th scope="col" className="pay-register-action">
                Действие
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((c) => {
              const p = c.record.payload,
                m = (n: number | null) => formatMoney(n, c.currency);
              const price = registerPrice(c);
              const legacy = c.plan.legacy;
              const oldPaid =
                !c.excluded && c.paidPct === null && legacy && !openingDateFor(c.plan) && legacy.paidAmount > 0
                  ? legacy.paidAmount
                  : null;
              const late = c.lines.filter((l) => l.overdue > 0).length;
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
                  <td className="pay-register-contract">
                    <button className="pay-text pay-register-name" {...selectableCell(() => open(c.id))}>
                      <span>{title(c)}</span>
                      {p.customer && <span>{p.customer}</span>}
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
                  <td className="num pay-register-price" data-label="Цена">
                    {m(price || null)}
                    {!c.base && price > 0 && <small>{p.payments ? "По условиям" : "Из карточки"}</small>}
                    {c.plan.limit != null && <small>Лимит {m(c.plan.limit)}</small>}
                    {c.groupTotal != null && <small>Заказы {m(c.groupTotal)}</small>}
                    {!c.excluded && c.paidKnown && (
                      <div className="pay-register-source">
                        <small>Оплачено с начала договора</small>
                        <strong>{m(c.paid)}</strong>
                      </div>
                    )}
                  </td>
                  <td className="pay-register-progress">
                    {oldPaid !== null && (
                      <div className="pay-register-source">
                        <small>Оплачено по карточке</small>
                        <strong>{m(oldPaid)}</strong>
                      </div>
                    )}
                    {[c.progressPct, c.acceptedPct, c.paidPct].some((v) => v !== null) && (
                      <dl>
                        <dt>Выполнено</dt>
                        <dd>{c.progressPct === null ? "—" : percent(c.progressPct)}</dd>
                        <dt>Принято</dt>
                        <dd>{c.acceptedPct === null ? "—" : percent(c.acceptedPct)}</dd>
                        <dt>Оплачено</dt>
                        <dd>{c.paidPct === null ? "—" : percent(c.paidPct)}</dd>
                      </dl>
                    )}
                    <small>{c.excluded ? "Вне итога" : c.reconciliationStatus}</small>
                  </td>
                  <td className="num pay-register-remaining" data-label="Осталось">
                    {c.paidPct === null ? "Нет данных" : m(c.remaining)}
                    {c.paidPct !== null && c.excess > 0 && <small>Переплата {m(c.excess)}</small>}
                    {c.paidPct == null && !c.excluded && <small title={c.calculationNote}>{c.calculationHint}</small>}
                  </td>
                  <td className="pay-register-due" data-label="Ближайший срок">
                    {dateText(c.nextDue)}
                    {!c.excluded && !c.terms.approved && !c.currency && <small>График в черновике</small>}
                    {late > 0 ? (
                      <small>Просрочено · {late}</small>
                    ) : (
                      c.paidPct !== null && !c.needsReview && <small>Без просрочек</small>
                    )}
                  </td>
                  <td className={"num pay-register-overdue" + (c.overdue ? " pay-late" : "")} data-label="Просрочено">
                    {c.overdueKnown || c.overdue ? m(c.overdue) : c.receiptsChecked ? "Нет расчёта" : "На сверку"}
                    {!c.overdueKnown && c.paidPct !== null && <small title={c.calculationNote}>{c.calculationHint}</small>}
                    {c.firstOverdue && <small>срок {dateText(c.firstOverdue)}</small>}
                  </td>
                  <td className="pay-register-action">
                    <button className="pay-text" onClick={() => open(c.id)}>
                      {c.action && c.action !== c.reconciliationStatus ? c.action : "Открыть"}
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
  const withOpening = s.contracts.some((c) => !c.excluded && c.plan.legacy?.paidAmount);
  const total = s.totals[0];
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
      {withOpening && total?.currency && (
        <div className="pay-overline">
          {!!total.paidKnown && <strong>С начала договоров · {formatMoney(total.paid, total.currency)}</strong>}
          <small>{coverageNote(s)}</small>
        </div>
      )}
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
      {!visible.length && (
        <p>
          Нет операций в этом отборе.{" "}
          {withOpening
            ? "Входящее сальдо учитывается отдельно. Откройте «Проверку переноса», чтобы сверить его без нового платежа."
            : "Проверьте период или загрузите выписку."}
        </p>
      )}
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
