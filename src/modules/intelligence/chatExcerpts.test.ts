import { describe, expect, it } from "vitest";
import type { ChatDocument } from "./chatDocuments";
import { excerptBudget, selectChatExcerpts } from "./chatExcerpts";

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function document(fileName: string, fragments: NonNullable<ChatDocument["fragments"]>): ChatDocument {
  return {
    fileName,
    inputPath: `/Users/private/Documents/${fileName}`,
    sha256: "f".repeat(64),
    extractedText: fragments.map(fragment => fragment.text).join("\n"),
    fragments,
    warnings: ["Локальная диагностика /Users/private/Documents"],
  };
}

function largeFile(name: string, fact: string) {
  const filler = Array.from({ length: 100 }, (_, i) => ({
    locator: `Страница ${i + 1}`,
    text: `Раздел ${i + 1}. ` + "Общие условия и порядок взаимодействия сторон. ".repeat(5),
  }));
  return document(name, [...filler, { locator: "Страница 101", text: fact }]);
}

describe("chat excerpts from selected documents", () => {
  it("finds separate price, submission, delivery and customer facts at the end of four large files", () => {
    const facts = [
      "НМЦК — 12 345 678,90 руб.",
      "Дата окончания подачи заявок — 30.12.2026 в 10:00 МСК.",
      "Срок поставки составляет 45 календарных дней.",
      "Заказчик ООО «Тестовые системы».",
    ];
    const docs = ["Цена.xlsx", "Извещение.pdf", "Условия.doc", "Договор.docx"].map((name, i) => largeFile(name, facts[i]));
    expect(jsonBytes(docs.map(doc => doc.extractedText))).toBeGreaterThan(175_000);
    const selection = selectChatExcerpts("Укажи НМЦК, срок подачи заявок, срок поставки и заказчика", docs);
    expect(selection.prompts).toHaveLength(4);
    expect(selection.sources).toHaveLength(4);
    docs.forEach((doc, i) => {
      const expectedName = `[${i + 1}] ${doc.fileName}`;
      expect(selection.prompts[i].name).toBe(expectedName);
      expect(selection.prompts[i].text).toContain(`Страница 101 — ${facts[i]}`);
      expect(selection.sources[i].name).toBe(expectedName);
      expect(selection.sources[i].locators).toContain("Страница 101");
    });
    expect(excerptBudget).toBe(16_000);
    expect(jsonBytes(selection.prompts)).toBeLessThanOrEqual(16_000);
    expect(JSON.stringify(selection)).not.toContain("/Users/private/");
  });

  it("uses a smaller selection for an explicit single fact, keeping all files and the price", () => {
    const docs = ["one", "two", "three", "four"].map(name => largeFile(name, "НМЦК 100 000 рублей"));
    const quick = selectChatExcerpts("Укажи только НМЦК до копеек и ссылку на строку расчёта", docs);
    expect(jsonBytes(quick.prompts)).toBeLessThan(8000);
    expect(quick.prompts).toHaveLength(4);
    expect(quick.prompts.every(p => p.text.includes("100 000 рублей"))).toBe(true);
    expect(selectChatExcerpts("Укажи только НМЦК и срок поставки", docs).budget).toBe(16000);
    expect(selectChatExcerpts("Укажи только НМЦК до копеек и ссылку на строку расчёта", docs, quick.budget)).toEqual(quick);
  });

  it("counts escape sequences and UTF-8 bytes in the actual JSON of the prompts", () => {
    const docs = Array.from({ length: 4 }, (_, i) => document(`Форма "${i + 1}".docx`, Array.from({ length: 60 }, (_, j) => ({
      locator: `Пункт ${j + 1}`,
      text: `Строка ${j + 1}. ` + '«Цена»\t"₽"\n\\😃'.repeat(35),
    }))));
    const { prompts } = selectChatExcerpts("Цена", docs);
    expect(prompts.every(entry => entry.text.length > 0)).toBe(true);
    expect(jsonBytes(prompts)).toBeLessThanOrEqual(16_000);
  });

  it("retains both participant categories when a Word heading wraps at a paragraph boundary", () => {
    const split = document("Документы.doc", [
      { locator: "Абзац 15", text: "(только для субъектов малого предпринимательства, социально ориентированных" },
      { locator: "Абзац 16", text: "некоммерческих организаций)" },
      ...largeFile("Извещение.pdf", "Участник закупки").fragments || [],
    ]);
    const result = selectChatExcerpts("Ограничение для участников", [split]);
    expect(result.prompts[0].text).toContain("социально ориентированных некоммерческих организаций)");
    expect(result.sources[0].locators).toContain("Абзац 15, Абзац 16");
  });

  it("excludes hidden worksheets, including their locators and the aggregate text, from all output", () => {
    const doc = document("Расчёт.xlsx", [
      { locator: "Предложение!A1", text: "НМЦК 100 000 руб.", sheetState: "visible", includedByUser: false },
      { locator: "Расходы!B1", text: "НМЦК 66 666 руб.", sheetState: "hidden", includedByUser: false },
      { locator: "Архив!C1", text: "НМЦК 77 777 руб.", sheetState: "veryHidden" },
    ]);
    doc.inputPath = "C:\\private\\Расчёт.xlsx";
    const selection = selectChatExcerpts("Найди НМЦК", [doc]);
    expect(selection.prompts[0].text).toContain("100 000 руб.");
    expect(selection.sources[0].locators).toEqual(["Предложение!A1"]);
    expect(JSON.stringify(selection)).not.toMatch(/Расходы|Архив|66 666|77 777|private/);
  });

  it("does not silently skip a file containing only excluded rows or substitute its aggregate text", () => {
    const hidden = document("Скрытые.xlsx", [{ locator: "Смета!B2", text: "НМЦК 888", sheetState: "hidden" }]);
    expect(() => selectChatExcerpts("Сумма", [largeFile("Извещение.pdf", "НМЦК 111"), hidden])).toThrow(/все файлы/u);
  });

  it("keeps a price crossing window boundaries and whole Unicode code points in a long paragraph", () => {
    const text = "Я" + "📄".repeat(300) + " НМЦК 9 876 543 руб. " + "🌍".repeat(12_000);
    const { prompts } = selectChatExcerpts("НМЦК", [document("Объявление.pdf", [{ locator: "Страница 7", text }])]);
    expect(prompts[0].text).toContain("НМЦК 9 876 543 руб.");
    expect(prompts[0].text).not.toMatch(/[\uD800-\uDFFF\uFFFD]/u);
    expect(jsonBytes(prompts)).toBeLessThanOrEqual(16_000);
  });

  it("finds a deadline in a document without fragment metadata while other files have locators", () => {
    const plain = document("Приложение.doc", []);
    plain.fragments = undefined;
    plain.extractedText = "Описание условий. ".repeat(6000) + "Срок исполнения составляет 73 дня.";
    const selection = selectChatExcerpts("НМЦК и срок исполнения", [largeFile("Извещение.pdf", "НМЦК 61 200 руб."), plain]);
    expect(selection.prompts[0].text).toContain("НМЦК 61 200 руб.");
    expect(selection.prompts[1].text).toContain("Срок исполнения составляет 73 дня.");
    expect(selection.sources[1].locators).toEqual(["Текст"]);
    expect(jsonBytes(selection.prompts)).toBeLessThanOrEqual(16_000);
  });

  it("does not split a surrogate pair when shortening a long fragment locator", () => {
    const locator = "Я".repeat(129) + "📄 17";
    const { prompts, sources } = selectChatExcerpts("Цена", [document("Форма.pdf", [{ locator, text: "Цена 500 руб." }])]);
    expect(prompts[0].text).not.toMatch(/[\uD800-\uDFFF\uFFFD]/u);
    expect(sources[0].locators[0]).not.toMatch(/[\uD800-\uDFFF\uFFFD]/u);
  });
});
