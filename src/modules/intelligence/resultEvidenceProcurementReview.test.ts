import { describe, expect, it } from "vitest";
import { auditIntelligenceResult, getBlockingEvidenceFindings } from "./resultEvidence";
import { completeIntelligenceConditions } from "./automaticConditions";
import type { IntelligenceItem, IntelligenceSource } from "./workbenchTypes";

const source = (text: string, id = "qa"): IntelligenceSource => ({ id, name: `Источник ${id}`, text });
const card = (fields: IntelligenceItem["fields"], sourceIds = ["qa"]): IntelligenceItem => ({
  id: "card", title: "Техническое сопровождение", destination: "procurement", fields, sourceIds, selectedFields: Object.keys(fields),
});
const deadline = "Срок подачи заявок: 18.05.2034 11:20 МСК";
const pages = (...lines: string[]): IntelligenceSource => ({ ...source(""), fragments: lines.map((text, index) => ({ id: `page-${index + 1}`, locator: `Страница ${index + 1}`, text })) });

describe("procurement review of repeated and conflicting evidence", () => {
  it("keeps all page references but asks once about the exact same submission time", () => {
    const item = card({ submissionDeadline: "2034-05-18" });
    const report = auditIntelligenceResult([item], [pages(deadline, deadline, deadline)]);
    const times = report.coverage.filter((check) => check.category === "deadline-time");
    expect(times).toHaveLength(1);
    const blocking = getBlockingEvidenceFindings(report, item);
    expect(blocking).toHaveLength(1);
    expect(blocking[0].evidence.map((entry) => entry.locator)).toEqual(["Страница 1", "Страница 2", "Страница 3"]);
    expect(getBlockingEvidenceFindings(report, item, [blocking[0].id])).toEqual([]);
  });

  it("preserves distinct times, scopes and zones even when the day is identical", () => {
    const report = auditIntelligenceResult([card({ submissionDeadline: "2034-05-18" })], [pages(
      deadline, deadline.replace("11:20", "12:20"), deadline.replace("МСК", "UTC"), `Для нерезидентов. ${deadline}`,
    )]);
    const times = report.coverage.filter((check) => check.category === "deadline-time");
    expect(times).toHaveLength(4);
    expect(new Set(times.map((entry) => entry.id)).size).toBe(4);
    expect(report.findings.filter((entry) => entry.code === "missing-deadline-time")).toHaveLength(4);
  });

  it("blocks a model-picked date if two selected sources disagree even without times", () => {
    const item = card({ submissionDeadline: "2034-05-18" }, ["qa", "revision"]);
    const documents = [source("Срок подачи заявок: 18.05.2034"), source("Окончание приема заявок: 21.05.2034", "revision")];
    const report = auditIntelligenceResult([item], documents);
    expect(report.fields[0].status).toBe("conflict");
    expect(getBlockingEvidenceFindings(report, item)).toHaveLength(1);
    expect(report.fields[0].evidence.map((entry) => entry.sourceId)).toEqual(["qa", "revision"]);
    expect(auditIntelligenceResult([card(item.fields)], documents).fields[0].status).toBe("confirmed");
    expect(auditIntelligenceResult([item], [documents[0], source("Подведение итогов: 21.05.2034", "revision")]).fields[0].status).toBe("confirmed");
  });

  it.each(["тыс. рублей", "млн рублей", "копеек", "рублей / месяц", "рублей в год", "AUD"])("does not promote a printed number in %s to a whole ruble total", (units) => {
    for (const text of [`НМЦ договора: 1250 ${units}`, `НМЦ договора, ${units}\n1250`]) {
      const report = auditIntelligenceResult([card({ nmc: 1250 })], [source(text)]);
      expect(report.fields[0].status, text).not.toBe("confirmed");
      expect(report.coverage.filter((check) => check.category === "price"), text).toEqual([]);
    }
  });

  it("replaces a generic unsupported-price warning with the actual mismatch but retains a false citation", () => {
    const item = card({ nmc: 1200 });
    item.evidence = [{ field: "nmc", sourceId: "qa", quote: "НМЦ: 1200 рублей." }];
    const report = auditIntelligenceResult([item], [source("НМЦ: 1250 рублей.")]);
    const blocking = getBlockingEvidenceFindings(report, item);
    expect(blocking.map((entry) => entry.code).sort()).toEqual(["invalid-evidence-quote", "missing-price"]);
    expect(blocking.find((entry) => entry.code === "missing-price")?.evidence[0].quote).toBe("НМЦ: 1250 рублей.");
  });

  it("keeps the same clock time separate under different lot headings", () => {
    const document = pages("Лот № 1", deadline, "Лот № 2", deadline);
    const report = auditIntelligenceResult([card({ submissionDeadline: "2034-05-18" })], [document]);
    expect(report.coverage.filter((check) => check.category === "deadline-time")).toHaveLength(2);
  });

  it("does not mark either of two distinct exact NMC prices as confirmed and asks just once", () => {
    const item = card({ nmc: 1250000.12 }, ["qa", "revision"]);
    const documents = [source("НМЦ договора: 1 250 000,12 руб."), source("НМЦ договора: 1 250 000,13 руб.", "revision")];
    const report = auditIntelligenceResult([item], documents);
    expect(report.fields[0].status).toBe("conflict");
    const blocking = getBlockingEvidenceFindings(report, item);
    expect(blocking).toHaveLength(1);
    expect(new Set(blocking[0].evidence.map((entry) => entry.sourceId))).toEqual(new Set(["qa", "revision"]));
    expect(auditIntelligenceResult([item], [documents[0], source("НМЦ договора: 1250000 руб. 12 коп.", "revision")]).fields[0].status).toBe("confirmed");
  });
});

describe("procurement conditions carry their complete context", () => {
  it.each(["table-row", "table-1-row", "sheet-1-row"])("does not use a component index or specification as quantity in %s", (prefix) => {
    const row = "2\tСервер\t2 процессора\t2";
    const document: IntelligenceSource = { ...source(""), fragments: ["№\tНаименование оборудования\tХарактеристика\tКоличество", row].map((text, index) => ({ id: `${prefix}-${index + 1}`, text, locator: `Строка ${index + 1}` })) };
    const wrong = auditIntelligenceResult([card({ requirements: ["2\tСервер\t2 процессора\t1"] })], [document]);
    expect(wrong.coverage.find((check) => check.category === "quantity")?.status).toBe("missing");
    const right = completeIntelligenceConditions([card({})], [document], { includeOperational: true });
    expect(right.items[0].fields.requirements).toEqual([row]);
    expect(auditIntelligenceResult(right.items, [document]).coverage.find((check) => check.category === "quantity")?.status).toBe("covered");
  });

  it("keeps a plain quantity column separate from delivery prices, row gaps or hidden headings", () => {
    const row = "1\tМонитор\t10";
    const document: IntelligenceSource = { ...source(""), fragments: [
      { id: "table-row-1", locator: "Строка 1", text: "№\tНаименование\tКоличество" },
      { id: "table-row-2", locator: "Строка 2", text: row },
    ] };
    const check = () => auditIntelligenceResult([card({})], [document]).coverage.find((entry) => entry.category === "quantity");
    expect(check()?.status).toBe("missing");
    document.fragments![0].sheetState = "hidden"; expect(check()).toBeUndefined();
    document.fragments![0].sheetState = "visible";
    document.fragments![1].id = "table-row-3"; expect(check()).toBeUndefined();
    document.fragments![1].id = "table-row-2";
    document.fragments![0].text = "№\tНаименование\tКоличество\tЦена";
    document.fragments![1].text = row + "\t1000"; expect(check()).toBeUndefined();
  });

  it("does not let a certificate name swallow another mandatory document on the same line", () => {
    const quote = "Участник должен предоставить сертификат CISA и доверенность представителя.";
    const report = auditIntelligenceResult([card({ requirements: ["сертификат CISA"] })], [source(quote)]);
    expect(report.coverage.find((check) => check.category === "document")?.status).toBe("missing");
    const fixed = completeIntelligenceConditions([card({})], [source(quote)]);
    expect(fixed.items[0].fields.requirements).toEqual([quote]);
    expect(getBlockingEvidenceFindings(auditIntelligenceResult(fixed.items, [source(quote)]), fixed.items[0])).toEqual([]);
  });
});
