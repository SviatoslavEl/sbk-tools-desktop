import { describe, expect, it } from "vitest";
import { calculatePayments, validateOperations } from "./engine";
import { controlExample } from "./fixture";
import {
  cancelBatch,
  findHeader,
  headerMapping,
  importChange,
  previewStatement,
  readStatement,
  statementDate,
  type ImportOptions,
} from "./importPayments";
import type { Change, Ledger } from "./types";

function options(rows: string[][]): ImportOptions {
  const { records, operations, query } = controlExample();
  const header = findHeader(rows);
  return {
    rows,
    header,
    ...headerMapping(rows[header]),
    snapshot: calculatePayments(records, operations, query),
    ledger: { revision: 1, operations, audit: [] },
    inns: { "demo-customer": "0012345678" },
    source: "Выписка",
    account: "042",
  };
}
function apply(ledger: Ledger, change: Change): Ledger {
  const operations = change.operations!;
  return {
    revision: ledger.revision + 1,
    operations: [...ledger.operations, ...operations],
    audit: [
      ...ledger.audit,
      {
        ids: operations.map((o) => o.id),
        source: change.source!,
        batchId: change.batchId,
        at: "2026-12-25",
        author: "Менеджер",
        action: change.action,
      },
    ],
  };
}
const id = "demo-income-001";
const header = ["Дата", "Сумма", "ID договора", "Внешний ID", "№ документа", "Назначение платежа"];
const one = ["25.12.2026", "10 001,01", id, "001", "007", "Этап 1"];
const two = [...one];
two[3] = "002";

describe("Импорт поступлений", () => {
  it("читает CSV с преамбулой, кавычками, запятой и ведущими нулями и распознаёт реквизиты", () => {
    const csv =
      "\ufeffОтчёт\r\nДата операции,Сумма,ИНН плательщика,Договор,Дата договора,Получатель,Назначение,ТЗ,№ документа\r\n" +
      '25.12.2026 10:15:00,"5 002,39",0012345678,00042,20/11/2026,ООО Демонстрация,"За ""аудит"",\nчасть 1",ТЗ-001,007';
    const book = readStatement(new TextEncoder().encode(csv).buffer, false);
    const parsed = options(book[0].rows);
    expect(parsed.header).toBe(1);
    const [row] = previewStatement(parsed);
    expect(row.raw[2]).toBe("0012345678");
    expect(row.operation).toMatchObject({
      amount: 500239,
      date: "2026-12-25",
      number: "007",
      purpose: 'За "аудит",\nчасть 1',
      payerInn: "0012345678",
      allocations: [{ contractId: id, stageId: "stage-1", amount: 500239 }],
    });
    expect(() => readStatement(new TextEncoder().encode('Дата;"Сумма').buffer, false)).toThrow();
    expect(statementDate("29.02.2025")).toBe("");
  });
  it("оставляет два одинаковых платежа с разными ID, блокирует повторы в файле и в журнале того же счёта", () => {
    const data = options([header, one, two, one]);
    const preview = previewStatement(data);
    expect(preview.map((r) => r.status)).toEqual(["Сопоставлено", "Сопоставлено", "Возможный дубль"]);
    const change = importChange(preview);
    expect(change.operations).toHaveLength(2);
    const ledger = apply(data.ledger, change);
    expect(
      validateOperations(
        ledger.operations,
        data.snapshot.contracts.map((c) => c.record),
      ),
    ).toEqual([]);
    expect(previewStatement({ ...data, ledger }).every((r) => !r.operation)).toBe(true);
    expect(previewStatement({ ...data, ledger, account: "041" })[0].operation).toBeDefined();
    expect(previewStatement({ ...data, ledger, source: "Банк 2" })[0].operation).toBeDefined();
    expect(previewStatement({ ...data, skip: new Set([1]) })[2].operation).toBeDefined();
  });
  it("сверяет содержимое строки без ID и отличает документы одинаковой суммы", () => {
    const original = [...one];
    original[3] = "";
    const second = [...original];
    second[4] = "008";
    const data = options([header, original, original, second]);
    const rows = previewStatement(data);
    expect(rows.map((r) => r.status)).toEqual(["Сопоставлено", "Возможный дубль", "Сопоставлено"]);
    const ledger = apply(data.ledger, importChange(rows));
    expect(previewStatement({ ...data, ledger }).every((r) => !r.operation)).toBe(true);
  });
  it("не назначает по одному названию или при неверной дате, ИНН или валюте, требует выбора при одинаковых номерах", () => {
    const data = options([
      ["Дата", "Сумма", "Договор", "Плательщик", "ИНН", "Валюта"],
      ["25.12.2026", "100", "00042", "АО Пример"],
      ["25.12.2026", "100", "", "АО Пример"],
      ["25.12.2026", "100", "00042", "АО Пример", "0000000000"],
      ["31.02.2026", "100", "00042"],
      ["25.12.2026", "100.001", "00042"],
      ["25.12.2026", "100", "00042", "", "", "EUR"],
    ]);
    const other = structuredClone(data.snapshot.contracts[0]);
    other.id = other.record.id = "second";
    data.snapshot.contracts.push(other);
    expect(previewStatement(data).map((r) => r.status)).toEqual([
      "Несколько вариантов",
      "Нет договора",
      "Нет договора",
      "Ошибка",
      "Ошибка",
      "Несколько вариантов",
    ]);
    const after = previewStatement({ ...data, choices: { 1: "second", 6: id } });
    expect(after[0].operation?.allocations[0].contractId).toBe("second");
    expect(after[5].reason).toContain("Валюта");
  });
  it("повторно использует готовый срез без чтения журнала и индекса дублей", () => {
    const data = options([["Дата среза", "Оплачено на дату", "ID договора"], ["25.12.2026", "300000", id]]);
    Object.defineProperty(data.ledger, "operations", { get() { throw Error("Повторное чтение журнала"); } });
    expect(previewStatement(data)[0].difference).toBe(0);
  });

  it("сверяет срез до переноса платежа по прежнему договору, включая разбитый аванс", () => {
    const data = options([
      ["Дата среза", "Оплачено на дату", "ID договора"],
      ["12.12.2026", "300000", id],
      ["16.12.2026", "200000", id],
      ["25.12.2026", "200000", id],
      ["12.12.2026", "300001", id],
    ]);
    const moved = data.ledger.operations[1];
    moved.history = [{ date: "2026-12-15", allocations: moved.allocations, reason: "Перенос" }];
    moved.allocations = [{ ...moved.allocations[0], contractId: "other" }];
    const { records, query } = controlExample();
    data.snapshot = calculatePayments(records, data.ledger.operations, query);
    expect(previewStatement(data).map(row => row.difference)).toEqual([0, 0, 0, 100]);
  });

  it("сравнивает оплачено на дату по историческому срезу, не создавая поступления на разницу", () => {
    const data = options([
      ["На дату", "Оплачено на дату", "ID договора"],
      ["01.12.2026", "200000", id],
      ["25.12.2026", "300001,05", id],
    ]);
    expect(data.mode).toBe("balances");
    const rows = previewStatement(data);
    expect(rows.map((r) => r.difference)).toEqual([0, 105]);
    expect(() => importChange(rows)).toThrow();
  });
  it("заменяет часть входящего сальдо только после сверки, не превышает его даже внутри одного пакета", () => {
    const data = options([header, one, two]);
    data.ledger.operations = [];
    const c = data.snapshot.contracts[0];
    const legacy = {
      paidAmount: 1_500_000,
      source: "Старая карточка",
      paymentStatus: "",
      actsStatus: "",
      paymentPlannedDate: "",
      paymentActualDate: "",
    };
    c.plan.legacy = legacy;
    const refresh = () => {
      data.snapshot = calculatePayments([c.record], data.ledger.operations, data.snapshot);
    };
    refresh();
    expect(previewStatement(data)[0].reason).toContain("без даты");
    c.plan.legacy.asOf = "2026-12-25";
    refresh();
    expect(previewStatement(data)[0].operation).toBeUndefined();
    const rows = previewStatement({ ...data, replace: new Set([1, 2]) });
    expect(rows[0].operation?.replacesOpening).toBe(true);
    expect(rows[1].reason).toContain("больше");
    data.ledger = apply(data.ledger, importChange(rows));
    refresh();
    expect(data.snapshot.contracts[0].paid).toBe(1_500_000);
    expect(previewStatement({ ...data, replace: new Set([2]) })[1].operation).toBeUndefined();
  });
  it("отменяет только неизменённый пакет с причиной и сохраняет исходные операции в истории", () => {
    const data = options([header, one, two]);
    const change = importChange(previewStatement(data));
    const ledger = apply(data.ledger, change);
    const batch = change.batchId!;
    expect(() => cancelBatch(ledger, batch, "")).toThrow();
    const undo = cancelBatch(ledger, batch, "Ошибка загрузки");
    expect(undo.operations).toHaveLength(2);
    expect(undo.operations!.every((o) => o.cancelled)).toBe(true);
    expect(ledger.operations.every((o) => !o.cancelled)).toBe(true);
    const first = change.operations![0];
    ledger.operations.push({ ...first, id: "return", batchId: undefined, refundOf: first.id });
    expect(() => cancelBatch(ledger, batch, "Ошибка")).toThrow();
    ledger.operations.pop();
    ledger.audit.push({ ...ledger.audit[0], source: "manual", batchId: undefined, ids: [first.id] });
    expect(() => cancelBatch(ledger, batch, "Ошибка")).toThrow();
  });
});
