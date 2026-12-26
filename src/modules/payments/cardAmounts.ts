import type { ContractResult } from "./types";

export function cardAmounts(c: ContractResult, restricted: boolean) {
  const old = c.plan.legacy;
  return {
    price: restricted || c.excluded ? null : c.terms.amount || null,
    paid: restricted || c.excluded || !old || old.asOf ? null : old.paidAmount || null,
  };
}
