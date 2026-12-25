import { emptyContract } from "../contracts/types";
import { addDays } from "./calendar";
import type { Basis, ContractRecord, Operation, PaymentQuery, Terms } from "./types";

/** Fixed synthetic portfolio for both the overview and the XLSX benchmark.
 * No storage imports or disk access. */
export function paymentBenchmarkFixture(count = 1000): {
  records: ContractRecord[];
  operations: Operation[];
  query: PaymentQuery;
} {
  const records: ContractRecord[] = [];
  const operations: Operation[] = [];
  for (let i = 0; i < count; i++) {
    const number = String(i + 1).padStart(6, "0");
    const id = "contract-" + number;
    const payer = "buyer-" + (i % 107);
    const recipient = "firm-" + (i % 4);
    const documents: Basis[] = [];
    const terms: Terms = {
      id: "v-" + number,
      date: "2026-11-01",
      amount: 100_000_000,
      basis: "Договор № " + number,
      currency: "RUB",
      vat: "С НДС",
      approved: true,
      stages: [],
      lines: [],
    };
    for (let n = 0; n < 5; n++) {
      const stageId = "stage-" + number + "-" + n;
      const lineId = "line-" + number + "-" + n;
      const due = addDays("2026-12-15", n * 5);
      const parts = [{ stageId, amount: 20_000_000 }];
      terms.stages.push({
        id: stageId,
        name: "Этап " + (n + 1),
        amount: 20_000_000,
        assignment: "ТЗ-" + (n + 1),
        progress: [{ id: "progress-" + stageId, date: "2026-11-29", percent: n < 4 ? 100 : 50 }],
      });
      terms.lines.push({ id: lineId, amount: 20_000_000, kind: "Расчёт", due, original: due, parts, changes: [] });
      if (n < 4)
        documents.push({
          id: "act-" + stageId,
          kind: "Акт",
          number: number + "-" + (n + 1),
          amount: 20_000_000,
          date: "2026-11-30",
          parts,
          lineIds: [lineId],
          sent: "2026-11-30",
          signed: "2026-11-30",
          accepted: "2026-12-01",
        });
      for (let piece = 0; piece < 4; piece++) {
        const serial = String(operations.length + 1).padStart(8, "0");
        operations.push({
          id: "bank-" + serial,
          payer,
          recipient,
          amount: 3_500_000,
          currency: "RUB",
          number: serial,
          confirmation: "Выписка " + serial,
          source: "Учебная база",
          account: "Счёт " + recipient,
          externalId: serial,
          date: addDays("2026-12-01", n * 4 + piece),
          allocations: [{ id: "allocation-" + serial, contractId: id, lineId, stageId, amount: 3_500_000 }],
        });
      }
    }
    const customer = "Учебный заказчик " + String((i % 107) + 1).padStart(3, "0");
    records.push({
      id,
      title: number + " · " + customer,
      archived: false,
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-12-25T10:00:00Z",
      payload: {
        ...emptyContract(),
        number,
        date: terms.date,
        customer,
        customerCompanyId: payer,
        performingLegalEntity: "Учебный поставщик " + ((i % 4) + 1),
        performingLegalEntityId: recipient,
        responsible: "Менеджер " + ((i % 11) + 1),
        stage: "Исполняется",
        amount: 1_000_000,
        paidAmount: 700_000,
        paymentStatus: "Частично оплачено",
        actsStatus: "Подписаны частично",
        disclosureAllowed: true,
        discloseCustomer: true,
        discloseNumber: true,
        discloseSubject: true,
        discloseAmount: true,
        payments: { versions: [terms], documents, reconciled: true },
      },
    });
  }
  return { records, operations, query: { date: "2026-12-25", from: "2026-12-01", to: "2026-12-31" } };
}
