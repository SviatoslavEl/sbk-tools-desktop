import { emptyContract } from "../contracts/types";
import type { ContractRecord, Operation, PaymentQuery, Terms } from "./types";

/** Synthetic acceptance case. Referenced by tests, never inserted into a user's workspace. */
export function controlExample(): { records: ContractRecord[]; operations: Operation[]; query: PaymentQuery } {
  const first = "stage-1",
    second = "stage-2",
    contractId = "demo-income-001";
  const terms: Terms = {
    id: "v1",
    date: "2026-11-20",
    amount: 100_000_000,
    basis: "Договор № 00042",
    currency: "RUB",
    vat: "С НДС по договору",
    approved: true,
    stages: [
      {
        id: first,
        name: "Этап 1",
        amount: 40_000_000,
        assignment: "ТЗ-001",
        end: "2026-12-05",
        actualEnd: "2026-12-05",
        scope: "Анализ требований",
        progress: [{ id: "p1", date: "2026-12-04", percent: 100 }],
      },
      {
        id: second,
        name: "Этап 2",
        amount: 60_000_000,
        assignment: "ТЗ-002",
        end: "2027-01-16",
        scope: "Разработка документации",
        progress: [{ id: "p2", date: "2026-12-20", percent: 50 }],
      },
    ],
    lines: [
      {
        id: "advance",
        kind: "Аванс",
        amount: 20_000_000,
        original: "2026-11-25",
        due: "2026-11-25",
        parts: [
          { stageId: first, amount: 8_000_000 },
          { stageId: second, amount: 12_000_000 },
        ],
        changes: [],
      },
      {
        id: "final-1",
        kind: "Расчёт",
        amount: 32_000_000,
        original: "2026-12-15",
        due: "2026-12-15",
        parts: [{ stageId: first, amount: 32_000_000 }],
        changes: [],
      },
      {
        id: "final-2",
        kind: "Расчёт",
        amount: 48_000_000,
        parts: [{ stageId: second, amount: 48_000_000 }],
        changes: [],
        rule: { events: ["acceptance"], days: 10, working: true, includeFirst: false, roll: "none" },
      },
    ],
  };
  const payer = "demo-customer",
    recipient = "demo-performer";
  const records = [
    {
      id: contractId,
      title: "00042 · АО «Пример»",
      archived: false,
      createdAt: "2026-11-20T08:30:00Z",
      updatedAt: "2026-12-25T09:00:00Z",
      payload: {
        ...emptyContract(),
        number: "00042",
        date: terms.date,
        startDate: terms.date,
        endDate: "2027-01-16",
        customer: "АО «Пример»",
        customerCompanyId: payer,
        performingLegalEntity: "ООО «Демонстрация»",
        performingLegalEntityId: recipient,
        amount: 1_000_000,
        subject: "Подготовка проектной документации",
        responsible: "Ирина Смирнова",
        stage: "Исполняется" as const,
        paidAmount: 300_000,
        paymentStatus: "Частично оплачено" as const,
        paymentActualDate: "2026-12-10",
        paymentPlannedDate: "2026-12-15",
        actsStatus: "Подписаны частично" as const,
        disclosureAllowed: true,
        discloseCustomer: true,
        discloseAmount: true,
        discloseNumber: true,
        discloseSubject: true,
        payments: {
          versions: [terms],
          reconciled: true,
          documents: [
            {
              id: "act-001",
              number: "00001",
              kind: "Акт" as const,
              date: "2026-12-04",
              amount: 40_000_000,
              parts: [{ stageId: first, amount: 40_000_000 }],
              sent: "2026-12-04",
              signed: "2026-12-04",
              accepted: "2026-12-05",
              acceptanceId: "delivery-1",
              lineIds: ["final-1"],
            },
          ],
        },
      },
    },
  ];
  const common = { currency: "RUB", payer, recipient, source: "Учебная выписка" };
  const operations = [
    {
      ...common,
      id: "bank-001",
      number: "00111",
      amount: 20_000_000,
      date: "2026-11-25",
      confirmation: "Платёжное поручение № 00111",
      allocations: [
        { id: "a1", contractId, lineId: "advance", stageId: first, amount: 8_000_000 },
        { id: "a2", contractId, lineId: "advance", stageId: second, amount: 12_000_000 },
      ],
    },
    {
      ...common,
      id: "bank-002",
      number: "00222",
      amount: 10_000_000,
      date: "2026-12-10",
      confirmation: "Платёжное поручение № 00222",
      allocations: [{ id: "a3", contractId, lineId: "final-1", stageId: first, amount: 10_000_000 }],
    },
  ];
  return { records, operations, query: { date: "2026-12-25", from: "2026-12-01", to: "2026-12-31" } };
}
