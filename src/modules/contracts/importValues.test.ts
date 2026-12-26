import { describe, expect, it } from "vitest";
import { mapContracts, mergeContractImportUpdate } from "./Contracts";
import { contractImportIssues, importAmount, importDate } from "./import";
import { emptyContract, type ContractData } from "./types";

type Mapping = Parameters<typeof mapContracts>[1];
type Row = Partial<Record<keyof Mapping, string>>;
function preview(source: Row, mode: "add" | "update", corrections: Partial<ContractData> = {}) {
  const values: Row = { number: "Д-1", ...source };
  const mapping = Object.fromEntries(Object.keys(values).map((field, index) => [field, index])) as Mapping;
  const row = Object.values(values);
  const [parsed] = mapContracts([row], mapping, "", "", [], mode);
  const item = { ...parsed, ...corrections };
  const issues = contractImportIssues(field => values[field]?.trim() ?? "", item, mode);
  return { item, issues, apply: (old: ContractData) => mergeContractImportUpdate(old, item, mapping, row, corrections) };
}

describe.each(["add", "update"] as const)("Проверка ячеек договора в режиме %s", mode => {
  it.each(["amount", "paid", "ourShare"] as const)("отклоняет текст и неверную точность в %s", field => {
    for (const value of ["абв", "12 34", "100,001", "1.3.5", "10 ₽ 20", "−1", "3e2", "9999999999999999"]) {
      const row = preview({ currency: "RUB", [field]: value }, mode);
      expect(row.issues.join(" "), value).toContain("сумма");
    }
  });
  it.each(["date", "start", "end", "important", "paymentActual", "paymentPlanned", "fxDate"] as const)(
    "блокирует невозможную дату в %s", field => {
      for (const value of ["31.02.2025", "2025-02-29", "12.00.2025", "0000-01-01", "лишнее 10.01.2026"]) {
        expect(preview({ [field]: value }, mode).issues.join(" "), value).toMatch(/дат/i);
      }
    },
  );
  it("проверяет даты в номере договора и периоде", () => {
    expect(preview({ number: "Д-1 от 31.02.2025" }, mode).issues.join(" ")).toMatch(/дат/i);
    expect(preview({ period: "01.01.2026 / 31.04.2026" }, mode).issues.join(" ")).toMatch(/дат/i);
  });
  it("проверяет все значения после правок в карточке и разрешает точечное исправление", () => {
    const source = { amount: "абв", currency: "RUB", date: "31.02.2025" };
    expect(preview(source, mode, { subject: "Новый предмет" }).issues).toHaveLength(2);
    expect(preview(source, mode, { amount: 0 }).issues).toHaveLength(1);
    expect(preview(source, mode, { amount: 0, date: "2025-02-28" }).issues).toEqual([]);
  });
  it("разбирает копейки, неразрывные пробелы, курс, номинал и оба формата дат", () => {
    const { item, issues } = preview({
      amount: "1\u202f000\u00a0000,01 BYN", paid: "5.5", ourShare: "200 000",
      fxDate: "29.02.2024", fxRate: "29,000017", fxUnits: "1 000",
      start: "29.02.2024", end: "2024-06-30", date: "29.02.2024",
      paymentActual: "05.04.2024", paymentPlanned: "2024-04-04", important: "31.12.2024",
    }, mode);
    expect(issues).toEqual([]);
    expect(item).toMatchObject({
      amount: 1000000.01, currency: "BYN", paidAmount: 5.5, ourShareAmount: 200000,
      fxDate: "2024-02-29", fxRate: 29.000017, fxUnits: 1000,
      startDate: "2024-02-29", endDate: "2024-06-30", date: "2024-02-29",
      paymentActualDate: "2024-04-05", paymentPlannedDate: "2024-04-04", nextImportantDate: "2024-12-31",
    });
  });
  it("блокирует противоречивую валюту и ошибочные параметры курса", () => {
    const { issues } = preview({ amount: "15 USD", currency: "RUB", fxRate: "1,1234567", fxUnits: "0" }, mode);
    expect(issues).toHaveLength(3);
  });
});

describe("Обновление частично заполненных строк", () => {
  const previous: ContractData = {
    ...emptyContract(), number: "Д-1", date: "2024-02-29", amount: 200000, paidAmount: 15500,
    currency: "BYN", fxUnits: 10, fxDate: "2025-01-01", fxRate: 32, fxSource: "Тест",
    fxDirection: "unitPerRub", startDate: "2024-03-01", endDate: "2026-03-01",
    subject: "Аудит", notes: "Сохранить", ourShareAmount: 50000, reviewAvailable: true,
    paymentStatus: "Частично оплачено", actsStatus: "Направлены", stage: "Исполняется", checkedAmount: true,
  };
  it("отсутствие значения не обнуляет поле и не сбрасывает проверку суммы", () => {
    const { apply, issues } = preview({
      amount: "", paid: "", ourShare: "", currency: "", fxDate: "", fxRate: "", fxUnits: "", fxSource: "",
      date: " ", start: "", end: "", period: "", subject: "", notes: "", stage: "", payment: "", acts: "",
      review: "", responsible: "Группа 2",
    }, "update");
    expect(issues).toEqual([]);
    expect(apply(previous)).toEqual({ ...previous, responsible: "Группа 2" });
  });
  it("меняет сумму при пустой дате и сохраняет действующую валюту", () => {
    const { apply, issues } = preview({ amount: "99 000,50", date: "", currency: "" }, "update");
    expect(issues).toEqual([]);
    expect(apply(previous)).toEqual({ ...previous, amount: 99000.5, checkedAmount: false });
  });
  it("не заменяет примечания служебным текстом периода и не дублирует его при повторе", () => {
    const { apply } = preview({ period: "с апрель 2025 г. / июнь 2025 г.", notes: "" }, "update");
    const next = apply(previous);
    expect(next.startDate).toBe("2025-04-01");
    expect(next.endDate).toBe("2025-06-01");
    expect(next.notes).toContain(previous.notes);
    expect(next.notes).toContain("июнь 2025");
    expect(apply(next)).toEqual(next);
  });
  it("отличает ноль от пустой ячейки, учитывает ручную правку", () => {
    const { apply } = preview({ paid: "0", ourShare: "0,00", date: "" }, "update", { date: "2024-03-02" });
    expect(apply(previous)).toEqual({ ...previous, paidAmount: 0, ourShareAmount: 0, date: "2024-03-02" });
  });
  it("не принимает текст за ноль и не подставляет дату из номера вместо неверной ячейки", () => {
    expect(importAmount("абв")).toBeNaN();
    expect(importAmount("0")).toBe(0);
    expect(importDate("31.02.2025", "Д-1 от 12.02.2025")).toBe("");
  });
});
