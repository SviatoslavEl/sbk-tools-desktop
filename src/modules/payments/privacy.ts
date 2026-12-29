import { summarize } from "./engine";
import { emptyContract } from "../contracts/types";
import type { Basis, Line, Operation, Snapshot, Stage, Terms } from "./types";

/** Prepare a display-only copy. Remove the underlying free text too (tooltips, chart caches and detail views). */
export function restrictedSnapshot(snapshot: Snapshot): Snapshot {
  const parties = new Map<string, string>();
  const alias = (id: string) => {
    if (!parties.has(id)) parties.set(id, "Заказчик " + (parties.size + 1));
    return parties.get(id)!;
  };
  const masked = (op: Operation): Operation => ({
    id: op.id,
    date: op.date,
    amount: op.amount,
    currency: op.currency,
    confirmation: "Подтверждено",
    refundOf: op.refundOf,
    allocations: op.allocations,
    payer: "",
    recipient: "",
  });
  const visible = snapshot.contracts.filter(
    (c) =>
      c.record.payload.disclosureAllowed && (c.record.payload.discloseAmount ?? c.record.payload.disclosureAllowed),
  );
  const allowed = new Set(visible.map((c) => c.id));
  const operations = snapshot.operations.flatMap((op) => {
    const allocations = op.allocations.filter((a) => allowed.has(a.contractId));
    if (!allocations.length) return [];
    return [masked({ ...op, amount: allocations.reduce((s, a) => s + a.amount, 0), allocations })];
  });
  const byId = new Map(operations.map((o) => [o.id, o]));
  return {
    ...snapshot,
    operations,
    totals: summarize(visible),
    contracts: visible.map((c, index) => {
      const data = c.record.payload;
      const label = "Договор " + (index + 1);
      const customer = alias(data.customerCompanyId || data.customer);
      const basis = (b: Basis): Basis => ({
        id: b.id,
        kind: b.kind,
        number: "—",
        date: b.date,
        amount: b.amount,
        parts: b.parts,
        sent: b.sent,
        signed: b.signed,
        accepted: b.accepted,
        received: b.received,
        billed: b.billed,
        lineIds: b.lineIds,
        acceptanceId: b.acceptanceId,
        corrects: b.corrects,
      });
      const stage = <T extends Stage>(s: T, i: number): T => ({
        ...s,
        name: "Этап " + (i + 1),
        manager: "",
        assignment: "",
        scope: "",
        progress: s.progress.map((p) => ({ id: p.id, date: p.date, percent: p.percent })),
      });
      const line = <T extends Line>(l: T): T => ({
        ...l,
        basis: "",
        changes: l.changes.map((ch) => ({ ...ch, manager: "", action: "", basis: "" })),
      });
      const terms = (t: Terms) => ({ ...t, basis: "", vat: "", stages: t.stages.map(stage), lines: t.lines.map(line) });
      const documents = c.documents.map(basis);
      const stages = c.stages.map(stage).map((s) => ({ ...s, action: "" }));
      const lines = c.lines
        .map(line)
        .map((l) => ({ ...l, manager: "", explanation: "", action: l.overdue ? "Уточнить оплату" : l.status }));
      const plan = { versions: c.plan.versions.map(terms), documents, reconciled: c.plan.reconciled };
      const payload = {
        ...emptyContract(),
        number: label,
        customer,
        amount: c.base / 100,
        date: data.date,
        stage: data.stage,
        actsStatus: data.actsStatus,
        paymentStatus: data.paymentStatus,
        currency: c.currency,
        paidAmount: c.paid / 100,
      };
      return {
        ...c,
        openingAllocations: [],
        groupTotal: undefined,
        record: { ...c.record, title: label, payload },
        plan,
        documents,
        stages,
        lines,
        terms: terms(c.terms),
        issues: c.issues.map(() => "Нужна сверка"),
        action: c.overdue ? "Уточнить оплату" : c.needsReview ? "Сверить данные" : "Проверить срок",
        flows: c.flows.map((flow) => ({
          ...flow,
          operation:
            byId.get(flow.operation.id) ??
            masked({ ...flow.operation, amount: Math.abs(flow.amount), allocations: [flow.allocation] }),
        })),
      };
    }),
  };
}
