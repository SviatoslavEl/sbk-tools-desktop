import { rememberProjection } from "../contracts/paymentGuard";
import { useMemo } from "react";
import { todayIso } from "./calendar";
import { calculatePayments, compatible } from "./engine";
import { atDay, useToday } from "./store";
import type { ContractRecord, Ledger } from "./types";

/** Keep displayed fields separate from the exact records used for export authorization. */
export function currentContracts(rows: ContractRecord[], ledger?: Ledger, day = todayIso(ledger?.timeZone)) {
  if (!ledger && !rows.some((r) => r.payload.payments)) return rows;
  const current = calculatePayments(rows, ledger?.operations ?? [], atDay(day));
  const byId = new Map(current.contracts.map((r) => [r.id, r]));
  return rows.map((record) => {
    const c = byId.get(record.id);
    if (!c || !record.payload.payments) return record;
    const payload = { ...record.payload, ...compatible(c) };
    rememberProjection(payload, day, c.paidPct === null ? null : c.base);
    return { ...record, payload };
  });
}

/** Re-evaluate the open dates when a day rolls over without writing projections on read. */
export function useCurrentContracts(rows: ContractRecord[], ledger?: Ledger) {
  const day = useToday(ledger?.timeZone);
  return useMemo(() => currentContracts(rows, ledger, day), [rows, ledger, day]);
}
