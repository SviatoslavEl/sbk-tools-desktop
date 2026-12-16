import { expect, it } from "vitest";
import { missingChatCitations } from "./chatCitations";

const sources = [
  { name: "[1] Описание.docx", locators: ["Абзац 15, Абзац 16"] },
  { name: "[2] Условия.doc", locators: ["Таблица, строка 14"] },
  { name: "[3] Файл.pdf", locators: ["Страница 7"] },
  { name: "[4] Расчёт.xlsx", locators: ["Лист ОНМЦК , A10:P10", "Лист ОНМЦК , A15:P15"] },
];
it("distinguishes a Word table row from a paragraph with the same number", () => {
  expect(missingChatCitations("[4, Лист ОНМЦК, строка 10], [4, Лист ОНМЦК, строка 15], [2, абзац 14]", sources))
    .toEqual(["[2, абзац 14]"]);
  expect(missingChatCitations("[1, абзац 16] [2, Таблица, строка 14] [3, стр. 7] [4, строка 15]", sources)).toEqual([]);
});
it("flags a wrong sheet, file or whole number once and ignores free prose", () => {
  expect(missingChatCitations("[4, Лист Иное, строка 15] [9, Страница 7] [1, абзац 1] [1, абзац 1] по [2]", sources))
    .toEqual(["[4, Лист Иное, строка 15]", "[9, Страница 7]", "[1, абзац 1]"]);
});
