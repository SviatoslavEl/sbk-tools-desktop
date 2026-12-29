import { useState } from "react";
import { invalidOpening } from "./store";
import { Dialog } from "../../components/Dialog";
import { isDate } from "./calendar";
import { openingDateFor } from "./terms";
import { formatMoney } from "./money";
import { dateText, title } from "./selection";
import type { Commit, Snapshot, PaymentPlan } from "./types";

export function transferSummary(s: Snapshot) {
  const rows = s.contracts.filter((c) => !c.record.archived && c.plan.legacy);
  const invalid = rows.filter((c) => invalidOpening(c.record));
  const pending = rows.filter((c) => !c.record.payload.payments && !invalidOpening(c.record));
  const groups = new Map<string, { before: number; confirmed: number; unknown: number; count: number }>();
  let missingCurrency = 0;
  for (const c of rows) {
    if (invalidOpening(c.record)) continue;
    if (!c.currency) {
      missingCurrency++;
      continue;
    }
    const item = groups.get(c.currency) ?? { before: 0, confirmed: 0, unknown: 0, count: 0 };
    const amount = c.plan.legacy!.paidAmount;
    item.count++;
    item.before += amount;
    const asOf = openingDateFor(c.plan);
    if (isDate(asOf) && asOf <= s.date) item.confirmed += amount;
    else item.unknown += amount;
    groups.set(c.currency, item);
  }
  return { rows, pending, groups, invalid, missingCurrency };
}
export function Migration({
  snapshot,
  commit,
  onClose,
  editable,
  open,
}: {
  snapshot: Snapshot;
  commit: Commit;
  onClose: () => void;
  editable: boolean;
  open: (id: string) => void;
}) {
  const { rows, pending, groups, invalid, missingCurrency } = transferSummary(snapshot);
  const [selected, select] = useState<string[]>([]);
  const [busy, setBusy] = useState(false),
    [result, setResult] = useState(""),
    [limit, more] = useState(60);
  const ids = new Set(selected);
  const chosen = pending.filter((c) => ids.has(c.id));
  async function save() {
    if (busy || !chosen.length || !editable) return;
    setBusy(true);
    try {
      const plans: Record<string, PaymentPlan> = Object.fromEntries(chosen.map((c) => [c.id, c.plan]));
      await commit({
        plans,
        action: "Перенос исходных статусов и остатков · " + chosen.length + " договоров",
        source: "migration",
      });
      select([]);
      setResult("Перенесено карточек — " + chosen.length + ". Откройте договор для сверки.");
    } catch (e) {
      setResult(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Проверка переноса" width="1040px" onClose={onClose} closeDisabled={busy}>
      <div className="dialog-body pay-area">
        <p>
          Вся база без архива · уже перенесено {rows.length - pending.length - invalid.length} из {rows.length}.
          Дата сальдо определяет, с какого дня учитывать исходную сумму. Сверка поступлений проверяется отдельно
          на {dateText(snapshot.date)}. Чтобы уточнить обе даты, откройте договор и нажмите «Сверить поступления».
        </p>
        {[...groups].map(([currency, g]) => (
          <div className="pay-box" key={currency}>
            <strong>
              {currency || "Валюта не указана"} · {g.count}
            </strong>{" "}
            · до переноса {formatMoney(g.before, currency)} · после переноса{" "}
            {formatMoney(g.confirmed + g.unknown, currency)}
            <small>
              С датой по {dateText(snapshot.date)} включительно {formatMoney(g.confirmed, currency)} ·
              без даты или позже среза {formatMoney(g.unknown, currency)}. Сальдо не входит в обороты.
            </small>
          </div>
        ))}
        {!!missingCurrency && <p>Без валюты · {missingCurrency}. Суммы показаны по отдельности и не включены в итоги.</p>}
        {!!invalid.length && (
          <p className="pay-late">
            Вне итогов · {invalid.length}. Исправьте суммы в исходных карточках перед переносом.
          </p>
        )}
        {!!pending.length && editable && (
          <label>
            <input
              type="checkbox"
              checked={chosen.length === pending.length}
              onChange={() => select(chosen.length === pending.length ? [] : pending.map((c) => c.id))}
            />{" "}
            Все неперенесённые · {pending.length}
          </label>
        )}
        <div className="pay-scroll">
          <table className="pay-table">
            <thead>
              <tr>
                <th>Карточка</th>
                <th>Источник и статус</th>
                <th className="num">Исходное сальдо</th>
                <th className="num">С начала договора</th>
                <th>План / Факт</th>
                <th>Противоречия и сверка</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((c) => {
                const old = c.plan.legacy!;
                return (
                  <tr key={c.id}>
                    <td>
                      {!c.record.payload.payments && !invalidOpening(c.record) && editable && (
                        <input
                          type="checkbox"
                          checked={ids.has(c.id)}
                          aria-label={"Перенести " + title(c)}
                          onChange={() =>
                            select(ids.has(c.id) ? selected.filter((id) => id !== c.id) : [...selected, c.id])
                          }
                        />
                      )}
                      <button className="pay-text" disabled={busy} onClick={() => open(c.id)}>
                        {title(c)} · {c.record.payload.customer}
                      </button>
                      <small>{c.record.payload.payments ? "Перенесено" : "Только просмотр"}</small>
                    </td>
                    <td>
                      {old.source} · {old.paymentStatus}
                      <small>{old.actsStatus}</small>
                    </td>
                    <td className="num">
                      {invalidOpening(c.record)
                        ? String(c.record.payload.paidAmount)
                        : formatMoney(old.paidAmount, c.currency)}
                      <small>{dateText(old.asOf)}</small>
                    </td>
                    <td className="num">{formatMoney(c.paidKnown ? c.paid : null, c.currency)}</td>
                    <td>
                      {dateText(old.paymentPlannedDate)} / {dateText(old.paymentActualDate)}
                    </td>
                    <td>
                      <strong>{c.reconciliationStatus}</strong>
                      <small>{c.terms.approved ? "График утверждён" : "График в черновике"}</small>
                      {[
                        invalidOpening(c.record) ? "Проверьте сумму с точностью до копейки" : "",
                        ...c.issues.filter((issue) => issue !== c.reconciliationStatus),
                        old.paidAmount > c.base && c.base ? "Оплачено сверх цены" : "",
                        old.paymentStatus === "Полностью оплачено" && c.base > 0 && old.paidAmount !== c.base
                          ? "Статус расходится с суммой"
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!rows.length && <p>Нет карточек с прежними финансовыми полями.</p>}
        {limit < rows.length && (
          <button className="secondary" onClick={() => more(limit + 100)}>
            Показать ещё
          </button>
        )}
        <p role="status">
          {result ||
            "До записи приложение создаст и проверит резервную копию. Даты и транши не добавляются автоматически."}
        </p>
      </div>
      <footer className="dialog-actions">
        <button className="secondary" disabled={busy} onClick={onClose}>
          Закрыть
        </button>
        {(editable || busy) && (
          <button className="primary" disabled={!chosen.length || busy} onClick={save}>
            {busy ? "Сохранение…" : "Перенести отмеченные · " + chosen.length}
          </button>
        )}
      </footer>
    </Dialog>
  );
}
