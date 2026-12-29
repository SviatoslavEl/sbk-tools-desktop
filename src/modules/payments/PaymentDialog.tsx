import { contractLabel } from "./contractLabel";
import { useMemo, useState } from "react";
import { calculatePayments, validateOperations } from "./engine";
import { changedOpeningShares, openingBudget } from "./invariants";
import { formatMoney } from "./money";
import {
  AttachmentField,
  EditorModal,
  MoneyField,
  dateText,
  invariant,
  saveWithAttachment,
  uid,
  type AttachmentChoice,
} from "./formsShared";
import type { Allocation, Commit, ContractResult, Ledger, Operation, Snapshot } from "./types";

export interface PaymentDialogProps {
  snapshot: Snapshot;
  ledger: Ledger;
  commit: Commit;
  onClose: () => void;
  contractId?: string;
  stageId?: string;
  lineId?: string;
  original?: Operation;
  mode: "new" | "refund" | "allocate" | "correct";
}

const headings = {
  new: "Внести оплату",
  refund: "Оформить возврат",
  allocate: "Распределить поступление",
  correct: "Скорректировать поступление",
};
const sum = (items: { amount: number }[]) => items.reduce((s, x) => s + x.amount, 0);

export function parties(c: ContractResult) {
  const p = c.record.payload;
  return {
    payer: p.customerCompanyId || p.customer,
    recipient: p.performingLegalEntityId || p.performingLegalEntity,
    currency: c.currency,
  };
}
function matchesParty(c: ContractResult, op: Operation) {
  const ids = parties(c),
    p = c.record.payload;
  return (
    op.currency === c.currency &&
    [ids.payer, p.customer].includes(op.payer) &&
    [ids.recipient, p.performingLegalEntity].includes(op.recipient)
  );
}
const contractOption = (c: ContractResult) =>
  contractLabel(c.record.payload.number) +
  " · " +
  c.record.payload.customer +
  " · " +
  c.record.payload.performingLegalEntity +
  " · " +
  c.currency;
function blankPart(c: ContractResult, amount: number, stageId?: string, lineId?: string): Allocation {
  return { id: uid(), contractId: c.id, amount, stageId, lineId };
}

/** Allocate only what is still open, even when a single advance covers several stages. */
export function suggestAllocations(c: ContractResult, stageId?: string, lineId?: string, limit?: number) {
  const selected = c.stages.find((s) => s.id === stageId);
  const amountDue = (lineId ? c.lines.find((l) => l.id === lineId)?.remaining : selected?.remaining) ?? c.remaining;
  // An unassigned opening amount is already included in the contract balance.
  // Never suggest collecting it again from a stage or from a schedule line.
  const undated = c.plan.legacy?.paidAmount && !c.plan.legacy.asOf;
  let balance = limit ?? (undated ? 0 : Math.min(amountDue, c.remaining));
  const budget = openingBudget(c);
  for (const a of c.openingAllocations) budget.reserve(a, a.amount);
  const rows: Allocation[] = [];
  const lines = c.lines
    .filter((l) => (!lineId || l.id === lineId) && l.remaining > 0)
    .sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999"));
  for (const line of lines) {
    let room = Math.min(balance, line.remaining);
    for (const stage of new Set(line.parts.map((p) => p.stageId))) {
      if (stageId && stageId !== stage) continue;
      const n = Math.min(room, budget.available(line.id, stage));
      if (n <= 0) continue;
      const part = blankPart(c, n, stage, line.id);
      rows.push(part);
      budget.reserve(part, n);
      room -= n;
      balance -= n;
    }
    if (room > 0 && !line.parts.length) {
      rows.push(blankPart(c, room, stageId, line.id));
      balance -= room;
    }
  }
  if (!rows.length || (balance > 0 && !lineId))
    rows.push(blankPart(c, balance, stageId || (c.stages.length === 1 ? c.stages[0].id : undefined), lineId));
  return rows;
}

function allocationKey(a: Allocation) {
  return JSON.stringify([a.contractId, a.lineId, a.stageId]);
}
export function refundable(original: Operation, operations: Operation[]) {
  const prior = operations.filter((x) => !x.cancelled && x.refundOf === original.id);
  const used = new Map<string, number>();
  for (const refund of prior)
    for (const a of refund.allocations) {
      const key = allocationKey(a);
      used.set(key, (used.get(key) || 0) + a.amount);
    }
  const allocations = original.allocations
    .map((a) => {
      const key = allocationKey(a);
      const returned = Math.min(a.amount, used.get(key) || 0);
      used.set(key, (used.get(key) || 0) - returned);
      return { ...a, id: uid(), amount: a.amount - returned, date: undefined };
    })
    .filter((a) => a.amount > 0);
  const amount = original.amount - sum(prior);
  return { amount, allocations, free: amount - sum(allocations) };
}

export function limitAllocations(rows: Allocation[], cents: number) {
  let remaining = cents;
  return rows
    .map((a) => {
      const amount = Math.max(0, Math.min(remaining, a.amount));
      remaining -= amount;
      return { ...a, amount };
    })
    .filter((a) => a.amount > 0);
}

export function arrangeChange(
  mode: PaymentDialogProps["mode"],
  input: Operation,
  original: Operation | undefined,
  date: string,
): Operation[] {
  const op = { ...input, date, allocations: input.allocations.map((a) => ({ ...a, date })) };
  if (!original || mode === "new") return [op];
  if (mode === "allocate") {
    return [
      {
        ...original,
        ...(op.replacesOpening && { replacesOpening: true }),
        allocations: op.allocations,
        history: [...(original.history || []), { date, reason: op.reason || "", allocations: original.allocations }],
      },
    ];
  }
  if (mode === "refund") return [{ ...op, refundOf: original.id }];
  // Preserve the past cut-off. The reversal and replacement commit in the same transaction.
  const reverse: Operation = {
    ...op,
    id: uid(),
    amount: original.amount,
    refundOf: original.id,
    allocations: original.allocations.map((a) => ({ ...a, id: uid(), date })),
    purpose: "Сторно ошибочной операции",
    attachmentId: undefined,
  };
  return [
    reverse,
    { ...op, purpose: [op.purpose, "Взамен платежа " + (original.number || original.id)].filter(Boolean).join(" · ") },
  ];
}

export function PaymentDialog(props: PaymentDialogProps) {
  const { snapshot, ledger, commit, contractId, stageId, lineId, original, mode, onClose } = props;
  const contracts = useMemo(() => snapshot.contracts.filter((c) => !c.record.archived), [snapshot]);
  const byId = useMemo(() => new Map(contracts.map((c) => [c.id, c])), [contracts]);
  const first = byId.get(contractId || original?.allocations[0]?.contractId || "");
  const allocating = mode === "allocate",
    isRefund = mode === "refund",
    editing = !!original && mode !== "new";
  const left = useMemo(
    () => (original ? refundable(original, ledger.operations) : null),
    [original, ledger.operations],
  );
  const [date, setDate] = useState(snapshot.date);
  const [sourceId, setSourceId] = useState(first?.id || "");
  const active = byId.get(sourceId);
  const [upload, setUpload] = useState<AttachmentChoice>({});
  const [auto, setAuto] = useState(!editing || isRefund);
  const [manualAmount, setManualAmount] = useState(false);
  const [op, setOp] = useState<Operation>(() => {
    const allocations = left
      ? isRefund
        ? left.allocations
        : original!.allocations.map((a) => ({ ...a, id: uid() }))
      : first
        ? suggestAllocations(first, stageId, lineId)
        : [];
    return {
      id: uid(),
      date,
      payer: original?.payer || "",
      recipient: original?.recipient || "",
      currency: original?.currency || "RUB",
      ...(first && !editing ? parties(first) : {}),
      amount: isRefund && left ? left.amount : (original?.amount ?? sum(allocations)),
      allocations,
      number: mode === "correct" ? original?.number : "",
      confirmation: "",
      source: "Вручную",
      purpose: mode === "correct" ? original?.purpose : "",
    };
  });
  const change = (patch: Partial<Operation>) => setOp((v) => ({
    ...v,
    ...patch,
    ...((patch.allocations || patch.amount !== undefined) && { replacesOpening: false }),
  }));
  const balances = op.allocations.filter((a) => a.amount > 0);
  const open = op.amount - sum(op.allocations);
  const candidates = contracts.filter((c) => matchesParty(c, op));
  const fmt = (n: number) => formatMoney(n, op.currency);
  const sequence = useMemo(
    () => arrangeChange(mode, { ...op, date, allocations: op.allocations.filter((a) => a.amount > 0) }, original, date),
    [mode, op, original, date],
  );
  const changedShares = allocating && original
    ? changedOpeningShares(original, sequence[0], (id) => byId.get(id)?.plan)
    : [];
  const restored = allocating ? changedShares.length > 0 : sequence.some((entry) => entry.allocations.some(({ contractId }) => {
    const legacy = byId.get(contractId)?.plan.legacy;
    return legacy?.asOf && entry.date <= legacy.asOf && legacy.paidAmount > 0;
  }));
  const preview = useMemo(() => {
    const ids = new Set(
      [...sequence.flatMap((x) => x.allocations), ...(original?.allocations || [])].map((a) => a.contractId),
    );
    const records = contracts.filter((x) => ids.has(x.id)).map((c) => c.record);
    const related = ledger.operations.filter(
      (x) => x.id !== sequence[0].id && x.allocations.some((a) => ids.has(a.contractId)),
    );
    try {
      return calculatePayments(records, [...related, ...sequence], snapshot).contracts;
    } catch {
      return [];
    }
  }, [sequence, original, contracts, ledger, snapshot]);
  function selectContract(id: string) {
    const next = byId.get(id);
    setSourceId(id);
    setUpload({});
    setAuto(true);
    if (!next) {
      change({ payer: "", recipient: "", allocations: [] });
      return;
    }
    const rows = suggestAllocations(next, undefined, undefined, manualAmount ? op.amount : undefined);
    change({
      ...parties(next),
      amount: manualAmount ? op.amount : sum(rows),
      allocations: rows,
      replacesOpening: false,
    });
  }
  function amountChange(amount: number) {
    setManualAmount(true);
    if (!auto) {
      change({
        amount,
        ...(mode === "correct" && op.allocations.length === 1 && sum(op.allocations) === op.amount
          ? { allocations: [{ ...op.allocations[0], amount }] }
          : {}),
      });
      return;
    }
    const rows =
      isRefund && left
        ? limitAllocations(left.allocations, amount)
        : active
          ? suggestAllocations(
              active,
              active.id === contractId ? stageId : undefined,
              active.id === contractId ? lineId : undefined,
              amount,
            )
          : [];
    change({ amount, allocations: rows });
  }
  function editPart(id: string, patch: Partial<Allocation>) {
    setAuto(false);
    change({ allocations: op.allocations.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  }
  async function save() {
    invariant(op.amount > 0 && Number.isSafeInteger(op.amount), "Введите сумму поступления с точностью до копейки.");
    invariant(open >= 0, "Распределено больше суммы операции.");
    invariant(!editing || (original && !original.cancelled && !original.refundOf), "Исходное поступление недоступно.");
    invariant(!editing || op.reason?.trim(), "Укажите причину изменения.");
    invariant(!editing || !original || date >= original.date, "Дата изменения раньше поступления.");
    invariant(
      !editing || !original?.history?.some((h) => date < h.date),
      "Дата изменения раньше последней корректировки.",
    );
    invariant(
      mode !== "correct" || left?.amount === original?.amount,
      "Уже был частичный возврат. Оформите возврат остатка и внесите новое поступление.",
    );
    invariant(
      !isRefund || (!!left && op.amount <= left.amount && open <= left.free),
      "Сумма превышает доступный остаток. Проверьте доли возврата.",
    );
    invariant(allocating || op.confirmation.trim(), "Укажите основание подтверждения.");
    invariant(op.payer.trim() && op.recipient.trim(), "Укажите плательщика и получателя.");
    invariant(!restored || op.replacesOpening, "Сверьте операцию со входящим сальдо.");
    invariant(!allocating || !!balances.length || !!original?.allocations.length, "Добавьте распределение на договор.");
    const others = ledger.operations.filter((o) => !sequence.some((x) => x.id === o.id));
    const issues = validateOperations(
      [...others, ...sequence],
      contracts.map((x) => x.record),
    );
    invariant(!issues.length, issues.join(" "));
    const saveOps = (id?: string) => ({
      confirmedOpeningReallocation: changedShares.length && op.replacesOpening ? original?.id : undefined,
      operations: sequence.map((x, i) => (i === sequence.length - 1 && !allocating ? { ...x, attachmentId: id } : x)),
      action: headings[mode] + " · " + fmt(op.amount) + (op.reason ? " · " + op.reason : ""),
    });
    if (active && !allocating)
      await saveWithAttachment(
        active,
        upload,
        "Платёж",
        (isRefund ? "Возврат " : "Платёж ") + (op.number || date),
        op.number || "",
        saveOps,
        commit,
      );
    else await commit(saveOps());
  }
  return (
    <EditorModal
      token={[ledger.revision, snapshot.date, first?.record.updatedAt].join("/")}
      title={headings[mode]}
      description={
        original
          ? "Платёж " + (original.number || "б/н") + " от " + dateText(original.date) + " · " + fmt(original.amount)
          : "Поступление от заказчика на счёт исполнителя"
      }
      onClose={onClose}
      onSave={save}
      saveText={
        mode === "allocate"
          ? "Сохранить распределение"
          : isRefund
            ? "Записать возврат"
            : mode === "correct"
              ? "Записать корректировку"
              : "Записать платёж"
      }
      summary={
        <strong className={open < 0 ? "danger" : ""}>
          {open < 0 ? "Превышение" : open ? "Без договора" : "Распределено"} · {fmt(open ? Math.abs(open) : op.amount)}
        </strong>
      }
    >
      {!editing && (
        <label>
          Договор
          <select value={sourceId} onChange={(e) => selectContract(e.target.value)}>
            <option value="">Не определён · на сверку</option>
            {contracts.map((c) => (
              <option key={c.id} value={c.id}>
                {contractOption(c)}
              </option>
            ))}
          </select>
        </label>
      )}
      {active ? (
        editing && (
          <div className="pc-sub">
            {active.record.payload.customer} → {active.record.payload.performingLegalEntity}
          </div>
        )
      ) : (
        <div className="pc-grid">
          <label>
            Плательщик
            <input
              list="pc-payers"
              required
              disabled={editing}
              value={op.payer}
              onChange={(e) => change({ payer: e.target.value })}
            />
          </label>
          <label>
            Получатель
            <input
              list="pc-recipients"
              required
              disabled={editing}
              value={op.recipient}
              onChange={(e) => change({ recipient: e.target.value })}
            />
          </label>
          <datalist id="pc-payers">
            {Array.from(new Set(contracts.map((c) => c.record.payload.customer).filter(Boolean))).map((s) => (
              <option value={s} key={s} />
            ))}
          </datalist>
          <datalist id="pc-recipients">
            {Array.from(new Set(contracts.map((c) => c.record.payload.performingLegalEntity).filter(Boolean))).map(
              (s) => (
                <option value={s} key={s} />
              ),
            )}
          </datalist>
          <label>
            Валюта
            <input
              required
              disabled={editing}
              pattern="[A-Z]{3}"
              maxLength={3}
              value={op.currency}
              onChange={(e) => change({ currency: e.target.value.toUpperCase() })}
            />
          </label>
        </div>
      )}
      {active && (!op.payer || !op.recipient || !op.currency) && (
        <p className="pc-error">Заполните стороны и валюту в карточке договора.</p>
      )}
      {!editing && active && !!active.plan.legacy?.paidAmount && (
        <p className="pc-note">
          {active.plan.legacy.asOf
            ? "Входящее сальдо на " + dateText(active.plan.legacy.asOf) + " · " + fmt(active.plan.legacy.paidAmount) +
              ". Укажите только отдельное поступление. Повторно вводить сальдо не нужно."
            : "В исходной карточке уже есть сумма " + fmt(active.plan.legacy.paidAmount) +
              ". Сначала уточните дату сальдо в форме «Сверить поступления»."}
        </p>
      )}
      {allocating && !candidates.length && (
        <p className="pc-note">
          Договор с этими сторонами и валютой не найден. Проверьте карточку договора и реквизиты платежа.
        </p>
      )}
      {mode === "correct" && (
        <p className="pc-note">
          На дату корректировки появятся сторно исходной суммы и новое поступление. Прежние отчёты сохранятся.
        </p>
      )}
      <div className="pc-grid">
        <label>
          {editing ? "Дата изменения" : "Дата поступления"}
          <input
            type="date"
            required
            min={original?.date}
            max={snapshot.date}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              change({ replacesOpening: false });
            }}
          />
        </label>
        <MoneyField
          label={"Сумма, " + op.currency}
          value={op.amount}
          onChange={amountChange}
          disabled={allocating}
          allowZero={false}
        />
        {!allocating && (
          <label>
            Номер документа
            <input value={op.number || ""} onChange={(e) => change({ number: e.target.value })} />
          </label>
        )}
        {!allocating && (
          <>
            <label className="pc-wide">
              Основание подтверждения
              <input
                required
                placeholder="Например, выписка банка № 32 от 10.12.2026"
                value={op.confirmation}
                onChange={(e) => change({ confirmation: e.target.value })}
              />
            </label>
          </>
        )}
        {editing && (
          <label className="pc-wide">
            Причина изменения
            <input value={op.reason || ""} required onChange={(e) => change({ reason: e.target.value })} />
          </label>
        )}
      </div>
      {!allocating && (
        <details className="pc-inline">
          <summary>
            Назначение платежа{active && " и вложение"}
            {upload.id || upload.path ? " · файл выбран" : ""}
          </summary>
          <div className="pc-stack">
            <label>
              Назначение платежа
              <input value={op.purpose || ""} onChange={(e) => change({ purpose: e.target.value })} />
            </label>
            {active && (
              <AttachmentField documents={active.record.payload.documents || []} choice={upload} onChange={setUpload} />
            )}
          </div>
        </details>
      )}
      {restored && (
        <label className="pc-check pc-note">
          <input
            type="checkbox"
            checked={!!op.replacesOpening}
            onChange={(e) => change({ replacesOpening: e.target.checked })}
          />
          {allocating ? <span>
            {changedShares.map(({ id, from, to }) => <span key={id}>
              {contractLabel(byId.get(id)?.record.payload.number || "")} · в составе сальдо {fmt(from)} → {fmt(to)}.{" "}
            </span>)}
            Подтверждаю изменение долей входящего сальдо. Итог по договорам может измениться.
          </span> : isRefund
            ? "Возврат уже учтён во входящем сальдо. Подтверждаю детализацию без повторного вычета."
            : "Платёж уже входил в начальное сальдо. Заменить соответствующую часть подтверждённой операцией."}
        </label>
      )}
      <div className="pc-row">
        <h3>Распределение</h3>
        <span>Назначено {fmt(sum(op.allocations))}</span>
        {isRefund && left && <span>Доступно к возврату {fmt(left.amount)}</span>}
      </div>
      {op.allocations.map((a, i) => {
        const c = byId.get(a.contractId);
        const line = c?.lines.find((l) => l.id === a.lineId);
        const stages = c?.stages.filter((s) => !line?.parts.length || line.parts.some((p) => s.id === p.stageId));
        return (
          <div key={a.id} className="pc-part">
            <label>
              Договор
              <select
                disabled={isRefund}
                value={a.contractId}
                onChange={(e) => editPart(a.id, { contractId: e.target.value, lineId: undefined, stageId: undefined })}
              >
                {!c && <option value={a.contractId}>Вне выборки</option>}
                {candidates.map((x) => (
                  <option value={x.id} key={x.id}>
                    {contractOption(x)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Строка графика
              <select
                disabled={isRefund}
                value={a.lineId || ""}
                onChange={(e) => {
                  const row = c?.lines.find((l) => l.id === e.target.value);
                  editPart(a.id, {
                    lineId: row?.id,
                    stageId: row?.parts.length === 1 ? row.parts[0].stageId : undefined,
                  });
                }}
              >
                <option value="">Без графика</option>
                {c?.lines.map((l, n) => (
                  <option value={l.id} key={l.id}>
                    {n + 1}. {l.kind} · {dateText(l.due)} · {fmt(l.remaining)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Этап
              <select
                disabled={isRefund}
                value={a.stageId || ""}
                onChange={(e) => editPart(a.id, { stageId: e.target.value || undefined })}
              >
                <option value="">В целом по договору</option>
                {stages?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <MoneyField label="Сумма части" value={a.amount} onChange={(amount) => editPart(a.id, { amount })} />
            <button
              type="button"
              className="icon-button danger"
              aria-label={"Убрать часть " + (i + 1)}
              onClick={() => {
                setAuto(false);
                change({ allocations: op.allocations.filter((x) => x.id !== a.id) });
              }}
            >
              ×
            </button>
          </div>
        );
      })}
      <div className="pc-row">
        {!isRefund && candidates.length > 0 && (
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              setAuto(false);
              change({ allocations: [...op.allocations, blankPart(active || candidates[0], Math.max(open, 0))] });
            }}
          >
            Добавить распределение
          </button>
        )}
        {(isRefund || (active && !editing)) && (
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              setAuto(true);
              change({
                allocations:
                  isRefund && left
                    ? limitAllocations(left.allocations, op.amount)
                    : active
                      ? suggestAllocations(
                          active,
                          active.id === contractId ? stageId : undefined,
                          active.id === contractId ? lineId : undefined,
                          op.amount,
                        )
                      : [],
              });
            }}
          >
            Заполнить по остаткам
          </button>
        )}
      </div>
      {open > 0 && <p className="pc-note">{fmt(open)} без договора. Эта часть останется в очереди «На сверку».</p>}
      {preview.length > 0 && (
        <section className="pc-preview">
          <h3>Что изменится на {dateText(snapshot.date)}</h3>
          {preview.map((c) => {
            const before = byId.get(c.id)!;
            return (
              <div key={c.id}>
                {preview.length > 1 && <strong>{contractLabel(c.record.payload.number)}</strong>}
                <div className="pc-row">
                  <span>
                    С начала договора {before.paidKnown ? fmt(before.paid) : "—"} → {c.paidKnown ? fmt(c.paid) : "—"}
                  </span>
                  <span>
                    Осталось {before.paidPct === null ? "—" : fmt(before.remaining)} → {c.paidPct === null ? "—" : fmt(c.remaining)}
                  </span>
                  <span>
                    Просрочено {before.overdueKnown ? fmt(before.overdue) : "—"} → {c.overdueKnown ? fmt(c.overdue) : "—"}
                  </span>
                  {c.calculationNote && <span>{c.calculationNote}</span>}
                  {c.excess > 0 && <span>Переплата {fmt(c.excess)}</span>}
                  {c.unallocated > 0 && <span>Без этапа {fmt(c.unallocated)}</span>}
                </div>
              </div>
            );
          })}
        </section>
      )}
    </EditorModal>
  );
}
