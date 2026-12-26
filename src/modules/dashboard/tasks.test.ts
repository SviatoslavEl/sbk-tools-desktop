import { describe, expect, it } from "vitest";
import { emptyContract } from "../contracts/types";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { emptyChecklist, emptyProcurement, emptyRequirement, procurementStatuses } from "../procurement/types";
import type { StoredRecord } from "../../lib/storage";
import { buildTaskQueue } from "./tasks";
import { calculatePayments } from "../payments/engine";
import { controlExample } from "../payments/fixture";

const record = <T,>(id: string, payload: T, archived = false): StoredRecord<T> => ({ id, title: id, payload, archived, createdAt: "2026-09-17T00:00:00Z", updatedAt: "2026-09-17T00:00:00Z" });
const now = new Date(2026, 8, 17, 23);

describe("actionable dashboard queue", () => {
  it("orders overdue, today and next seven days, retaining exact record targets", () => {
    const rows = ["2026-09-25", "2026-09-24", "2026-09-17", "2026-09-15", "2026-09-16", ""].map((date, index) => record(`p${index}`, { ...emptyProcurement(), name: `Закупка ${index}`, responsible: "Иванов", submissionDeadline: date }));
    expect(buildTaskQueue(rows, [], [], now).map(({ recordId, period, days }) => ({ recordId, period, days }))).toEqual([
      { recordId: "p3", period: "overdue", days: -2 }, { recordId: "p4", period: "overdue", days: -1 }, { recordId: "p2", period: "today", days: 0 }, { recordId: "p1", period: "week", days: 7 },
    ]);
    expect(buildTaskQueue(rows, [], [], now)[0]).toMatchObject({ tool: "procurement", responsible: "Иванов" });
  });
  it("does not revive completed/submitted/rebid/archived procurements", () => {
    const rows = procurementStatuses.map((status) => record(status, { ...emptyProcurement(), status, submissionDeadline: "2026-01-01", checklist: [{ ...emptyChecklist(), dueDate: "2026-01-01" }] }));
    rows.push(record("archived", { ...emptyProcurement(), submissionDeadline: "2026-01-01" }, true));
    expect(new Set(buildTaskQueue(rows, [], [], now).map((task) => task.recordId))).toEqual(new Set(["Черновик", "Подготовка"]));
  });
  it("includes unresolved checklist/requirement deadlines with their responsible people", () => {
    const payload = { ...emptyProcurement(), name: "Заявка", responsible: "Общий", checklist: [
      { ...emptyChecklist(), id: "open", text: "Подписать", dueDate: "2026-09-17", responsible: "Петров" },
      { ...emptyChecklist(), id: "done", done: true, dueDate: "2026-09-01" },
    ], requirements: [
      { ...emptyRequirement(), id: "open", text: "Допуск", internalDeadline: "2026-09-16" },
      { ...emptyRequirement(), id: "na", internalDeadline: "2026-09-16", status: "Неприменимо" as const },
      { ...emptyRequirement(), id: "done", internalDeadline: "2026-09-16", status: "Подтверждено" as const },
    ] };
    expect(buildTaskQueue([record("p", payload)], [], [], now).map((task) => [task.action, task.responsible])).toEqual([["Допуск", "Общий"], ["Подписать", "Петров"]]);
  });
  it("возвращает только напоминание о сверке старой карточки с плановой датой", () => {
    const { records, query } = controlExample();
    const [active] = records;
    const managed = structuredClone(active);
    managed.id = "managed";
    managed.payload.payments!.reconciled = false;
    managed.payload.paymentPlannedDate = query.date;
    const p = active.payload;
    delete p.payments;
    p.currency = "";
    p.paymentStatus = "Частично оплачено";
    p.paidAmount = 2500;
    p.paymentPlannedDate = query.date;
    records.push(managed, record("paid", { ...p, paymentStatus: "Полностью оплачено" }),
      record("na", { ...p, paymentStatus: "Не применяется" }), record("gone", p, true),
      record("without-date", { ...p, paymentPlannedDate: "" }));
    const s = calculatePayments(records, [], query);
    const queue = buildTaskQueue([], records, [], new Date("2026-12-24T22:00:00Z"), s.contracts, "Europe/Moscow");
    expect(queue.filter((task) => task.tool === "payments")).toMatchObject([
      { recordId: active.id, action: "Сверить оплату по карточке", period: "today", days: 0 },
    ]);
    expect(s.contracts[0].overdue).toBe(0);
  });
  it("links payments and expiring staff documents, skipping settled/closed/ended records", () => {
    const contract = { ...emptyContract(), number: "Д-1", responsible: "Сидоров", paymentPlannedDate: "2026-09-16", endDate: "2026-09-16" };
    const employee = { ...emptyStaff(), fullName: "Иванов", documents: [{ ...emptyStaffDocument(), id: "cert", name: "Сертификат", expiresDate: "2026-09-17" }, { ...emptyStaffDocument(), unlimited: true, expiresDate: "2026-01-01" }] };
    const queue = buildTaskQueue([], [record("c", contract), record("paid", { ...contract, stage: "Закрыт", paymentStatus: "Полностью оплачено" }), record("archived", contract, true)], [record("s", employee), record("ended", { ...employee, status: "Сотрудничество завершено" })], now);
    expect(queue.map((task) => [task.tool, task.recordId])).toEqual([["contracts", "c"], ["contracts", "c"], ["staff", "s"]]);
    expect(queue[0].responsible).toBe("Сидоров");
  });
});

it("puts a timed submission in overdue without marking today's checklist or an untimed submission late", () => {
  const item = { ...emptyProcurement(), submissionDeadline: "2026-12-25", timeZone: "МСК" };
  const tender = { ...item, submissionTime: "12:00", checklist: [{ ...emptyChecklist(), id: "c", dueDate: item.submissionDeadline }] };
  const bids = [record("date", item), record("clock", tender)];
  expect(buildTaskQueue(bids, [], [], new Date("2026-12-25T08:59:59Z")).every(x => x.period === "today")).toBe(true);
  const rows = buildTaskQueue(bids, [], [], new Date("2026-12-25T10:00:00Z"));
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ id: "submission:clock", period: "overdue", days: 0 });
  expect(rows.slice(1).every(x => x.period === "today")).toBe(true);
});
