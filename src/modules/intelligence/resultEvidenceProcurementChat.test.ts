import { describe, expect, it } from "vitest";
import { auditIntelligenceResult, getBlockingEvidenceFindings } from "./resultEvidence";
import type { IntelligenceItem, IntelligenceSource } from "./workbenchTypes";

const name = "Закупка № 862", customer = "ООО «Тест СБК»";
const title = "Подготовь карточку закупки № 862.";
const buyer = "Заказчик ООО «Тест СБК».";
const request = `${title} ${buyer} Предмет — поставка 12 стульев. НМЦК 48 000 рублей. Срок подачи заявок до 25.12.2026 10:00 МСК.`;
const card = (fields: IntelligenceItem["fields"]): IntelligenceItem => ({ id: "p", title: name, destination: "procurement", fields, selectedFields: Object.keys(fields), sourceIds: ["s"] });
const source = (text: string): IntelligenceSource => ({ id: "s", name: "Сообщение", text });

describe("explicit procurement identifiers and party labels in a single chat message", () => {
  it("accepts the grammatical case of the purchase number and the exact customer in their own sentences", () => {
    const item = card({ name, customer, subject: "поставка 12 стульев", nmc: 48000, submissionDeadline: "2026-12-25", notes: "Срок подачи заявок до 25.12.2026 10:00 МСК." });
    item.evidence = [{ field: "name", sourceId: "s", quote: title }, { field: "customer", sourceId: "s", quote: buyer }];
    const report = auditIntelligenceResult([item], [source(request)]);
    expect(getBlockingEvidenceFindings(report, item)).toEqual([]);
    expect(report.fields.filter((entry) => entry.field === "name" || entry.field === "customer").map((entry) => entry.status)).toEqual(["confirmed", "confirmed"]);
  });
  it("uses each exact sentence in its own chat fragment and retains the fragment identifiers", () => {
    const item = card({ name, customer });
    item.evidence = [{ field: "name", sourceId: "s", fragmentId: "message-1", quote: title }, { field: "customer", sourceId: "s", fragmentId: "message-1-2", quote: buyer }];
    const input = { ...source(request), fragments: [
      { id: "message-1", locator: "Сообщение 1", text: title },
      { id: "message-1-2", locator: "Сообщение 1, предложение 2", text: buyer },
    ] };
    const report = auditIntelligenceResult([item], [input]);
    expect(getBlockingEvidenceFindings(report, item)).toEqual([]);
    expect(report.fields.map((entry) => entry.evidence[0].fragmentId)).toEqual(["message-1", "message-1-2"]);
    item.evidence[0].fragmentId = "message-1-2";
    expect(auditIntelligenceResult([item], [input]).findings.map((entry) => entry.code)).toContain("invalid-evidence-quote");
  });
  it.each(["Подготовь карточку договора № 862.", "Подготовь карточку закупки № 8621.", "Подготовь карточку закупки № 862-А.", "Закупка № 862.1.", "Закупка № 862/7.", "Подготовь карточку закупки № 0862.", title + " Закупка № 863."])("does not validate another identifier or conflicting cards in %s", (text) => {
    const item = card({ name });
    item.evidence = [{ field: "name", sourceId: "s", quote: text }];
    const report = auditIntelligenceResult([item], [source(text)]);
    expect(report.fields[0].status).not.toBe("confirmed");
    expect(getBlockingEvidenceFindings(report, item).length).toBeGreaterThan(0);
  });
  it.each(["Поставщик ООО «Тест СБК».", "Заказчик ООО «Клиент». Исполнитель ООО «Тест СБК».", "Заказчик ООО «Тест СБК». Поставщик ООО «Тест СБК».", "Заказчик ООО «Тест СБК». Заказчик: АО «Иной».", "Не заказчик ООО «Тест СБК».", "Заказчик ООО «Тест СБК» или АО «Иной»."])("requires an unambiguous exact buyer in %s", (text) => {
    expect(auditIntelligenceResult([card({ customer })], [source(text)]).fields[0].status).not.toBe("confirmed");
  });
  it("retains the invalid quote check and excludes hidden fragments", () => {
    const item = card({ name, customer });
    item.evidence = [{ field: "name", sourceId: "s", quote: "Карточка закупки № 862." }];
    expect(auditIntelligenceResult([item], [source(request)]).findings.map((entry) => entry.code)).toContain("invalid-evidence-quote");
    const hidden = { ...source(request), fragments: [{ id: "hidden", locator: "Строка 1", sheetState: "hidden" as const, text: request }] };
    expect(auditIntelligenceResult([item], [hidden]).fields.every((entry) => entry.status !== "confirmed")).toBe(true);
  });
});
