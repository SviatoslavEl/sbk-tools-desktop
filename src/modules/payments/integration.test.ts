import { describe, expect, it } from "vitest";
import { calendarItems } from "./CalendarView";
import { matches, initialFilter, ranking, detailItems, subset } from "./selection";
import { buildPaymentWorkbook } from "./excel";
import { transferSummary } from "./Migration";
import { controlExample } from "./fixture";
import { calculatePayments, defaultPlan } from "./engine";
import { aging, series } from "./series";
import { restrictedSnapshot } from "./privacy";
import { EMPTY_LEDGER, prepareChange } from "./store";
import { buildTaskQueue } from "../dashboard/tasks";
import { cancelBatch, headerMapping, previewStatement, importChange } from "./importPayments";
import type { Ledger } from "./types";

describe("Контроль оплат · отчёт и данные", () => {
  it("расшифровывает все суммы теми же данными, что идут в Excel и на главную", () => {
    const { records, operations, query } = controlExample();
    const s = calculatePayments(records, operations, query);
    const c = s.contracts[0],
      t = s.totals[0];
    const sample = Object.freeze(structuredClone(s));
    expect(aging(s)[1]).toMatchObject({ amount: 22_000_000, count: 1 });
    for (const kind of ["remaining", "overdue", "turnover", "billed", "upcoming", "excess"] as const) {
      const value = detailItems(s, { kind, title: "" }).reduce((a, r) => a + r.amount, 0);
      expect(value).toBe(t[kind]);
    }
    expect(detailItems(s, { kind: "aging", age: 1, title: "" })[0]).toMatchObject({
      manager: "Ирина Смирнова",
      amount: 22000000,
      date: "2026-12-15",
    });
    expect(overview(s)).toMatchObject({
      paid: 0.3,
      progress: 0.7,
      accepted: 0.4,
      overdue: 22_000_000,
      remaining: 70_000_000,
      turnover: 10_000_000,
      upcoming: null,
      coverageNote: expect.stringContaining("по известным срокам"),
    });
    expect(
      buildTaskQueue([], records, [], new Date("2026-12-25T05:00:00Z"), s.contracts, "Europe/Moscow").filter(
        (task) => task.tool === "payments",
      ),
    ).toMatchObject([{ recordId: c.id, days: -10 }]);
    expect(s).toEqual(sample);
    function overview(v: typeof s) {
      return buildPaymentWorkbook({ snapshot: v, mode: "manager", hidden: false });
    }
  });
  it("учитывает обещанную дату один раз, отдельно от обязательного срока", () => {
    const { records, operations, query } = controlExample();
    const l = records[0].payload.payments!.versions[0].lines[1];
    l.changes.push({ id: "promise", date: "2026-12-20", due: "2026-12-27", basis: "Письмо", promise: true });
    const s = calculatePayments(records, operations, query);
    expect(s.totals[0].upcoming).toBe(0);
    expect(calendarItems(s, true).late).toHaveLength(0);
    expect(
      calendarItems(s, true)
        .days.get("2026-12-27")
        ?.map((v) => v.amount),
    ).toEqual([22_000_000]);
    expect(calendarItems(s, false).late).toHaveLength(1);
    expect(series(s).reduce((a, b) => a + b.forecast, 0)).toBe(22000000);
    expect(series(s).reduce((a, b) => a + b.plan, 0)).toBe(32000000);
    expect(
      detailItems(s, { kind: "period", start: "2026-12-27", end: "2026-12-27", title: "" }).map((v) => v.amount),
    ).toEqual([22000000]);
    expect(s.totals[0].overdue).toBe(22000000);
  });
  it("одинаково фильтрует реестр, причины и рейтинг, группируя прочих", () => {
    const { records, operations, query } = controlExample();
    const docs = records[0].payload.payments!.documents;
    docs.push({ ...docs[0], id: "upd-2", accepted: undefined, kind: "УПД", sent: undefined });
    records[0].payload.payments!.versions[0].lines[1].invoiceRequired = true;
    const s = calculatePayments(records, operations, query),
      c = s.contracts[0];
    expect(
      matches(
        c,
        { ...initialFilter, quick: ["Ждём подпись", "Просрочено", "Принято без счёта"], manager: "Ирина Смирнова" },
        query.date,
      ),
    ).toBe(true);
    expect(matches(c, { ...initialFilter, currency: "USD" }, query.date)).toBe(false);
    const group = subset(
      s,
      Array.from({ length: 13 }, (_, i) => ({
        ...c,
        id: "c" + i,
        record: { ...c.record, payload: { ...c.record.payload, customerCompanyId: "co" + i } },
      })),
    );
    const top = ranking(group);
    expect(top).toHaveLength(11);
    expect(top[10]).toMatchObject({ amount: 3 * c.overdue, name: "Остальные" });
    expect(subset(s, []).totals).toEqual([]);
    expect(() => buildPaymentWorkbook({ snapshot: subset(s, []), mode: "selected", hidden: false })).toThrow();
  });
  it("не раскрывает запрещённую выручку, сотрудников, имена документов или групповой итог", () => {
    const { records, operations, query } = controlExample();
    const other = structuredClone(records[0]);
    other.id = "secret";
    other.payload.discloseAmount = false;
    other.payload.number = "SECRET";
    other.payload.payments!.versions[0].amount = 12345678;
    const s = calculatePayments([...records, other], operations, query);
    s.contracts[0].groupTotal = 12345678;
    const hidden = restrictedSnapshot(s);
    expect(hidden.contracts).toHaveLength(1);
    expect(hidden.totals[0].base).toBe(100_000_000);
    expect(JSON.stringify(hidden)).not.toMatch(/SECRET|Смирнова|Пример|00042|Демонстрация|12345678/);
    expect(series(hidden)).toEqual(series(subset(s, [s.contracts[0]])));
  });
  it("не теряет нестандартную старую сумму при переносе", () => {
    const { records, query } = controlExample();
    const card = records[0];
    delete card.payload.payments;
    card.payload.paidAmount = 123.456;
    const before = calculatePayments(records, [], query);
    expect(transferSummary(before).invalid).toHaveLength(1);
    expect(transferSummary(before).pending).toHaveLength(0);
    expect(() =>
      prepareChange(
        "/qa",
        records,
        EMPTY_LEDGER,
        { plans: { [card.id]: before.contracts[0].plan }, action: "Перенос", source: "migration" },
        query.date,
      ),
    ).toThrow(/копейки/);
    expect(card.payload.paidAmount).toBe(123.456);
  });
  it("перенос повторяем, старое состояние сохраняется без вымышленных платежей и долгов", () => {
    const { records, query } = controlExample(),
      row = records[0];
    delete row.payload.payments;
    const old = structuredClone(row),
      pre = calculatePayments(records, [], query);
    expect(transferSummary(pre).pending).toHaveLength(1);
    const request = prepareChange(
      "/qa",
      records,
      EMPTY_LEDGER,
      { action: "Перенос", source: "migration", plans: { [row.id]: pre.contracts[0].plan } },
      query.date,
    );
    expect(request.firstTransfer).toBe(true);
    expect(request.operations).toEqual([]);
    expect(row).toEqual(old);
    const data = { ...row.payload, ...request.records[0].fields };
    const post = calculatePayments([{ ...row, payload: data }], [], query);
    expect(data.paymentActualDate).toBe(old.payload.paymentActualDate);
    expect(transferSummary(post).pending).toHaveLength(0);
    expect(transferSummary(post).groups.get("RUB")).toEqual({
      count: 1,
      before: 30000000,
      confirmed: 0,
      unknown: 30000000,
    });
    expect(post.totals[0]).toMatchObject({ overdue: 0, turnover: 0, paidPct: null, upcoming: 0 });
    expect(calendarItems(post, false).late).toHaveLength(0);
    expect(series(post).every((b) => b.forecast === 0)).toBe(true);
  });
  it("обновляет все связанные строки одной ревизией и отклоняет запись с потерей карточки", () => {
    const { records, query, operations } = controlExample();
    const other = structuredClone(records[0]);
    other.id = "other";
    const op = structuredClone(operations[0]);
    op.allocations[1].contractId = other.id;
    const change = { action: "Оплата", operations: [op] };
    const req = prepareChange("/qa", [...records, other], EMPTY_LEDGER, change, query.date);
    expect(req.records.map((v) => v.fields.paidAmount)).toEqual([80_000, 120_000]);
    expect(req.operations.length).toBe(1);
    expect(() => prepareChange("/qa", records, EMPTY_LEDGER, change, query.date)).toThrow(/недоступен/);
    expect(() =>
      prepareChange("/qa", [...records, { ...other, archived: true }], EMPTY_LEDGER, change, query.date),
    ).toThrow(/недоступен/);
    expect(() => prepareChange("/qa", records, EMPTY_LEDGER, { ...change, operations: [op, op] }, query.date)).toThrow(
      /повторяется/,
    );
    const cyclic = defaultPlan(other);
    cyclic.parentId = other.id;
    expect(() =>
      prepareChange("/qa", [other], EMPTY_LEDGER, { action: "Группа", plans: { other: cyclic } }, query.date),
    ).toThrow(/рамочн/);
  });
  it("импорт и отмена пакета проходят через одну проверку записи", () => {
    const { records, operations, query } = controlExample();
    const rows = [
      ["Дата", "Сумма", "ID договора", "Внешний ID", "№ документа"],
      ["25.12.2026", "15 000,55", records[0].id, "e1", "001"],
    ];
    const ledger: Ledger = { operations, audit: [], revision: 2, timeZone: "Europe/Moscow" };
    const snapshot = calculatePayments(records, operations, query);
    const preview = previewStatement({
      rows,
      header: 0,
      ...headerMapping(rows[0]),
      snapshot,
      ledger,
      inns: {},
      account: "01",
      source: "учебная",
    });
    const req = prepareChange("/qa", records, ledger, importChange(preview), query.date);
    expect(req.timeZone).toBe("Europe/Moscow");
    expect(req.records[0].fields.paidAmount).toBe(315000.55);
    const withOps = {
      ...ledger,
      revision: 3,
      operations: [...operations, ...req.operations],
      audit: [
        {
          at: query.date,
          source: req.source,
          action: req.action,
          author: "QA",
          ids: req.operations.map((o) => o.id),
          batchId: req.batchId,
        },
      ],
    };
    const undo = prepareChange("/qa", records, withOps, cancelBatch(withOps, req.batchId!, "Ошибка"), query.date);
    expect(undo.operations[0].cancelled).toBe(true);
    expect(undo.records[0].fields.paidAmount).toBe(300000);
  });
});
