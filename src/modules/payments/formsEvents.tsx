import { contractLabel } from "./contractLabel";
import { useMemo, useState } from "react";
import { isDate } from "./calendar";
import { calculatePayments, validatePlan } from "./engine";
import { checkOpeningAllocations, openingBudget } from "./invariants";
import { formatMoney, weightedParts } from "./money";
import { isAcceptance } from "./obligations";
import { needsRecheck, reconcilePlan } from "./terms";
import {
  AttachmentField,
  EditorModal,
  MoneyField,
  Percentage,
  dateText,
  invariant,
  pct,
  planChange,
  saveWithAttachment,
  uid,
  type AttachmentChoice,
  type EditorProps,
} from "./formsShared";
import type { Basis, ContractResult, LineResult, OpeningAllocation, Progress, StageResult, Terms } from "./types";
import type { ContractDocument } from "../contracts/types";

function updateTerms(result: ContractResult, mutate: (version: Terms) => Terms) {
  const from = result.plan.versions.findIndex((v) => v.id === result.terms.id);
  return result.plan.versions.map((v, i) => (i === from || (i > from && v.date >= result.terms.date) ? mutate(v) : v));
}

export function ProgressDialog({
  token,
  result,
  stage,
  snapshot,
  onClose,
  commit,
}: EditorProps & { stage: StageResult }) {
  const last = stage.progress[stage.progress.length - 1];
  const [percent, setPercent] = useState(stage.percent ?? 0);
  const [date, setDate] = useState(snapshot.date);
  const [reason, setReason] = useState("");
  const [byTasks, setByTasks] = useState(!!last?.tasks?.length);
  const [tasks, setTasks] = useState(last?.tasks || [{ name: "", weight: 100, done: false }]);
  const total = tasks.reduce((s, t) => s + t.weight, 0);
  const progress = byTasks
    ? total
      ? (tasks.filter((t) => t.done).reduce((s, t) => s + t.weight, 0) * 100) / total
      : 0
    : percent;
  const correction = progress < (stage.percent ?? 0);
  function task(index: number, p: Partial<(typeof tasks)[number]>) {
    setTasks(tasks.map((t, i) => (i === index ? { ...t, ...p } : t)));
  }
  async function save() {
    invariant(Number.isFinite(progress) && progress >= 0 && progress <= 100, "Выполнение должно быть от 0 до 100%.");
    invariant(
      !byTasks || (tasks.length && Math.abs(total - 100) < 1e-8 && tasks.every((t) => t.name.trim() && t.weight > 0)),
      "Укажите названия и положительные веса задач с суммой 100%.",
    );
    invariant(!correction || reason.trim(), "Объясните снижение процента выполнения.");
    const entry: Progress = {
      id: uid(),
      date,
      percent: progress,
      previous: stage.percent ?? undefined,
      reason: reason.trim(),
      tasks: byTasks ? tasks : undefined,
    };
    const versions = updateTerms(result, (t) => ({
      ...t,
      stages: t.stages.map((s) => (s.id === stage.id ? { ...s, progress: [...s.progress, entry] } : s)),
    }));
    await commit(
      planChange(
        result,
        { versions },
        "Выполнение · " + stage.name + " · " + pct(stage.percent) + " → " + pct(progress),
      ),
    );
  }
  return (
    <EditorModal
      token={token}
      title="Обновить выполнение"
      description={stage.name + " · ранее " + pct(stage.percent)}
      onClose={onClose}
      onSave={save}
      summary={<strong>Готовность · {pct(progress)}</strong>}
    >
      <div className="pc-grid">
        <label>
          Дата оценки
          <input
            required
            type="date"
            min={last?.date || result.terms.date}
            max={snapshot.date}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label>
          Способ расчёта
          <select value={byTasks ? "tasks" : "manual"} onChange={(e) => setByTasks(e.target.value === "tasks")}>
            <option value="manual">Оценка менеджера</option>
            <option value="tasks">По весам задач</option>
          </select>
        </label>
        <Percentage label="Выполнено, %" disabled={byTasks} value={progress} onChange={setPercent} />
      </div>
      {byTasks && (
        <>
          {tasks.map((t, i) => (
            <div className="pc-task" key={i}>
              <label className="pc-check">
                <input type="checkbox" checked={t.done} onChange={(e) => task(i, { done: e.target.checked })} />
                Готово
              </label>
              <label>
                Задача {i + 1}
                <input required value={t.name} onChange={(e) => task(i, { name: e.target.value })} />
              </label>
              <Percentage label="Вес, %" value={t.weight} onChange={(weight) => task(i, { weight })} />
              <button
                className="icon-button danger"
                type="button"
                disabled={tasks.length === 1}
                aria-label={"Убрать задачу " + (i + 1)}
                onClick={() => setTasks(tasks.filter((_, k) => k !== i))}
              >
                ×
              </button>
            </div>
          ))}
          <div className="pc-row">
            <button
              className="secondary small"
              type="button"
              onClick={() => setTasks([...tasks, { name: "", weight: Math.max(0, 100 - total), done: false }])}
            >
              Добавить задачу
            </button>
            <span>Сумма весов {pct(total)} из 100%</span>
          </div>
        </>
      )}
      <label>
        {correction ? "Причина уменьшения прогресса" : "Комментарий"}
        <textarea required={correction} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
    </EditorModal>
  );
}

export function DateChangeDialog({
  token,
  line,
  result,
  snapshot,
  commit,
  onClose,
}: EditorProps & { line: LineResult }) {
  const [date, setDate] = useState(snapshot.date);
  const [due, setDue] = useState(line.forecast || "");
  const [promise, setPromise] = useState(true);
  const [basis, setBasis] = useState("");
  const [action, setAction] = useState("");
  const [manager, setManager] = useState(line.manager);
  async function save() {
    invariant(basis.trim(), "Укажите основание изменения.");
    const item = { id: uid(), date, due, basis, promise, manager, action };
    const versions = updateTerms(result, (t) => ({
      ...t,
      lines: t.lines.map((l) => (l.id === line.id ? { ...l, changes: [...l.changes, item] } : l)),
    }));
    await commit(
      planChange(
        result,
        { versions },
        (promise ? "Обещанная дата" : "Изменён договорный срок") + " · " + dateText(due) + " · " + basis,
      ),
    );
  }
  return (
    <EditorModal
      token={token}
      title="Перенести срок"
      description={
        line.kind + " · остаток " + formatMoney(line.remaining, result.currency) + " · срок " + dateText(line.due)
      }
      onSave={save}
      onClose={onClose}
    >
      <label>
        Вид изменения
        <select value={promise ? "promise" : "contract"} onChange={(e) => setPromise(e.target.value === "promise")}>
          <option value="promise">Обещание заказчика</option>
          <option value="contract">Новый срок по допсоглашению</option>
        </select>
      </label>
      <p className="pc-note">
        {promise
          ? "Обещание влияет только на прогноз. Просрочка по договору сохранится."
          : "Исходный план сохранится. Новый срок будет действовать с даты изменения."}
      </p>
      <div className="pc-grid">
        <label>
          Дата изменения
          <input
            type="date"
            required
            min={result.terms.date}
            max={snapshot.date}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label>
          {promise ? "Обещанная дата" : "Новый договорный срок"}
          <input
            type="date"
            required
            min={promise ? date : undefined}
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
        </label>
        <label>
          Ответственный
          <input required value={manager} onChange={(e) => setManager(e.target.value)} />
        </label>
        <label className="pc-wide">
          {promise ? "Основание прогноза" : "Номер и дата допсоглашения"}
          <input required value={basis} onChange={(e) => setBasis(e.target.value)} />
        </label>
        <label className="pc-wide">
          Следующий шаг
          <input
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder="Например, связаться с бухгалтерией заказчика"
          />
        </label>
      </div>
    </EditorModal>
  );
}

const kinds: Basis["kind"][] = ["Акт", "УПД", "Счёт", "Допсоглашение", "Платёж", "Иное"];
const totalParts = (doc: Basis) => doc.parts.reduce((n, p) => n + p.amount, 0);
const kindLabel = (kind: Basis["kind"]) => (kind === "Платёж" ? "Подтверждение платежа" : kind);
const attachmentType = (kind: Basis["kind"]): ContractDocument["type"] => (kind === "Счёт" ? "Иное" : kind);
type DocProps = EditorProps & { stageId?: string; original?: Basis; correct?: boolean };
export function DocumentDialog({ token, result, snapshot, commit, onClose, stageId, original, correct }: DocProps) {
  const p = result.record.payload;
  const [choice, choose] = useState<AttachmentChoice>({ id: correct ? undefined : original?.attachmentId });
  const fmt = (n: number) => formatMoney(n, result.currency);
  const [doc, update] = useState<Basis>(() => {
    if (original)
      return correct
        ? {
            ...original,
            id: uid(),
            number: "",
            date: snapshot.date,
            sent: undefined,
            signed: undefined,
            accepted: undefined,
            received: undefined,
            attachmentId: undefined,
            note: "",
            corrects: original.id,
            acceptanceId: original.acceptanceId || original.id,
          }
        : original;
    const stage =
      result.stages.find((s) => s.id === stageId) || (result.stages.length === 1 ? result.stages[0] : undefined);
    const amount = stage ? Math.max(0, stage.amount - stage.accepted) : 0;
    return {
      id: uid(),
      number: "",
      kind: "Акт",
      amount,
      date: snapshot.date,
      parts: stage ? [{ stageId: stage.id, amount }] : [],
      acceptanceId: uid(),
    };
  });
  const set = (patch: Partial<Basis>) => update({ ...doc, ...patch });
  const acceptance = isAcceptance(doc),
    invoice = doc.kind === "Счёт" || (doc.kind === "УПД" && doc.billed);
  const allocated = totalParts(doc);
  const needed = acceptance || invoice;
  const signed = !!doc.accepted;
  const single = doc.parts.length === 1;
  const linked = Array.from(
    new Map(
      result.documents.filter((x) => x.id !== doc.id && isAcceptance(x)).map((d) => [d.acceptanceId || d.id, d]),
    ).values(),
  );
  const anchor = linked.find((x) => (x.acceptanceId || x.id) === doc.acceptanceId);
  function distribute(amount: number) {
    const shares = weightedParts(
      amount,
      result.stages.map((s) => s.amount),
    );
    set({ amount, parts: result.stages.map((s, i) => ({ stageId: s.id, amount: shares[i] || 0 })) });
  }
  async function save() {
    invariant(doc.number.trim(), "Укажите номер документа или «б/н».");
    invariant(!needed || doc.amount > 0, "Нужна положительная сумма документа.");
    invariant(!needed || allocated <= doc.amount, "Распределено больше суммы документа.");
    invariant(!needed || allocated > 0, "Укажите сумму хотя бы для одного этапа.");
    invariant(doc.kind !== "Счёт" || allocated === doc.amount, "Распределите счёт в точности по сумме документа.");
    invariant(!correct || doc.note?.trim(), "Укажите причину корректировки.");
    invariant(!correct || !acceptance || signed, "Укажите дату приёмки исправленного объёма.");
    const parts = needed ? doc.parts.filter((v) => v.amount > 0) : [];
    invariant(
      !anchor ||
        correct ||
        !doc.accepted ||
        (totalParts(anchor) === allocated &&
          anchor.parts.every((x) => parts.some((y) => y.stageId === x.stageId && y.amount === x.amount))),
      "Для одного результата укажите одинаковые суммы по этапам или оформите корректировку.",
    );
    invariant(
      !doc.lineIds?.length ||
        doc.lineIds.every((id) =>
          result.lines.some((l) => l.id === id && l.parts.some((p) => parts.some((t) => t.stageId === p.stageId))),
        ),
      "Выберите строки графика тех этапов, которые указаны в документе.",
    );
    await saveWithAttachment(
      result,
      choice,
      attachmentType(doc.kind),
      kindLabel(doc.kind) + " № " + doc.number,
      doc.number,
      (attachmentId) => {
        const item: Basis = { ...doc, parts, attachmentId };
        const documents = [...result.plan.documents.filter((x) => x.id !== doc.id), item];
        const checks = validatePlan({ ...result.plan, documents });
        invariant(!checks.length, checks.join(" "));
        return planChange(
          result,
          { documents },
          (correct ? "Корректировка · " : "") + kindLabel(doc.kind) + " № " + doc.number + " · " + fmt(doc.amount),
        );
      },
      commit,
    );
  }
  const limit = snapshot.date;
  const onlyStatus = !!original && !correct;
  const lockedInvoice = onlyStatus && original?.kind === "Счёт";
  return (
    <EditorModal
      token={token}
      title={correct ? "Корректировка документа" : original ? "Подписи и статус документа" : "Добавить документ"}
      description={contractLabel(p.number) + " · " + p.customer}
      onSave={save}
      onClose={onClose}
      summary={
        needed ? (
          <div>
            Распределено {fmt(allocated)}
            <br />
            Осталось {fmt(doc.amount - allocated)}
          </div>
        ) : null
      }
    >
      {original && correct && (
        <div className="pc-note">
          Документ № {original.number} сохранится в истории. Укажите новую итоговую сумму принятого объёма.
        </div>
      )}
      <div className="pc-grid">
        <label>
          Вид документа
          <select
            disabled={!!original}
            value={doc.kind}
            onChange={(e) =>
              set({
                kind: e.target.value as Basis["kind"],
                billed: false,
                sent: undefined,
                signed: undefined,
                accepted: undefined,
                received: undefined,
                lineIds: [],
                acceptanceId: uid(),
              })
            }
          >
            {kinds.map((k) => (
              <option value={k} key={k}>
                {kindLabel(k)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Номер документа
          <input required disabled={onlyStatus} value={doc.number} onChange={(e) => set({ number: e.target.value })} />
        </label>
        <label>
          Дата документа
          <input
            type="date"
            required
            disabled={onlyStatus}
            min={correct ? original?.accepted || original?.date : undefined}
            max={limit}
            value={doc.date}
            onChange={(e) => set({ date: e.target.value })}
          />
        </label>
        <MoneyField
          label={"Сумма документа, " + result.currency}
          value={doc.amount}
          disabled={onlyStatus}
          optional={!needed}
          onChange={(amount) => set({ amount, parts: single ? [{ ...doc.parts[0], amount }] : doc.parts })}
        />
        {acceptance && (
          <>
            <label>
              Направлен заказчику
              <input
                type="date"
                value={doc.sent || ""}
                min={doc.date}
                max={limit}
                disabled={onlyStatus && !!original?.sent}
                onChange={(e) => set({ sent: e.target.value || undefined })}
              />
            </label>
            <label>
              Подписан исполнителем
              <input
                type="date"
                value={doc.signed || ""}
                min={doc.date}
                max={limit}
                disabled={onlyStatus && !!original?.signed}
                onChange={(e) => set({ signed: e.target.value || undefined })}
              />
            </label>
            <label>
              Принят заказчиком
              <input
                type="date"
                value={doc.accepted || ""}
                min={doc.date}
                max={limit}
                onChange={(e) => set({ accepted: e.target.value || undefined })}
              />
            </label>
            {doc.kind === "УПД" && (
              <label className="pc-check">
                <input
                  type="checkbox"
                  disabled={onlyStatus && !!original?.billed}
                  checked={!!doc.billed}
                  onChange={(e) => set({ billed: e.target.checked })}
                />
                Одновременно основание расчёта
              </label>
            )}
          </>
        )}
        {invoice && (
          <label>
            Счёт получен заказчиком
            <input
              type="date"
              value={doc.received || ""}
              min={doc.date}
              max={limit}
              disabled={onlyStatus && !!original?.received}
              onChange={(e) => set({ received: e.target.value || undefined })}
            />
          </label>
        )}
        {acceptance && linked.length > 0 && !original && (
          <label className="pc-wide">
            Какой результат подтверждается
            <select
              value={anchor?.id || ""}
              onChange={(e) => {
                const target = linked.find((d) => d.id === e.target.value);
                set(
                  target
                    ? {
                        acceptanceId: target.acceptanceId || target.id,
                        parts: target.parts,
                        amount: target.amount,
                        lineIds: target.lineIds,
                      }
                    : { acceptanceId: uid() },
                );
              }}
            >
              <option value="">Новая приёмка</option>
              {linked.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.kind} № {b.number} · {dateText(b.date)} · {fmt(totalParts(b))}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {doc.kind === "Платёж" && (
        <p className="pc-note">Документ не создаёт поступление. Свяжите его через «Внести оплату».</p>
      )}
      {needed && (
        <>
          <div className="pc-row">
            <strong>{acceptance ? "Объём по этапам" : "Распределение счёта"}</strong>
            {!lockedInvoice && result.stages.length > 1 && (
              <button type="button" className="secondary small" onClick={() => distribute(doc.amount)}>
                По стоимости этапов
              </button>
            )}
          </div>
          <div className="pc-grid">
            {result.stages.map((s) => (
              <MoneyField
                key={s.id}
                label={s.name}
                disabled={lockedInvoice}
                value={doc.parts.find((part) => part.stageId === s.id)?.amount || 0}
                optional
                onChange={(amount) =>
                  set({ parts: [...doc.parts.filter((part) => part.stageId !== s.id), { stageId: s.id, amount }] })
                }
              />
            ))}
          </div>
          {acceptance && (
            <div className="pc-note">
              {signed
                ? (allocated < doc.amount ? "Частичная приёмка · " : "Принято · ") + fmt(allocated)
                : "Заказчик ещё не подтвердил приёмку. Принятая сумма не увеличится."}
            </div>
          )}
          {result.lines.length > 0 && (
            <details className="pc-inline">
              <summary>Связать со строками графика · {doc.lineIds?.length || "по этапам"}</summary>
              <div className="pc-stack">
                {result.lines.map((l, i) => (
                  <label className="pc-check" key={l.id}>
                    <input
                      type="checkbox"
                      disabled={lockedInvoice}
                      checked={doc.lineIds?.includes(l.id) || false}
                      onChange={(e) =>
                        set({
                          lineIds: e.target.checked
                            ? [...(doc.lineIds || []), l.id]
                            : doc.lineIds?.filter((id) => id !== l.id),
                        })
                      }
                    />
                    {i + 1}. {l.kind} ·{" "}
                    {l.parts.length === 1 &&
                      (result.stages.find((s) => s.id === l.parts[0].stageId)?.name || "Уточнить этап") + " · "}
                    {fmt(l.amount)} · {dateText(l.due)}
                  </label>
                ))}
              </div>
            </details>
          )}
        </>
      )}
      <AttachmentField documents={p.documents || []} choice={choice} onChange={choose} />
      <label>
        {correct ? "Причина корректировки" : "Замечания и пояснения"}
        <textarea required={correct} value={doc.note || ""} onChange={(e) => set({ note: e.target.value })} />
      </label>
    </EditorModal>
  );
}

export function GroupDialog({ token, result, snapshot, onClose, commit }: EditorProps) {
  const [parent, setParent] = useState(result.plan.parentId || "");
  const [kind, setKind] = useState(result.plan.groupBy || "children");
  const [limit, setLimit] = useState(result.plan.limit);
  const [linked, setLinked] = useState(() =>
    snapshot.contracts.filter((c) => c.plan.parentId === result.id).map((c) => c.id),
  );
  const [query, search] = useState("");
  const related = snapshot.contracts.filter(
    (c) =>
      !c.record.archived &&
      c.id !== result.id &&
      c.currency === result.currency &&
      (!c.plan.parentId || c.plan.parentId === result.id) &&
      c.record.payload.customerCompanyId === result.record.payload.customerCompanyId &&
      c.record.payload.performingLegalEntityId === result.record.payload.performingLegalEntityId &&
      (c.record.payload.customerCompanyId || c.record.payload.customer === result.record.payload.customer) &&
      (c.record.payload.performingLegalEntityId ||
        c.record.payload.performingLegalEntity === result.record.payload.performingLegalEntity),
  );
  const parentIds = new Set(snapshot.contracts.map((c) => c.plan.parentId));
  const childPool = related.filter((c) => !parentIds.has(c.id));
  const selected = childPool.filter((c) => linked.includes(c.id));
  async function save() {
    invariant(!parent || !linked.length, "Нельзя одновременно быть рамочным и дочерним договором.");
    const plans: Record<string, ContractResult["plan"]> = {
      [result.id]: { ...result.plan, parentId: parent || undefined, groupBy: kind, limit },
    };
    for (const c of childPool) {
      if (linked.includes(c.id) !== (c.plan.parentId === result.id))
        plans[c.id] = { ...c.plan, parentId: linked.includes(c.id) ? result.id : undefined };
    }
    await commit({ plans, action: "Рамочная группа · договор № " + result.record.payload.number });
  }
  return (
    <EditorModal
      token={token}
      title="Группа договоров"
      description="Связи создаются только по вашему выбору. Учитываются карточки одних сторон в одной валюте."
      onSave={save}
      onClose={onClose}
    >
      <label>
        Рамочный договор
        <select value={parent} disabled={linked.length > 0} onChange={(e) => setParent(e.target.value)}>
          <option value="">Текущая карточка — самостоятельный или рамочный договор</option>
          {related
            .filter((c) => !c.plan.parentId)
            .map((c) => (
              <option key={c.id} value={c.id}>
                № {c.record.payload.number} · {c.record.payload.subject}
              </option>
            ))}
        </select>
      </label>
      {!parent && (
        <>
          <div className="pc-grid">
            <MoneyField label="Рамочный лимит" optional value={limit} onChange={setLimit} />
            <label>
              В портфель включить
              <select value={kind} onChange={(e) => setKind(e.target.value as "children" | "parent")}>
                <option value="children">Сумму заказов</option>
                <option value="parent">Цену рамочного договора</option>
              </select>
            </label>
            <div>
              Выбрано заказов · {selected.length}
              <br />
              <b>
                {formatMoney(
                  selected.reduce((n, c) => n + c.base, 0),
                  result.currency,
                )}
              </b>
            </div>
          </div>
          <label>
            Найти ТЗ или спецификацию
            <input value={query} onChange={(e) => search(e.target.value)} />
          </label>
          <div className="pc-choices">
            {childPool
              .filter((c) =>
                (c.record.payload.number + " " + c.record.payload.subject + " " + (c.record.payload.assignmentId || ""))
                  .toLowerCase()
                  .includes(query.trim().toLowerCase()),
              )
              .map((c) => (
                <label className="pc-check" key={c.id}>
                  <input
                    type="checkbox"
                    checked={linked.includes(c.id)}
                    onChange={(e) =>
                      setLinked(e.target.checked ? [...linked, c.id] : linked.filter((id) => id !== c.id))
                    }
                  />
                  № {c.record.payload.number} · {c.record.payload.subject} · {formatMoney(c.base, c.currency)}
                </label>
              ))}
            {!childPool.length && <p>Нет карточек с теми же сторонами и валютой.</p>}
          </div>
        </>
      )}
    </EditorModal>
  );
}

/** Only update the attribution of the balance. No bank operation, date or approval is implied. */
export function openingChange(result: ContractResult, parts: OpeningAllocation[]) {
  const legacy = result.plan.legacy;
  invariant(result.base && result.terms.approved && result.opening && legacy?.asOf, "Проверьте сальдо и утвердите график.");
  const allocations = parts.filter((a) => a.amount !== 0);
  const assigned = allocations.reduce((n, a) => n + a.amount, 0);
  const next = { ...result.plan, legacy: { ...legacy, allocations } };
  const issues = validatePlan(next);
  invariant(!issues.length, issues.join(" "));
  checkOpeningAllocations({ ...result, plan: next });
  invariant(assigned <= result.opening, "Распределено больше доступного сальдо.");
  invariant(assigned || legacy.allocations?.length, "Укажите сумму хотя бы для одного этапа.");
  return planChange(
    result,
    { legacy: next.legacy },
    "Распределение входящего сальдо на " + dateText(legacy.asOf) + " · " + formatMoney(assigned, result.currency),
  );
}

export function OpeningDialog({ result, token, commit, onClose }: EditorProps) {
  const { legacy } = result.plan;
  const fmt = (n: number) => formatMoney(n, result.currency);
  const budget = openingBudget(result);
  const [parts, setParts] = useState(() =>
    result.lines.flatMap((line) =>
      [...new Set(line.parts.map((p) => p.stageId))].map((stageId) => ({
        lineId: line.id,
        stageId,
        amount: legacy?.allocations?.find((a) => a.lineId === line.id && a.stageId === stageId)?.amount ?? 0,
      })),
    ),
  );
  const [replace, setReplace] = useState(false);
  const displaced = legacy?.allocations?.some((a) => !parts.some((p) => p.stageId === a.stageId && p.lineId === a.lineId));
  const remaining = result.opening - parts.reduce((s, part) => s + part.amount, 0);
  for (const part of parts) budget.reserve(part, part.amount);
  return (
    <EditorModal
      token={token}
      title="Распределить входящее сальдо"
      description={contractLabel(result.record.payload.number) + " · сальдо на " + dateText(legacy?.asOf)}
      onClose={onClose}
      onSave={async () => {
        invariant(!displaced || replace, "Подтвердите замену прежнего распределения.");
        await commit(openingChange(result, parts));
      }}
      saveText="Сохранить распределение"
      summary={<strong className={remaining < 0 ? "danger" : ""}>
        {remaining < 0 ? "Превышение" : "Осталось распределить"} · {fmt(Math.abs(remaining))}
      </strong>}
    >
      <p>
        Исходная сумма {fmt(legacy?.paidAmount ?? 0)}. Доступно без детализации {fmt(result.opening)}.
        Сумма с начала договора и оборот не изменятся. Новая операция не появится.
      </p>
      {result.opening < (legacy?.paidAmount ?? 0) && (
        <p className="pc-note">Часть сальдо уже заменена детальными операциями. Распределите только остаток.</p>
      )}
      {displaced && (
        <label className="pc-check pc-note">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          В действующем графике отсутствуют прежние привязки. Заменить распределение целиком.
        </label>
      )}
      {parts.map((part, i) => {
        const index = result.lines.findIndex((l) => l.id === part.lineId);
        const line = result.lines[index];
        const stage = result.stages.find((s) => s.id === part.stageId);
        // Other rows can share either a stage or a schedule line with this field.
        budget.reserve(part, -part.amount);
        const limit = Math.max(0, Math.min(remaining + part.amount, budget.available(part.lineId, part.stageId)));
        budget.reserve(part, part.amount);
        return (
          <div className="pc-row" key={i}>
            <MoneyField
              label={index + 1 + ". " + (line?.kind ?? "Прежняя строка") + " · " + (stage?.name ?? "Прежний этап")}
              value={part.amount}
              onChange={(amount) => setParts(parts.map((p, j) => i === j ? { ...p, amount } : p))}
            />
            <span className={part.amount > limit ? "danger" : "pc-sub"}>
              Срок {dateText(line?.due)} · доступно {fmt(limit)}
            </span>
          </div>
        );
      })}
      {remaining > 0 && <p className="pc-note">Нераспределённая часть останется в сумме по договору.</p>}
    </EditorModal>
  );
}

export function ReconcileDialog({ token, result, snapshot, commit, onClose }: EditorProps) {
  const old = result.plan.legacy;
  const repeat = needsRecheck(result.plan, snapshot.date, result.checkedThrough);
  const pending = result.plan.pendingReconciliations ?? [];
  const [confirmed, confirm] = useState(result.plan.reconciled && !repeat);
  const [asOf, setAsOf] = useState(old?.asOf || "");
  const [date, setDate] = useState(repeat ? snapshot.date : result.plan.reconciledAt || (old?.paidAmount ? "" : snapshot.date));
  const rechecking = repeat || pending.includes(date);
  const selected = useMemo(() => {
    if (!rechecking || !isDate(date) || date > snapshot.date || asOf !== (old?.asOf || "")) return;
    if (date === snapshot.date) return result;
    return calculatePayments([result.record], snapshot.operations, { date, from: date, to: date }).contracts[0];
  }, [rechecking, date, snapshot, result, asOf, old?.asOf]);

  function selectDate(day: string) {
    if (day !== date && (repeat || pending.includes(day))) confirm(false);
    setDate(day);
  }
  async function save() {
    invariant(!rechecking || confirmed, "Проверьте новую сумму и подтвердите сверку или закройте окно.");
    invariant(!confirmed || !old?.paidAmount || isDate(asOf), "Укажите дату входящего сальдо.");
    invariant(!confirmed || (isDate(date) && date <= snapshot.date), "Укажите дату сверки не позже даты отчёта.");
    invariant(!confirmed || !old?.paidAmount || date >= asOf, "Дата сверки не может быть раньше даты сальдо.");
    await commit(
      planChange(
        result,
        reconcilePlan(result.plan, asOf, confirmed, date),
        confirmed ? "Сверены поступления" : "Отправлено на сверку",
      ),
    );
  }
  return (
    <EditorModal
      token={token}
      title="Сверить поступления"
      description={contractLabel(result.record.payload.number) + " · " + result.record.payload.customer}
      onSave={save}
      onClose={onClose}
    >
      {pending.length > 0 && (
        <label>
          Ждут повторной сверки
          <select value={pending.includes(date) ? date : ""} onChange={(e) => selectDate(e.target.value)}>
            <option disabled value="">Выберите дату ({pending.length})</option>
            {pending.map((day) => <option key={day} value={day}>{dateText(day)}</option>)}
          </select>
        </label>
      )}
      {rechecking && (
        <div className="pc-note" role="status">
          Нужна повторная сверка. {selected?.paidKnown && (
            <>На {dateText(date)} оплачено {formatMoney(selected.paid, selected.currency)}.</>
          )}
        </div>
      )}
      {old && (
        <div className="pc-box pc-stack">
          <strong>
            {old.source} · {formatMoney(old.paidAmount, result.currency)}
          </strong>
          <span>
            {old.paymentStatus} · план {dateText(old.paymentPlannedDate)} · факт {dateText(old.paymentActualDate)} ·
            акты {old.actsStatus}
          </span>
          {!!old.paidAmount && (
            <>
              <div>
                Входящее сальдо учитывается с указанной даты и не входит в обороты периода. Если вы проверили новые
                поступления, измените только дату сверки. Дату исходного сальдо при этом оставьте прежней.
              </div>
              <label>
                Сумма оплачена на дату
                <input
                  type="date"
                  required={confirmed}
                  value={asOf}
                  onChange={(e) => setAsOf(e.target.value)}
                  max={confirmed && date ? date : snapshot.date}
                />
              </label>
            </>
          )}
        </div>
      )}
      <label>
        Дата сверки
        <input
          required={confirmed}
          type="date"
          value={date}
          onChange={(e) => selectDate(e.target.value)}
          min={confirmed && old?.paidAmount ? asOf || undefined : undefined}
          max={snapshot.date}
        />
      </label>
      {!!old?.paidAmount && !date && (
        <span className="pc-sub">Для подтверждения укажите, по какой день вы проверили все операции.</span>
      )}
      <label className="pc-check">
        <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
        Проверил все поступления и возвраты по договору
      </label>
      <div className="pc-note">
        Сверка подтверждает поступления и возвраты по выбранную дату включительно. Утверждение графика и распределение
        по этапам выполняются отдельно.
      </div>
    </EditorModal>
  );
}
