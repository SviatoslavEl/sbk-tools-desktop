import { emptyContract, type ContractData } from "./types";
import type { ContractRecord, Ledger } from "../payments/types";

const projected = [
  "payments",
  "paidAmount",
  "paymentStatus",
  "paymentPlannedDate",
  "paymentActualDate",
  "actsStatus",
] as const;
const terms = [
  "date",
  "currency",
  "amount",
  "ourShareAmount",
  "adjustedAmount",
  "taxBase",
  "customerCompanyId",
  "performingLegalEntityId",
  "customer",
  "performingLegalEntity",
] as const;

/** A generic card edit/import must not substitute a different party, currency
 * or price underneath historical allocations. Missing legacy data can be filled. */
export function paymentFieldLocked(previous: ContractData | undefined, field: string): boolean {
  if (!previous?.payments) return false;
  if (projected.some((k) => k === field)) return true;
  const key = terms.find((k) => k === field);
  if (!key) return false;
  const value = previous[key];
  return typeof value === "number" ? value > 0 : !!value?.trim();
}

export function preservePaymentFields(previous: ContractData | undefined, next: ContractData): ContractData {
  if (!previous?.payments) return next;
  const result = { ...next };
  for (const key of [...terms, ...projected]) {
    if (paymentFieldLocked(previous, key)) Object.assign(result, { [key]: previous[key] });
  }
  return result;
}

export function linkedDocuments(record?: ContractRecord, ledger?: Ledger) {
  const ids = new Set<string>();
  if (!record?.payload.payments) return ids;
  for (const d of record.payload.documents || []) if (d.type === "Платёж") ids.add(d.id);
  for (const d of record.payload.payments.documents) if (d.attachmentId) ids.add(d.attachmentId);
  for (const op of ledger?.operations ?? []) if (op.attachmentId) ids.add(op.attachmentId);
  return ids;
}

/** New records must not inherit another contract's reconciliation,
 * references to payment files or links to a framework agreement. */
export function newContractSeed(input: ContractData): ContractData {
  if (!input.payments) return input;
  const seed = { ...input, documents: [] };
  const empty = emptyContract();
  delete seed.payments;
  for (const key of projected) if (key !== "payments") Object.assign(seed, { [key]: empty[key] });
  return seed;
}

// Only exact live projections are cached. This keeps the report date and
// reconciliation verdict out of saved contract fields and tender snapshots.
const projections = new WeakMap<ContractData, { day: string; base: number | null }>();
export function rememberProjection(data: ContractData, day: string, base: number | null) {
  projections.set(data, { day, base });
}
export function paymentProjection(data: ContractData) {
  return projections.get(data);
}
