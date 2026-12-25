import { describe, expect, it, vi } from "vitest";
import { parseRegistryRequest, searchFromChat } from "../intelligence/chatToolBridge";
import { chatExcerpt, recordEntry, searchEntries, type SearchEntry, type SearchTool } from "./index";

vi.mock("../../lib/storage", () => ({ listRecords: vi.fn(), readDraft: vi.fn() }));

describe("explicit registry commands in chat", () => {
  it.each([
    ["У кого из сотрудников есть действующий сертификат CISA?", "staff", "active-certificate", "CISA"],
    ["Найди всех сотрудников с сертификатом CISA в нашей базе", "staff", "certificate", "CISA"],
    ["У кого в базе есть сертификат CISA?", "staff", "certificate", "CISA"],
    ["Какие специалисты имеют сертификат CISA?", "staff", "certificate", "CISA"],
    ["Найди сотрудника, у которого есть сертификат CISA", "staff", "certificate", "CISA"],
    ["Найди специалиста по фамилии Иванов", "staff", "all", "Иванов"],
    ["Найди специалиста с сертификатом ISO 27001", "staff", "certificate", "ISO 27001"],
    ["Покажи сотрудников с действующими сертификатами", "staff", "active-certificate", ""],
    ["Поищи в кадрах Петрова", "staff", "all", "Петрова"],
    ["Найди в базе сертификат CISSP", "staff", "certificate", "CISSP"],
    ["Покажи, пожалуйста, контрагента по ИНН 7701234567", "counterparties", "inn", "7701234567"],
    ["Найди в справочнике по ИНН 77 0123 4567", "counterparties", "inn", "7701234567"],
    ["Найди карточку компании ООО «Тест»", "counterparties", "all", "Тест"],
    ["Покажи реестр договоров Каскад", "contracts", "all", "Каскад"],
    ["Покажи опыт по договорам Каскад", "contracts", "all", "Каскад"],
    ["Покажи договор №А-27/2026", "contracts", "contract-number", "А-27/2026"],
    ["Найди в реестре договоров по номеру 0007", "contracts", "contract-number", "0007"],
    ["Найди договор А-100/25", "contracts", "contract-number", "А-100/25"],
    ["Найди по номеру договора №12345", "contracts", "contract-number", "12345"],
    ["Найди договор с ООО «Север»", "contracts", "all", "Север"],
    ["Пожалуйста, найди в базе ООО «Север»", "all", "all", "Север"],
    ["Покажи закупку №10001", "procurement", "all", "10001"],
    ["Найди коммерческое предложение для ПАО «Маяк»", "proposals", "all", "Маяк"],
    ["Поищи расчёт Москва", "calculator", "all", "Москва"],
  ])("%s", (message, tool, field, query) => {
    expect(parseRegistryRequest(message)).toEqual({ query, tool, field });
    expect(searchFromChat(message)).toBe(query);
  });

  it.each([
    "Сравни договор №123 и КП", "Создай КП в базе по тексту выше", "Не ищи в базе ничего",
    "Найди в ТЗ требования", "Найди сертификат CISA в документе", "Найди компанию в интернете",
    "Найди в тексте ИНН", "Найди договор в прикреплённом файле", "Найди ошибки в расчёте",
    "У кого есть вопросы?", "Найди сотрудника и напиши письмо", "Найди договор №123\n\nДоговоры · Договор №123",
    "Найди в реестре " + "А".repeat(300),
  ])("keeps other conversations in chat: %s", (text) => expect(parseRegistryRequest(text)).toBeUndefined());
});

const entry = (tool: SearchTool, payload: unknown, title = "Тест"): SearchEntry =>
  recordEntry({ id: "1", payload, title, createdAt: "", updatedAt: "", archived: false }, tool);
const search = (entries: SearchEntry[], message: string) => {
  const request = parseRegistryRequest(message)!;
  return searchEntries(entries, request.query, request.tool, false, request.field, "2026-03-05");
};

describe("selecting a matching, shareable excerpt", () => {
  it("uses a single certificate rather than skills, other documents or credentials from different certificates", () => {
    const cert = { category: "certificate", name: "CISA", type: "Сертификат", issuer: "ISACA", expiresDate: "2026-03-05" };
    const staff = (documents: unknown[]) => entry("staff", { documents, disclosureAllowed: true, skills: ["CISA"], notes: "Скрытая заметка" });
    const records = [
      staff([]), staff([{ ...cert, category: "other" }]), staff([{ ...cert, name: "CISAX" }]),
      staff([{ ...cert, expiresDate: "2026-03-04" }, { ...cert, name: "CISSP" }]),
      staff([{ ...cert, issuedDate: "2026-03-06", unlimited: true }]),
      staff([{ ...cert, expiresDate: "н/д", reportedValidity: "Да" }]),
      staff([cert]), staff([{ ...cert, unlimited: true, expiresDate: "" }]),
    ];
    const hits = search(records, "У кого есть действующий сертификат CISA?");
    expect(hits).toHaveLength(2);
    expect(chatExcerpt(hits[0])).toBe("Кадры · Тест\nСертификат · CISA · ISACA · до 05.03.2026");
    expect(hits[1].snippet).toContain("бессрочно");
    expect(search(records, "У кого есть сертификат CISA?")).toHaveLength(5);
    expect(search([staff([cert, { ...cert, name: "CISSP" }])], "Найди сертификат CISA CISSP")).toHaveLength(0);
  });

  it("requires a complete INN and ignores numbers found only in notes", () => {
    const companies = [
      entry("counterparties", { inn: "7701234567" }), entry("counterparties", { inn: "770123456789" }),
      entry("counterparties", { inn: "7701234500", notes: "7701234567" }),
    ];
    expect(search(companies, "Найди по ИНН 7701234567")).toHaveLength(1);
    expect(search(companies, "Найди по ИНН 770123456789")).toHaveLength(1);
    expect(search(companies, "Найди по ИНН 77012345")).toHaveLength(0);
  });

  it("matches the complete contract number and keeps local disclosure restrictions", () => {
    const allowed = { disclosureAllowed: true, discloseCustomer: true, discloseNumber: true, discloseAmount: true, discloseSubject: true };
    const records = [
      entry("contracts", { ...allowed, number: "№ А–27 / 01", notes: "Дополнительные данные" }),
      entry("contracts", { ...allowed, number: "А-27/01", discloseAmount: false }),
      entry("contracts", { ...allowed, number: "А-27/01", discloseAmount: "false" }),
      entry("contracts", { ...allowed, number: "А-27/011" }),
      entry("contracts", { ...allowed, number: "24", notes: "А-27/01" }),
      { ...entry("contracts", { ...allowed, number: "А-27/01" }), archived: true },
    ];
    const hits = search(records, "Найди договор №а-27/01");
    expect(hits.map(chatExcerpt)).toEqual(["Договоры · Тест\nДоговор № А–27 / 01", undefined, undefined]);
    expect(chatExcerpt({ ...hits[0], restricted: undefined })).toBeUndefined();
    const [staff] = search([entry("staff", { documents: [{ category: "certificate", name: "CISA" }] })], "Найди сертификат CISA");
    expect(staff.snippet).toContain("CISA");
    expect(chatExcerpt(staff)).toBeUndefined();
  });
});
