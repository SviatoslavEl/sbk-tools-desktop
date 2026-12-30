import { useEffect, useMemo, useRef, useState } from "react";
import { useUiListSnapshot } from "../../hooks/useRecords";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { savePaymentChanges, type ReceiptRequest } from "../../lib/storage";
import type { ContractData } from "../contracts/types";
import type { CompanyDirectoryData } from "../contracts/companies";
import { parseMoney } from "./money";
import { isDate, todayIso } from "./calendar";
import { calculatePayments, compatible, defaultPlan, validateOperations, validatePlan } from "./engine";
import { changedOpeningShares, checkOpeningAllocations, openingDateIssue } from "./invariants";
import { invalidateReceipts, reconcilePlan } from "./terms";
import type { Allocation, Change, ContractRecord, Ledger, Operation, PaymentPlan, PaymentQuery, Commit } from "./types";

export const EMPTY_LEDGER: Ledger = { operations: [], audit: [], revision: 0 };
const noRecords: ContractRecord[] = [];
export const atDay = (date: string): PaymentQuery => ({ date, from: date.slice(0, 8) + "01", to: date });

export function useToday(timeZone?: string) {
  const [day, setDay] = useState(() => todayIso(timeZone));
  useEffect(() => {
    const tick = () => setDay(todayIso(timeZone));
    tick();
    if (typeof window === "undefined" || !window.setInterval) return;
    const timer = window.setInterval(tick, 30000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [timeZone]);
  return day;
}

export function invalidOpening(record: ContractRecord) {
  const prior = record.payload.paidAmount;
  if (record.payload.payments || prior == null || !String(prior).trim()) return false;
  const amount = parseMoney(prior);
  return amount == null || amount < 0;
}

// Only the saved plan can attest to an earlier check. Older forms may send
// just the current date, so rebuild the list rather than dropping past checks.
function preserveReconciliations(previous: PaymentPlan, plan: PaymentPlan, today: string): PaymentPlan {
  const date = plan.reconciledAt;
  if ((date && date > today) || (plan.legacy?.asOf && plan.legacy.asOf > today))
    throw Error("Дата сверки и дата сальдо не могут быть позже сегодняшнего дня.");
  if (plan.reconciled && !date && previous.reconciledAt) throw Error("Укажите дату сверки поступлений.");
  const { priorReconciliations, pendingReconciliations } = reconcilePlan(
    previous, plan.legacy?.asOf ?? "", plan.reconciled, date ?? "",
  );
  // A deliberately rechecked historical date must not withdraw a later valid check.
  if (date && plan.reconciled && previous.reconciled && previous.reconciledAt && date < previous.reconciledAt &&
      previous.legacy?.asOf === plan.legacy?.asOf && previous.pendingReconciliations?.includes(date)) {
    return {
      ...plan,
      reconciledAt: previous.reconciledAt,
      priorReconciliations: [...(previous.priorReconciliations ?? []), date].sort(),
      pendingReconciliations,
    };
  }
  const approved = new Set(priorReconciliations);
  if (plan.priorReconciliations?.some((d) => !approved.has(d)))
    throw Error("Даты прежних сверок не совпадают с историей карточки.");
  return { ...plan, priorReconciliations, pendingReconciliations };
}

/** Never project the current report filter or a historic balance into the live contract. */
export function prepareChange(
  root: string,
  records: ContractRecord[],
  ledger: Ledger,
  change: Change,
  date: string,
): ReceiptRequest {
  const operations = change.operations ?? [],
    affected = new Set([...Object.keys(change.plans ?? {}), ...Object.keys(change.documents ?? {})]);
  const all = new Map(ledger.operations.map((o) => [o.id, o]));
  const seen = new Set<string>();
  const edits = new Map<string, [Operation | undefined, Operation][]>();
  const movedCutoffs = new Map<string, string | undefined>();
  const redistributed = new Set<string>();
  for (const op of operations) {
    if (!op.id || seen.has(op.id)) throw Error("Операция повторяется в одном пакете.");
    seen.add(op.id);
    const old = all.get(op.id);
    const linked = new Set([...(old?.allocations ?? []), ...op.allocations].map((a) => a.contractId));
    // Cancellation removes a receipt from every past report, including
    // contracts that no longer hold a share today.
    if (!!old?.cancelled !== !!op.cancelled) {
      for (const h of [...(old?.history ?? []), ...(op.history ?? [])]) {
        for (const a of h.allocations) linked.add(a.contractId);
      }
    }
    for (const id of linked) {
      affected.add(id);
      const rows = edits.get(id) ?? [];
      rows.push([old, op]);
      edits.set(id, rows);
    }
    all.set(op.id, op);
  }
  const next = records.map((record) => {
    if (!affected.has(record.id)) return record;
    if (invalidOpening(record))
      throw Error(
        "Проверьте исходную сумму «Оплачено» в договоре " +
          (record.payload.number || record.title) +
          ". Укажите неотрицательную сумму с точностью до копейки.",
      );
    if (change.source === "migration" && record.payload.payments)
      throw Error("Карточка уже перенесена. Обновите список.");
    let plan = change.plans?.[record.id] ?? record.payload.payments ?? defaultPlan(record);
    if (change.plans?.[record.id])
      plan = preserveReconciliations(record.payload.payments ?? defaultPlan(record), plan, date);
    if (change.plans?.[record.id] && change.source !== "migration") {
      const issues = validatePlan(plan);
      if (issues.length) throw Error(issues.join(" "));
      const old = record.payload.payments?.legacy;
      const opening = plan.legacy;
      if (
        old &&
        (
          [
            "paidAmount",
            "paymentActualDate",
            "paymentPlannedDate",
            "paymentStatus",
            "actsStatus",
            "source",
            "replaced",
          ] as const
        ).some((key) => old[key] !== opening?.[key])
      )
        throw Error("Исходные данные входящего сальдо изменены. Обновите карточку.");
      if (opening?.paidAmount && old?.asOf !== opening.asOf) movedCutoffs.set(record.id, old?.asOf);
      if (opening?.allocations?.length && JSON.stringify(opening.allocations) !== JSON.stringify(old?.allocations))
        redistributed.add(record.id);
    } else {
      const dateIssue = openingDateIssue(plan);
      if (dateIssue) throw Error(dateIssue);
    }
    const changes = edits.get(record.id);
    if (changes) plan = invalidateReceipts(plan, record.id, changes, date);
    const documents = change.documents?.[record.id] ?? record.payload.documents;
    return { ...record, payload: { ...record.payload, payments: plan, documents } };
  });
  const updated = next.filter((r) => affected.has(r.id) && !r.archived);
  if (updated.length !== affected.size) throw Error("Связанный договор недоступен. Проверьте архив и обновите список.");
  if (!updated.length && !operations.length) throw Error("Нет изменений для записи.");
  const byId = new Map(next.map((r) => [r.id, r]));
  for (const rec of updated) {
    const chain = new Set([rec.id]);
    let parent = rec.payload.payments?.parentId;
    while (parent) {
      const other = byId.get(parent);
      if (!other || chain.has(parent)) throw Error("Проверьте связь с рамочным договором.");
      if (other.payload.currency !== rec.payload.currency) throw Error("Для общей группы договоров нужна одна валюта.");
      chain.add(parent);
      parent = other.payload.payments?.parentId;
    }
  }
  // Archived peers retain their shares in the journal. They may not be reassigned from this view.
  const ops = [...all.values()];
  if (change.source !== "migration") {
    // The replacement flag belongs to the whole receipt, but each contract
    // has its own cutoff. Protect historical assignments and both versions
    // of a receipt edited in this transaction, without summing them twice.
    if (movedCutoffs.size) {
      for (const op of [...ledger.operations, ...operations]) {
        if (op.cancelled) continue;
        const crossed = ({ contractId }: Allocation) => {
          const previous = movedCutoffs.get(contractId);
          if (!isDate(previous)) return false;
          const cutoff = byId.get(contractId)?.payload.payments?.legacy?.asOf;
          const withinOpening = op.date <= previous;
          return !isDate(cutoff) || (withinOpening ? op.date > cutoff : op.date <= cutoff);
        };
        if (op.allocations.some(crossed) || op.history?.some((h) => h.allocations.some(crossed)))
          throw Error(
            "Нельзя перенести дату сальдо через дату операции. Для новой сверки измените только дату сверки.",
          );
      }
    }
    for (const prior of ledger.operations) {
      if (!seen.has(prior.id) || prior.cancelled || change.confirmedOpeningReallocation === prior.id) continue;
      if (changedOpeningShares(prior, all.get(prior.id)!, (id) => byId.get(id)?.payload.payments).length)
        throw Error("Подтвердите изменение долей входящего сальдо по договорам.");
    }
    for (const op of ops) {
      if (op.cancelled) continue;
      for (const { contractId } of op.allocations) {
        if (!seen.has(op.id) && !movedCutoffs.has(contractId)) continue;
        const opening = byId.get(contractId)?.payload.payments?.legacy;
        if (!opening?.paidAmount) continue;
        if (!isDate(opening.asOf) || opening.asOf > date)
          throw Error("Сначала укажите дату входящего сальдо и сверьте поступления.");
        if (op.date <= opening.asOf && !op.replacesOpening)
          throw Error("Подтвердите, что операция уже входила в сальдо, или проверьте дату сальдо.");
      }
    }
    const issues = validateOperations(ops, next);
    if (issues.length) throw Error(issues.slice(0, 5).join(" "));
  }
  const snapshot = calculatePayments(next, ops, atDay(date));
  const results = new Map(snapshot.contracts.map((c) => [c.id, c]));
  return {
    root,
    timeZone: ledger.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    firstTransfer: records.some((r) => affected.has(r.id) && !r.payload.payments),
    revision: ledger.revision,
    source: change.source || "manual",
    action: change.action,
    batchId: change.batchId,
    operations,
    records: updated.map(({ id, updatedAt, payload }) => {
      const result = results.get(id);
      if (result && redistributed.has(id)) checkOpeningAllocations(result);
      const fields: Partial<ContractData> = {
        ...(result && change.source !== "migration" ? compatible(result) : {}),
        payments: payload.payments,
        ...(change.documents?.[id] ? { documents: payload.documents } : {}),
      };
      const selected = change.plans?.[id]?.reconciledAt;
      const active = payload.payments?.reconciledAt;
      const recheckedAt = !operations.length && selected && active && selected < active ? selected : undefined;
      return { id, expectedUpdatedAt: updatedAt, fields, recheckedAt };
    }),
  };
}

export function usePaymentSource() {
  const store = useUiListSnapshot<ContractData, CompanyDirectoryData>("contract-experience");
  const records = store.data?.records ?? noRecords,
    ledger = store.data?.ledger ?? EMPTY_LEDGER;
  return { store, records, ledger };
}
export function usePaymentData(
  root: string,
  query: PaymentQuery,
  { store, records, ledger }: ReturnType<typeof usePaymentSource>,
) {
  const timeZone = ledger.timeZone;
  const snapshot = useMemo(() => calculatePayments(records, ledger.operations, query), [records, ledger, query]);
  const { editor } = useWorkspaceAccess();
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const editable =
    editor &&
    !busy &&
    !store.stale &&
    !store.loading &&
    !store.error &&
    !networkAccessIsPaused() &&
    query.date === todayIso(timeZone);
  const commit: Commit = async (change) => {
    if (!editable || active.current || query.date !== todayIso(timeZone))
      throw Error("Для записи откройте актуальные данные на сегодня в режиме редактора.");
    active.current = true;
    setBusy(true);
    try {
      const request = prepareChange(root, records, ledger, change, todayIso(timeZone));
      await savePaymentChanges(request);
      await store.reload();
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  return { store, snapshot, ledger, editable, commit, busy, records };
}
