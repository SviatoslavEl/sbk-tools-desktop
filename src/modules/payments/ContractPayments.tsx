import { selectableCell } from "../../components/selectableCell";
import { contractLabel } from "./contractLabel";
import { Fragment, useState } from "react";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { formatMoney } from "./money";
import { sum } from "./obligations";
import { originalLines } from "./engine";
import { openingDateFor } from "./terms";
import {
  DateChangeDialog, DocumentDialog, GroupDialog, OpeningDialog, ProgressDialog, ReconcileDialog,
} from "./formsEvents";
import { latestDraft, TermsDialog } from "./formsTerms";
import { AttachmentButton, dateText, pct } from "./formsShared";
import { PaymentDialog } from "./PaymentDialog";
import type { Basis, Commit, ContractResult, Ledger, LineResult, Operation, Snapshot, StageResult } from "./types";
import "./forms.css";

interface Props {
  result: ContractResult;
  snapshot: Snapshot;
  ledger: Ledger;
  editable: boolean;
  commit: Commit;
  onPay: (stageId?: string, lineId?: string) => void;
  onClose: () => void;
  onContract: () => void;
  hidden: boolean;
  stageId?: string;
  meeting?: boolean;
  refreshing?: boolean;
}
type DialogState =
  | { type: "stages" | "lines" | "group" | "reconcile" | "opening" }
  | { type: "doc"; stageId?: string; original?: Basis; correct?: boolean }
  | { type: "date"; line: LineResult }
  | { type: "progress"; stage: StageResult }
  | { type: "payment"; original: Operation; mode: "refund" | "correct" | "allocate" };
const sections = {
  stages: "Этапы",
  lines: "График",
  docs: "Документы",
  flows: "Поступления",
  history: "Условия и история",
  calculation: "Расчёт",
};
type Section = keyof typeof sections;
const percent = (amount: number, base: number) => (base > 0 ? (100 * amount) / base : null);

function Bar({
  label,
  value,
  fallback,
  info,
  onClick,
  tone,
}: {
  label: string;
  value: number | null;
  fallback?: string;
  info: string;
  onClick: () => void;
  tone: string;
}) {
  return (
    <button type="button" className={"pc-bar " + tone} onClick={onClick} title="Перейти к расчёту">
      <span>{label}</span>
      <b>{value === null && fallback ? fallback : pct(value)}</b>
      <span className="pc-track">
        <i style={{ width: Math.min(100, Math.max(0, value ?? 0)) + "%" }} />
      </span>
      <small>{info}</small>
    </button>
  );
}

export function runningSeries(c: ContractResult, date: string, current = false) {
  const values = new Map<string, { plan: number; fact: number }>();
  function add(date: string, key: "plan" | "fact", value: number) {
    const row = values.get(date) || { plan: 0, fact: 0 };
    row[key] += value;
    values.set(date, row);
  }
  const lines = current ? (c.terms.approved ? c.lines : []) : originalLines(c, date);
  for (const l of lines) if (l.due) add(l.due, "plan", l.amount);
  for (const f of c.flows) add(f.date, "fact", f.amount);
  // The undetailed remainder changes the cumulative balance, never the journal turnover.
  const asOf = c.plan.legacy?.asOf;
  if (asOf && asOf <= date && c.opening) add(asOf, "fact", 0);
  let plan = 0,
    fact = 0;
  return Array.from(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, row]) => ({
      date,
      plan: (plan += row.plan),
      fact: (fact += row.fact + (date === asOf ? c.opening : 0)),
      turnover: row.fact,
      due: row.plan,
    }));
}

function Calculation({
  c,
  go,
  selectStage,
  date,
  meeting,
}: {
  c: ContractResult;
  date: string;
  meeting: boolean;
  go: (tab: Section) => void;
  selectStage: (id: string) => void;
}) {
  const fmt = (n: number | null) => formatMoney(n, c.currency);
  const [current, showCurrent] = useState(false);
  const rows = runningSeries(c, date, current);
  const high = Math.max(1, ...rows.map((v) => Math.max(v.plan, v.fact)));
  const low = Math.min(0, ...rows.map((v) => v.fact));
  const x = (d: string) =>
    rows.length <= 1
      ? 600
      : 20 +
        (580 * (Date.parse(d) - Date.parse(rows[0].date))) /
          (Date.parse(rows[rows.length - 1].date) - Date.parse(rows[0].date));
  const path = (key: "plan" | "fact") =>
    "M 0 " +
    (150 * high) / (high - low) +
    " " +
    rows.map((r) => "H " + x(r.date) + " V " + (150 * (high - r[key])) / (high - low)).join(" ");
  const workload = c.stages.some((s) => s.weight != null);
  return (
    <div className="pc-calc">
      <section className="pc-stack">
        <h3>Как рассчитаны показатели</h3>
        <div>
          <b>Выполнено {pct(c.progressPct)}</b> ·{" "}
          {workload ? "вес этапов по трудоёмкости" : "вес каждого этапа по цене"}. Оценка выполненных работ{" "}
          {fmt(c.progressPct == null ? null : c.performed)} — сумма цен этапов с учётом их готовности.
        </div>
        <div>
          <b>Принято {pct(c.acceptedPct)}</b> · {fmt(c.acceptedPct == null ? null : c.accepted)} по подтверждённым
          документам от базы {fmt(c.base || null)}.
        </div>
        <div>
          <b>Оплачено с начала договора {fmt(c.paidKnown ? c.paid : null)}</b>
          {c.paidPct !== null && " · " + pct(c.paidPct)}. По журналу поступило{" "}
          {fmt(
            sum(
              c.flows.filter((f) => f.amount > 0),
              (f) => f.amount,
            ),
          )}{" "}
          минус возвраты{" "}
          {fmt(
            -sum(
              c.flows.filter((f) => f.amount < 0),
              (f) => f.amount,
            ),
          )}
          .{" "}
          {!!c.opening && "Плюс входящее сальдо без детализации " + fmt(c.opening) + "."}
        </div>
        {c.stages.map((s) => (
          <div key={s.id} className="pc-stack">
            <strong>
              {s.name} · вес {pct(s.weight ?? percent(s.amount, c.base))}
            </strong>
            <div className="pc-bars">
              <Bar
                label="Выполнено"
                value={s.percent}
                info={fmt(s.percent == null ? null : Math.round((s.amount * s.percent) / 100))}
                onClick={() => selectStage(s.id)}
                tone="work"
              />
              <Bar
                label="Принято"
                value={c.acceptedPct == null && !s.accepted ? null : percent(s.accepted, s.amount)}
                info={fmt(s.accepted)}
                onClick={() => selectStage(s.id)}
                tone="accept"
              />
              <Bar
                label="Оплачено"
                value={c.paidPct == null || c.openingUnallocated > 0 ? null : percent(s.paid, s.amount)}
                fallback={s.paid ? fmt(s.paid) : undefined}
                info={c.openingUnallocated > 0
                  ? "Сальдо распределено не полностью"
                  : c.paidPct == null ? "Расчёт после сверки и утверждения графика" : fmt(s.paid)}
                onClick={() => selectStage(s.id)}
                tone="paid"
              />
            </div>
          </div>
        ))}
      </section>
      <section className="pc-stack">
        <h3>Поступления нарастающим итогом</h3>
        <div className="pc-tabs">
          <button type="button" aria-pressed={!current} onClick={() => showCurrent(false)}>
            Исходный план
          </button>
          <button type="button" aria-pressed={current} onClick={() => showCurrent(true)}>
            Действующий план
          </button>
        </div>
        {rows.length ? (
          <>
            <div className="pc-row">
              <button type="button" className="link-button" onClick={() => go("lines")}>
                ┄ Договорный план
              </button>
              <button type="button" className="link-button pc-green" onClick={() => go(meeting ? "stages" : "flows")}>
                ━ Факт
              </button>
            </div>
            <div className="pc-sub" tabIndex={0} title={fmt(high)}>
              {high >= 100000000
                ? (high / 100000000).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) +
                  " млн " +
                  (c.currency === "RUB" ? "₽" : c.currency)
                : high >= 100000
                  ? (high / 100000).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) +
                    " тыс. " +
                    (c.currency === "RUB" ? "₽" : c.currency)
                  : fmt(high)}
            </div>
            <svg
              role="img"
              aria-label="Сравнение накопленных сумм по датам. Под графиком доступна таблица."
              viewBox="-4 -4 608 158"
              className="pc-plot"
            >
              {[0, 50, 100, 150].map((y) => (
                <path key={y} d={"M 0 " + y + " H 600"} stroke="var(--line)" />
              ))}
              <path d={path("plan")} stroke="var(--primary)" strokeWidth="3" strokeDasharray="8 5" fill="none" />
              <path d={path("fact")} stroke="var(--success)" strokeWidth="3" fill="none" />
            </svg>
            <div className="pc-row">
              <span>{dateText(rows[0].date)}</span>
              <span>{dateText(rows[rows.length - 1].date)}</span>
            </div>
            <div className="pc-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th className="pc-num">План</th>
                    <th className="pc-num">Факт</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((x) => (
                    <tr key={x.date}>
                      <td>{dateText(x.date)}</td>
                      <td className="pc-num">
                        <button type="button" className="link-button" onClick={() => go("lines")}>
                          {fmt(x.plan)}
                        </button>
                      </td>
                      <td className="pc-num">
                        <button type="button" className="link-button" onClick={() => go(meeting ? "stages" : "flows")}>
                          {fmt(x.fact)}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pc-sub">
              В плане только платежи с установленной датой. В факте — операции журнала
              {c.opening && c.plan.legacy?.asOf
                ? " и остаток входящего сальдо на " + dateText(c.plan.legacy.asOf) + " без повторного учёта операций."
                : "."}
            </div>
          </>
        ) : (
          <p>Для сравнения нужен график со сроками или поступление.</p>
        )}
      </section>
    </div>
  );
}

export function ContractPayments({
  result: c,
  snapshot,
  ledger,
  commit,
  editable,
  onPay,
  onClose,
  onContract,
  hidden,
  stageId,
  meeting = false,
  refreshing = false,
}: Props) {
  const { editor } = useWorkspaceAccess();
  const privateView = hidden || meeting;
  const write = editable && editor && !privateView;
  const keepToolbar = editor && !privateView && (write || refreshing);
  const [page, go] = useState<Section>("stages");
  const allowed = (key: Section) => !meeting || key === "stages" || key === "calculation" || key === "lines";
  const tab = allowed(page) ? page : "stages";
  const [expanded, expand] = useState(stageId || "");
  const [modal, show] = useState<DialogState>();
  const p = c.record.payload;
  const fmt = (n: number | null) => formatMoney(n, c.currency);
  const docFile = (id?: string) => p.documents?.find((d) => d.id === id);
  const selectStage = (id: string) => {
    expand(id);
    go("stages");
  };
  const overdue = c.lines.filter((l) => l.overdue > 0);
  const draft = latestDraft(c.plan);
  const openingDate = openingDateFor(c.plan);
  const openingKnown = !!openingDate && openingDate <= snapshot.date;
  const pendingOpening = c.openingUnallocated > 0;
  const hasSchedule = !!c.base && c.lines.length > 0;
  const datesMissing = c.lines.filter((l) => l.remaining && !l.due).length;
  const journalAllocation = c.flows.some((f) => !f.operation.refundOf);
  const issues = c.issues.filter((issue) => issue !== c.reconciliationStatus);
  const openingAction = () => show({ type: hasSchedule ? "opening" : "lines" });
  const editorProps = {
    result: c,
    snapshot,
    token: [ledger.revision, snapshot.date, c.record.updatedAt].join("/"),
    commit,
    onClose: () => show(undefined),
  };
  function document(b: Basis) {
    const partAmount = sum(b.parts, (x) => x.amount);
    const label = b.accepted
      ? (partAmount < b.amount ? "Частично принято" : "Принято") + " " + dateText(b.accepted)
      : b.signed
        ? "Подписано исполнителем"
        : b.sent
          ? "Направлено"
          : b.kind === "Счёт"
            ? "Выставлено"
            : "Добавлено";
    return (
      <details key={b.id} className="pc-detail">
        <summary>
          {b.kind} № {b.number} · {dateText(b.date)} · {fmt(b.amount)} · {label}
        </summary>
        <div className="pc-stack">
          <div className="pc-row">
            {b.sent && <span>Отправлен {dateText(b.sent)}</span>}
            {b.signed && <span>Подписан исполнителем {dateText(b.signed)}</span>}
            {b.accepted && <span>Принято заказчиком {fmt(partAmount)}</span>}
            {b.received && <span>Счёт получен {dateText(b.received)}</span>}
            {b.billed && <span>Выставлено к оплате</span>}
          </div>
          {b.corrects && (
            <div>Взамен документа № {c.plan.documents.find((d) => d.id === b.corrects)?.number || "—"}</div>
          )}
          {b.parts.map((part) => (
            <div key={part.stageId}>
              {c.stages.find((s) => s.id === part.stageId)?.name || "Ранее действовавший этап"} · {fmt(part.amount)}
            </div>
          ))}
          {b.lineIds?.map((id) => (
            <div key={id}>
              График · {c.lines.find((l) => l.id === id)?.kind} · {dateText(c.lines.find((l) => l.id === id)?.due)}
            </div>
          ))}
          {b.note && <div>{b.note}</div>}
          <div className="pc-row">
            {!hidden && <AttachmentButton file={docFile(b.attachmentId)} />}
            {write && c.documents.some((doc) => doc.id === b.id) && !b.accepted && (
              <button type="button" className="secondary small" onClick={() => show({ type: "doc", original: b })}>
                Подписи и статус
              </button>
            )}
            {write && c.documents.some((doc) => doc.id === b.id) && (b.accepted || b.kind === "Счёт") && (
              <button
                type="button"
                className="secondary small"
                onClick={() => show({ type: "doc", original: b, correct: true })}
              >
                Корректировка
              </button>
            )}
          </div>
        </div>
      </details>
    );
  }
  function line(l: LineResult) {
    return (
      <details key={l.id} className="pc-detail">
        <summary>
          {l.kind} ·{" "}
          {l.parts.length === 1 && (c.stages.find((s) => s.id === l.parts[0].stageId)?.name || "Уточнить этап") + " · "}
          {fmt(l.amount)} · срок {l.due ? dateText(l.due) : "не установлен"} ·{" "}
          {l.needsAllocation ? "остаток после распределения" : c.paidPct == null ? "остаток на сверке" : "осталось " + fmt(l.remaining)} ·{" "}
          <span className={l.overdue ? "danger" : ""}>
            {l.status}
            {l.overdue ? " " + l.daysLate + " дн." : ""}
          </span>
        </summary>
        <div className="pc-stack">
          <div className="pc-row">
            <span>Исходный план {dateText(l.original)}</span>
            <span>Текущий срок {dateText(l.due)}</span>
            <span>Прогноз {dateText(l.forecast)}</span>
          </div>
          {!privateView && (
            <div>
              {l.basis} {l.explanation}
            </div>
          )}
          <div className="pc-row">
            <span>{l.needsAllocation ? "Распределено " : "Оплачено "}{fmt(c.paidPct == null && !l.paid ? null : l.paid)}</span>
            <span>Выставлено {fmt(l.billed)}</span>
            {l.toBill > 0 && <span>К выставлению {fmt(l.toBill)}</span>}
          </div>
          <div className="pc-row">
            {l.parts.map((x) => (
              <button type="button" className="link-button" key={x.stageId} onClick={() => selectStage(x.stageId)}>
                {c.stages.find((s) => s.id === x.stageId)?.name} · {fmt(x.amount)}
              </button>
            ))}
          </div>
          {!privateView &&
            l.changes.map((ch) => (
              <div key={ch.id}>
                {dateText(ch.date)} · {ch.promise ? "Обещанная дата" : "Договорный срок"} {dateText(ch.due)} ·{" "}
                {ch.basis} {ch.manager} {ch.action}
              </div>
            ))}
          {!meeting && l.action && (
            <strong>
              {l.action}
              {!hidden && " · " + l.manager}
            </strong>
          )}
          {!meeting && c.documents.filter((d) => d.lineIds?.includes(l.id)).map(document)}
          {write && (
            <div className="pc-row">
              {!!l.remaining && !pendingOpening && (
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => onPay(l.parts.length === 1 ? l.parts[0].stageId : undefined, l.id)}
                >
                  Внести оплату
                </button>
              )}
              {!!l.remaining && (
                <button type="button" className="secondary small" onClick={() => show({ type: "date", line: l })}>
                  Перенести срок
                </button>
              )}
              {l.needsAllocation && (pendingOpening || journalAllocation) && (
                <button type="button" className="link-button" onClick={pendingOpening ? openingAction : () => go("flows")}>
                  {pendingOpening ? (hasSchedule ? "К распределению сальдо" : "К условиям") : "Распределить поступления"}
                </button>
              )}
            </div>
          )}
        </div>
      </details>
    );
  }
  function operation(o: Operation, scope?: string) {
    const shares = o.allocations.filter((a) => a.contractId === c.id && (!scope || a.stageId === scope));
    const file = docFile(o.attachmentId);
    return (
      <details key={o.id} className="pc-detail">
        <summary>
          {dateText(o.date)} · {o.refundOf ? "Возврат" : "Платёж"} {o.number && "№ " + o.number} ·{" "}
          {fmt((o.refundOf ? -1 : 1) * sum(shares, (a) => a.amount))}
        </summary>
        <div className="pc-stack">
          <strong>{o.confirmation}</strong>
          {!hidden && (
            <span>
              {o.source || "Вручную"} · сумма операции {fmt(o.amount)} {o.externalId && " · ID " + o.externalId}
            </span>
          )}
          {o.purpose && <span>{o.purpose}</span>}
          {o.reason && <span>{o.reason}</span>}
          {o.refundOf && !hidden && (
            <span>По платежу № {snapshot.operations.find((op) => op.id === o.refundOf)?.number || "б/н"}</span>
          )}
          {shares.map((a) => (
            <div key={a.id}>
              {c.stages.find((s) => s.id === a.stageId)?.name || "Без этапа"} ·{" "}
              {c.lines.find((l) => l.id === a.lineId)?.kind || "Без строки графика"} · {fmt(a.amount)}
            </div>
          ))}
          {o.history?.map((e, i) => (
            <div key={i}>
              {dateText(e.date)} · {e.reason} · было по договору{" "}
              {fmt(
                sum(
                  e.allocations.filter((a) => a.contractId === c.id),
                  (a) => a.amount,
                ),
              )}
            </div>
          ))}
          {!hidden && <AttachmentButton file={file} />}
          {write && !o.refundOf && (
            <div className="pc-row">
              <button
                type="button"
                className="secondary small"
                onClick={() => show({ type: "payment", mode: "allocate", original: o })}
              >
                Распределить
              </button>
              <button
                type="button"
                className="secondary small"
                onClick={() => show({ type: "payment", mode: "correct", original: o })}
              >
                Скорректировать
              </button>
              <button
                type="button"
                className="secondary small"
                onClick={() => show({ type: "payment", mode: "refund", original: o })}
              >
                Оформить возврат
              </button>
            </div>
          )}
        </div>
      </details>
    );
  }
  const operations = snapshot.operations
    .filter((o) => o.allocations.some((a) => a.contractId === c.id))
    .sort((a, b) => b.date.localeCompare(a.date));
  function stage(row: StageResult) {
    const details = expanded === row.id;
    const documents = c.documents.filter(
      (b) =>
        b.parts.some((x) => x.stageId === row.id) &&
        !b.lineIds?.some((id) => c.lines.some((l) => l.id === id && l.parts.some((x) => x.stageId === row.id))),
    );
    const related = c.lines.filter((l) => l.parts.some((x) => x.stageId === row.id));
    const pending = related.some((l) => l.needsAllocation);
    return (
      <Fragment key={row.id}>
        <tr className={details ? "pc-open" : ""}>
          <td className="pc-pin">
            <button
              type="button"
              className="link-button"
              aria-expanded={details}
              {...selectableCell(() => expand(details ? "" : row.id))}
            >
              {details ? "▾" : "▸"} {row.name}
            </button>
            {!meeting && row.assignment && <small>{row.assignment}</small>}
          </td>
          <td className="pc-num">{fmt(row.amount)}</td>
          <td className="pc-date">{dateText(row.end)}</td>
          <td className="pc-num">
            {write ? (
              <button
                type="button"
                className="link-button"
                aria-label={"Обновить выполнение · " + row.name + " · " + pct(row.percent)}
                onClick={() => show({ type: "progress", stage: row })}
              >
                {pct(row.percent)}
              </button>
            ) : (
              pct(row.percent)
            )}
          </td>
          <td className="pc-num">{fmt(c.acceptedPct === null && !row.accepted ? null : row.accepted)}</td>
          <td className="pc-num">{pending && !row.paid ? "Без привязки" : fmt(c.paidPct === null && !row.paid ? null : row.paid)}</td>
          <td className="pc-num">{pending ? "После распределения" : fmt(c.paidPct === null ? null : row.remaining)}</td>
          <td className="pc-date">{dateText(row.due)}</td>
          <td className={"pc-num " + (row.overdue ? "danger" : "")}>
            {row.overdue ? fmt(row.overdue) : !c.overdueKnown ? "Не рассчитана" : "—"}
            {row.overdue > 0 && <small>{Math.max(...related.map((l) => l.daysLate))} дн.</small>}
          </td>
          <td className="pc-end">
            {write ? (
              <button type="button" className="secondary small" onClick={pendingOpening ? openingAction : () => onPay(row.id)}>
                {pendingOpening ? (hasSchedule ? "К сальдо" : "К условиям") : "Внести оплату"}
              </button>
            ) : (
              <button type="button" className="link-button" onClick={() => expand(details ? "" : row.id)}>
                {details ? "Свернуть" : "Подробнее"}
              </button>
            )}
          </td>
        </tr>
        {details && (
          <tr>
            <td colSpan={10} className="pc-expanded">
              <div className="pc-stack">
                {!privateView && (
                  <div className="pc-row">
                    <strong>{row.action || "Текущих задач нет"}</strong>
                    {row.manager || p.responsible || "Ответственный не назначен"}
                  </div>
                )}
                <div className="pc-row">
                  {!meeting && <span>ТЗ {row.assignment || "—"}</span>}
                  <span>Вес {pct(row.weight ?? percent(row.amount, c.base))}</span>
                  <span>
                    План {dateText(row.start)} – {dateText(row.end)}
                  </span>
                  <span>
                    Факт {dateText(row.actualStart && row.actualStart <= snapshot.date ? row.actualStart : undefined)} –{" "}
                    {dateText(row.actualEnd && row.actualEnd <= snapshot.date ? row.actualEnd : undefined)}
                  </span>
                </div>
                {!meeting && row.scope && <div>{row.scope}</div>}
                {write && (
                  <div className="pc-row">
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => show({ type: "progress", stage: row })}
                    >
                      Обновить выполнение
                    </button>
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => show({ type: "doc", stageId: row.id })}
                    >
                      Добавить документ
                    </button>
                  </div>
                )}
                {!meeting && row.progress.length > 0 && (
                  <section>
                    <h4>История выполнения</h4>
                    {row.progress.map((v) => (
                      <div key={v.id}>
                        {dateText(v.date)} · {v.previous != null && pct(v.previous) + " → "}
                        <b>{pct(v.percent)}</b> · {v.tasks?.length ? "По весам задач" : "Оценка менеджера"} {v.reason}
                        {v.tasks?.map((t, i) => (
                          <div key={i}>
                            {t.done ? "✓ Готово" : "В работе"} · {t.name} · {pct(t.weight)}
                          </div>
                        ))}
                      </div>
                    ))}
                  </section>
                )}
                {!meeting && documents.map(document)}
                {related.map(line)}
                {!meeting &&
                  operations
                    .filter((o) => o.allocations.some((a) => a.stageId === row.id && a.contractId === c.id))
                    .map((o) => operation(o, row.id))}
              </div>
            </td>
          </tr>
        )}
      </Fragment>
    );
  }
  const label = hidden ? p.number : contractLabel(p.number);
  const paidKnown = c.paidKnown;
  return (
    <section className="pc-detail-view" aria-label="Этапы и оплаты" data-workspace-viewer-allowed>
      <div className="pc-row">
        <button type="button" className="secondary small" onClick={onClose}>
          ← К списку
        </button>
        <h2>
          {label} · {p.customer}
        </h2>
        {!privateView && (
          <button type="button" className="link-button" onClick={onContract}>
            Карточка договора
          </button>
        )}
        <span className="pc-sub">На {dateText(snapshot.date)}</span>
      </div>
      <div className="pc-overview">
        <div className="pc-row">
          {!c.currency && !privateView ? (
            <strong>По карточке {fmt(c.terms.amount || null)} · валюта не указана</strong>
          ) : !c.terms.approved && c.terms.amount > 0 ? (
            <strong>Цена в черновике {fmt(c.terms.amount)}</strong>
          ) : (
            <strong>База {fmt(c.base || null)}</strong>
          )}
          {p.performingLegalEntity && <span>{p.performingLegalEntity}</span>}
          {!privateView && p.responsible && <span>{p.responsible}</span>}
          {(c.base > 0 || c.billed > 0) && <span>Выставлено к оплате {fmt(c.billed)}</span>}
          <span>{c.paidPct === null ? "Остаток не подтверждён" : "Осталось по цене " + fmt(c.remaining)}</span>
          {!!c.excess && <strong className="pc-green">Переплата {fmt(c.excess)}</strong>}
        </div>
        <div className="pc-bars">
          <Bar
            label="Выполнено"
            value={c.progressPct}
            info={"По готовности этапов · " + fmt(c.progressPct === null ? null : c.performed)}
            onClick={() => go("calculation")}
            tone="work"
          />
          <Bar
            label="Принято"
            value={c.acceptedPct}
            info={"Подтверждено · " + fmt(c.acceptedPct === null && !c.accepted ? null : c.accepted)}
            onClick={() => go("calculation")}
            tone="accept"
          />
          <Bar
            label="Оплачено"
            value={c.paidPct}
            fallback={paidKnown ? fmt(c.paid) : undefined}
            info={
              !paidKnown && !privateView && c.plan.legacy?.paidAmount && !openingDate
                ? "По карточке " + fmt(c.plan.legacy.paidAmount) + " · не сверено"
                : "С начала договора с учётом возвратов" + (c.paidPct !== null ? " · " + fmt(c.paid) : "")
            }
            onClick={() => go("calculation")}
            tone="paid"
          />
        </div>
        <div className="pc-row">
          <button className={"pc-late " + (c.overdue ? "late" : "")} type="button" onClick={() => go("lines")}>
            {c.overdueKnown || c.overdue ? "Просрочено " + fmt(c.overdue) : "Просрочка не рассчитана"}
            {c.overdue ? " · " + overdue.length + " плат. с " + dateText(c.firstOverdue) : ""}
          </button>
          {!privateView && <strong>{c.reconciliationStatus}</strong>}
          <span>{!c.terms.approved ? "График в черновике" : "График утверждён"}</span>
          {hasSchedule && <span>{datesMissing ? "Без срока · " + datesMissing : "Все открытые сроки указаны"}</span>}
          {!meeting && !pendingOpening && c.action !== c.reconciliationStatus && <strong>{c.action}</strong>}
          {!privateView && !c.currency && !editor && <span>Валюту можно указать в режиме редактора.</span>}
          {c.nextDue && <span>Ближайший срок {dateText(c.nextDue)}</span>}
        </div>
        {c.calculationNote && <div className="pc-sub">{c.calculationNote}</div>}
      </div>
      {keepToolbar && (
        <fieldset className="pc-row pc-commands" disabled={!write} aria-label="Действия по договору">
          <button type="button" className="primary small" onClick={() => onPay()}>
            Внести оплату
          </button>
          <button type="button" className="secondary small" onClick={() => show({ type: "stages" })}>
            {!c.currency ? "Указать валюту" : draft ? "Продолжить черновик" : c.stages.length === 1 ? "Разбить на этапы" : "Изменить этапы и цену"}
          </button>
          <button type="button" className="secondary small" onClick={() => show({ type: "lines" })}>
            Настроить график
          </button>
          <button type="button" className="secondary small" onClick={() => show({ type: "doc" })}>
            Добавить документ
          </button>
          <button type="button" className="secondary small" onClick={() => show({ type: "reconcile" })}>
            Сверить поступления
          </button>
          <button type="button" className="secondary small" onClick={() => show({ type: "group" })}>
            Группа договоров
          </button>
        </fieldset>
      )}
      {!meeting && issues.length > 0 && (
        <details className="pc-inline">
          <summary>
            {issues.length} · {issues[0]}
          </summary>
          <ul>
            {issues.map((v, i) => (
              <li key={i}>{v}</li>
            ))}
          </ul>
        </details>
      )}
      {(c.groupTotal != null || !!c.plan.limit || c.plan.parentId) && (
        <div className="pc-sub">
          {c.plan.parentId
            ? "Рамочная группа · " + (c.excluded ? "включено в родительский договор" : "учёт по заказам")
            : "Рамочный лимит " +
              fmt(c.plan.limit || null) +
              " · заказы " +
              fmt(c.groupTotal ?? 0) +
              " · " +
              (c.plan.groupBy === "parent" ? "по рамочному договору" : "по заказам")}
        </div>
      )}
      {!privateView && (pendingOpening || !!c.unallocated) && (
        <div className="pc-note">
          Не распределено по этапам {fmt(c.unallocated)}.{" "}
          {pendingOpening && (
            <>
              Входящее сальдо {fmt(c.openingUnallocated)} уже учтено. Повторно вносить оплату не нужно.{" "}
              {!hasSchedule && "Сначала утвердите график. "}
              {write ? (
                <button type="button" className="link-button" onClick={openingAction}>
                  {hasSchedule ? "Распределить входящее сальдо" : "Открыть условия"}
                </button>
              ) : (
                <span>Изменения доступны редактору на сегодняшнюю дату.</span>
              )}
            </>
          )}
          {write && journalAllocation && c.unallocated > c.openingUnallocated && (
            <button type="button" className="link-button" onClick={() => go("flows")}>
              Распределить операции журнала
            </button>
          )}
        </div>
      )}
      <nav className="pc-tabs" aria-label="Детализация договора">
        {(Object.keys(sections) as Section[]).filter(allowed).map((key) => (
          <button type="button" key={key} aria-pressed={tab === key} onClick={() => go(key)}>
            {sections[key]}
          </button>
        ))}
      </nav>
      {tab === "stages" && (
        <div className="pc-scroll" tabIndex={0}>
          <table className="pc-stages">
            <thead>
              <tr>
                {[
                  "Этап",
                  "Цена",
                  "Срок работ",
                  "Выполнено",
                  "Принято",
                  "Оплачено",
                  "Осталось",
                  "Срок платежа",
                  "Просрочка",
                  "Действие",
                ].map((name, i) => (
                  <th
                    key={name}
                    className={i === 0 ? "pc-pin" : i === 9 ? "pc-end" : [2, 7].includes(i) ? "" : "pc-num"}
                  >
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>{c.stages.map(stage)}</tbody>
          </table>
          {!c.stages.length && <p>На эту дату нет этапов. Проверьте дату действия условий.</p>}
        </div>
      )}
      {tab === "lines" && (
        <>
          {c.paidPct == null || c.lines.some((l) => l.needsAllocation) ? (
            <p>Остаток по графику не подтверждён. {c.calculationNote}</p>
          ) : (
          <div className="pc-row">
            <strong>Открыто по графику {fmt(c.open)}</strong>
            <span>К выставлению {fmt(sum(c.lines, (l) => l.toBill))}</span>
            <span>
              Просроченные авансы{" "}
              {fmt(
                sum(
                  overdue.filter((l) => l.kind === "Аванс"),
                  (l) => l.overdue,
                ),
              )}
            </span>
          </div>
          )}
          {c.lines.map(line)}
          {!c.lines.length && <p>График ещё не задан.</p>}
        </>
      )}
      {tab === "docs" && (
        <>
          {c.documents.map(document)}
          {!c.documents.length && (
            <p>Оснований пока нет. Для приёмки нужен акт, УПД или другой подтверждающий документ.</p>
          )}
        </>
      )}
      {tab === "flows" && (
        <>
          <div className="pc-row">
            <strong>По журналу за период {fmt(c.turnover)}</strong>
            <span>С начала договора {fmt(paidKnown ? c.paid : null)}</span>
          </div>
          {!paidKnown && !privateView && !!c.plan.legacy?.paidAmount && !openingDate && (
            <p>В исходной карточке указано {fmt(c.plan.legacy.paidAmount)}. Уточните дату сальдо для учёта в общей сумме. В оборот сальдо не входит.</p>
          )}
          {!privateView && openingKnown && !!c.plan.legacy?.paidAmount && (
            <section className="pc-box pc-stack">
              <strong>Входящее сальдо на {dateText(c.plan.legacy.asOf)} · {fmt(c.plan.legacy.paidAmount)}</strong>
              <span>
                Без детализации {fmt(c.opening)}. В оборот периода входит только движение по журналу.
              </span>
              {c.openingAllocations.map((a, i) => (
                <span key={i}>
                  {c.stages.find((s) => s.id === a.stageId)?.name} · {c.lines.find((l) => l.id === a.lineId)?.kind} · {fmt(a.amount)}
                </span>
              ))}
              {write && hasSchedule && c.opening > 0 && !pendingOpening && (
                <button className="link-button" type="button" onClick={openingAction}>
                  Изменить распределение сальдо
                </button>
              )}
            </section>
          )}
          {operations.map((o) => operation(o))}
          {!operations.length && <p>На выбранную дату нет детализированных операций.</p>}
        </>
      )}
      {tab === "history" && (
        <>
          {c.plan.legacy && (
            <section className="pc-box pc-stack">
              <strong>Исходная карточка · {c.plan.legacy.source}</strong>
              <span>
                {c.plan.legacy.actsStatus} · {c.plan.legacy.paymentStatus} ·{" "}
                {fmt(!openingDate || openingKnown ? c.plan.legacy.paidAmount : null)}
              </span>
              <span>
                План {dateText(c.plan.legacy.paymentPlannedDate)} · факт{" "}
                {dateText(
                  c.plan.legacy.paymentActualDate <= snapshot.date ? c.plan.legacy.paymentActualDate : undefined,
                )}
              </span>
              {!!c.plan.legacy.paidAmount && (
                <span>
                  {c.plan.legacy.asOf
                    ? "Входящее сальдо на " + dateText(c.plan.legacy.asOf)
                    : "История не детализирована. Дата среза неизвестна."}
                </span>
              )}
            </section>
          )}
          {[...c.plan.versions]
            .filter((v) => v.date <= snapshot.date)
            .reverse()
            .map((v) => (
              <details key={v.id} className="pc-detail">
                <summary>
                  {dateText(v.date)} · {v.approved ? "Утверждено" : "Черновик"} · {v.basis} · {fmt(v.amount)} {v.vat}
                </summary>
                <div className="pc-stack">
                  {v.stages.map((s) => (
                    <div key={s.id}>
                      {s.name} · {s.assignment} · {fmt(s.amount)}
                    </div>
                  ))}
                  {v.lines.map((l) => (
                    <div key={l.id}>
                      {l.kind} · {fmt(l.amount)} · по плану {dateText(l.original || l.due)}
                    </div>
                  ))}
                </div>
              </details>
            ))}
          {!hidden &&
            c.plan.documents
              .filter((d) => !c.documents.some((x) => x.id === d.id) && d.date <= snapshot.date)
              .map((d) =>
                document({
                  ...d,
                  accepted: d.accepted && d.accepted <= snapshot.date ? d.accepted : undefined,
                  signed: d.signed && d.signed <= snapshot.date ? d.signed : undefined,
                  sent: d.sent && d.sent <= snapshot.date ? d.sent : undefined,
                  received: d.received && d.received <= snapshot.date ? d.received : undefined,
                }),
              )}
        </>
      )}
      {tab === "calculation" && (
        <Calculation c={c} date={snapshot.date} meeting={meeting} go={go} selectStage={selectStage} />
      )}
      {modal &&
        !privateView &&
        (modal.type === "stages" || modal.type === "lines" ? (
          <TermsDialog {...editorProps} ledger={ledger} tab={modal.type} />
        ) : modal.type === "progress" ? (
          <ProgressDialog {...editorProps} stage={modal.stage} />
        ) : modal.type === "date" ? (
          <DateChangeDialog {...editorProps} line={modal.line} />
        ) : modal.type === "doc" ? (
          <DocumentDialog {...editorProps} stageId={modal.stageId} original={modal.original} correct={modal.correct} />
        ) : modal.type === "payment" ? (
          <PaymentDialog
            {...editorProps}
            contractId={c.id}
            ledger={ledger}
            original={modal.original}
            mode={modal.mode}
          />
        ) : modal.type === "group" ? (
          <GroupDialog {...editorProps} />
        ) : modal.type === "opening" ? (
          <OpeningDialog {...editorProps} />
        ) : (
          <ReconcileDialog {...editorProps} />
        ))}
    </section>
  );
}
