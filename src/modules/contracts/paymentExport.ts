import type { ContractRecord, Ledger } from "../payments/types";
import { currentContracts } from "../payments/current";
import { checkedRecords } from "./selectionReport";

/** Verify unmodified source records. Calculate evidence from the very same
 * transaction as those records, including payments effective today. Only
 * 'selected' may be sent back to the native version checker. */
export function checkedPaymentExport(
  before: ContractRecord[],
  current: { records: ContractRecord[]; ledger?: Ledger },
  ids: string[],
  allowPartial: boolean,
  day?: string,
) {
  const selected = checkedRecords(before, current.records, ids, allowPartial);
  const all = currentContracts(
    current.records.filter((row) => !row.archived),
    current.ledger,
    day,
  );
  const byId = new Map(all.map((c) => [c.id, c]));
  const projected = selected.map((row) => byId.get(row.id)!);
  return { selected, projected, all };
}
