import { describe, expect, it, vi } from "vitest";
import { emptyCompany, type CompanyCard, type DecisionMaker } from "./companies";
import { companyExportSets, companySpreadsheet, exportCompanyFile, type CompanyColumn } from "./companyExport";
import expected from "./test98-company-rows.json";

// The same protocol payloads are passed through write_xlsx and read back with
// calamine in company_excel.rs. Changing a column or dropping a blank fails here.
const person = (id: string, phone = "", email = "", position = "", department = ""): DecisionMaker =>
  ({ id, fullName: "Тестова " + id + ".", phone, email, position, department, isPrimary: false, notes: "" });
const company = (id: number, label: string, ...decisionMakers: DecisionMaker[]): CompanyCard => ({
  ...emptyCompany("2026-01-01", String(id)), shortName: label, inn: String(id).padStart(10, "0"), decisionMakers,
});
const a = company(1, "Фирма А",
  person("А", "", "a@example.test", "Директор", "Отдел А"),
  person("Б", "+001", "", "Менеджер", "Отдел Б"));
const b = company(2, "Фирма Б", person("В", "000002", "", "Бухгалтер"),
  person("Г", "", "", "", "Отдел Г"), person("Д", "", "d@example.test"));
const c = company(3, "Фирма В");
const d = { ...company(4, "Фирма Г", person("Е", "+003"), person("Ж", "+004")), restrictedFields: ["contacts"] };
const forbidden = { ...company(5, "Нельзя выгружать", person("З", "+005")), exportForbidden: true };
const directory = [a, b, c, d, forbidden];
const columns: CompanyColumn[] = ["shortName", "inn", "makers", "phone", "email"];

describe("test.98 #17 · строки для проверки итогового XLSX в company_excel.rs", () => {
  it("выдаёт на запись контакты по одному человеку, сохраняя разрешения и пустые клетки", async () => {
    const write = vi.fn(async () => {});
    const selected = companyExportSets(directory, directory, new Set(), false).all;
    await exportCompanyFile({ selected, directory, columns, editor: true, choose: async () => "test.xlsx",
      fresh: async () => ({ companies: directory, editor: true }), write });
    expect(write).toHaveBeenCalledWith("test.xlsx", expected.contacts);
    expect(companySpreadsheet(directory, directory, columns, true)).toEqual(expected.contacts);
  });

  it("исключает персональные поля в просмотре и не разворачивает контакты без запроса", () => {
    const fields: CompanyColumn[] = ["phone", "inn", "email", "shortName", "makers", "contact"];
    expect(companySpreadsheet([b, a, c, d], directory, fields, false)).toEqual(expected.viewer);
    const shown = companyExportSets(directory, [c, forbidden, b], new Set(), false).filtered;
    expect(companySpreadsheet(shown, directory, ["shortName", "inn"], true)).toEqual(expected.companies);
  });

  it("останавливает запись после отзыва разрешения между выбором файла и выгрузкой", async () => {
    const write = vi.fn(async () => {});
    for (const updated of [
      { companies: directory, editor: false },
      { companies: [{ ...a, restrictedFields: ["email"] }], editor: true },
      { companies: [{ ...a, exportForbidden: true }], editor: true },
    ]) {
      await expect(exportCompanyFile({ selected: [a], directory, columns, editor: true,
        choose: async () => "test.xlsx", fresh: async () => updated, write })).rejects.toThrow();
    }
    expect(write).not.toHaveBeenCalled();
  });
});
