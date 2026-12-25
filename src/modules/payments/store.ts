import { useEffect, useMemo, useRef, useState } from "react";
import { useUiListSnapshot } from "../../hooks/useRecords";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { savePaymentChanges, type ReceiptRequest } from "../../lib/storage";
import type { ContractData } from "../contracts/types";
import type { CompanyDirectoryData } from "../contracts/companies";
import { parseMoney } from "./money";
import { todayIso } from "./calendar";
import { calculatePayments, compatible, defaultPlan, validateOperations, validatePlan } from "./engine";
import type { Change, ContractRecord, Ledger, PaymentQuery, Commit } from "./types";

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
  for (const op of operations) {
    if (!op.id || seen.has(op.id)) throw Error("Операция повторяется в одном пакете.");
    seen.add(op.id);
    for (const a of [...(all.get(op.id)?.allocations ?? []), ...op.allocations]) affected.add(a.contractId);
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
    const plan = change.plans?.[record.id] ?? record.payload.payments ?? defaultPlan(record);
    if (change.plans?.[record.id] && change.source !== "migration") {
      const issues = validatePlan(plan);
      if (issues.length) throw Error(issues.join(" "));
    }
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
      const fields: Partial<ContractData> = {
        ...(result && change.source !== "migration" ? compatible(result) : {}),
        payments: payload.payments,
        ...(change.documents?.[id] ? { documents: payload.documents } : {}),
      };
      return { id, expectedUpdatedAt: updatedAt, fields };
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
