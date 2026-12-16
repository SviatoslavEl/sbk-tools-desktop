import { describe, expect, it } from "vitest";
import { affectedProcurementWork, compareProcurementDocuments, recordSentPackage } from "./documentComparison";
import { emptyProcurement, emptyRequirement, type ProcurementDocumentVersion } from "./types";

const file = (versionId: string, texts: string[], locator = "Страница 1"): ProcurementDocumentVersion => ({
  versionId, documentId: versionId, sha256: versionId, fileName: `${versionId}.pdf`, relativePath: `attachments/procurement/${versionId}.pdf`,
  processingStatus: "Обработан", source: "Тест", addedAt: "2026-11-22T10:00:00Z", extractedText: texts.join("\n"),
  fragments: texts.map((text, index) => ({ id: `p${index}`, text, locator })),
  mimeType: "application/pdf", warnings: [], extractionEngineVersion: "test", sizeBytes: 100,
});
describe("procurement document comparison", () => {
  it("pairs a changed deferral, locates its sources and identifies existing work for review", () => {
    const old = file("ТЗ-1", ["5.1. Оплата производится в течение 30 календарных дней с даты приёмки.", "4.1. Стоимость составляет 1 220 000,00 ₽."]);
    const next = file("ТЗ-2", ["3. Стоимость составляет 1220000.00 ₽.", "6.1. Оплата производится в течение 60 календарных дней с даты приёмки."], "Страница 3");
    const report = compareProcurementDocuments([old], next, "revision");
    expect(report.total).toBe(1);
    expect(report.changes[0]).toMatchObject({
      kind: "modified", topic: "payment",
      before: { versionId: old.versionId, locator: "Страница 1", text: expect.stringContaining("30 календарных") },
      after: { versionId: next.versionId, locator: "Страница 3", text: expect.stringContaining("60 календарных") },
    });
    const item = emptyProcurement();
    item.requirements = [{ ...emptyRequirement(), text: "Отсрочка оплаты", evidenceLinks: [{
      id: "ref", kind: "Документ", versionId: old.versionId, capturedAt: "", capturedBy: "", stale: true,
    }] }];
    expect(affectedProcurementWork(item, report, [old.versionId]).map(({ section }) => section))
      .toEqual(["s2:requirements", "s2:finance", "s2:application"]);
  });

  it("compares wording with the recorded version even after a new КП is added, and pairs differently worded retests", () => {
    const sent = file("КП, отправленная редакция", ["В цену включён один ретест."]);
    const technical = file("ТП, отправленная редакция", ["Специалист предъявляет действующий сертификат CISA."]);
    const updated = file("КП, новая редакция", ["Проект предусматривает два ретеста."]);
    const draft = file("Проект договора", ["Проект предусматривает два ретеста.", "Исполнитель обязан уплатить неустойку за нарушение срока."]);
    const item = { ...emptyProcurement(), documentVersions: [sent, technical, updated, draft] };
    const recorded = recordSentPackage(item, sent.versionId, technical.versionId, "2026-11-22");
    expect(() => recordSentPackage({ ...item, sentPackages: [recorded] }, sent.versionId, technical.versionId, "2026-11-22")).toThrow(/уже зафиксирован/);
    expect(() => recordSentPackage(item, sent.versionId, sent.versionId, "2026-11-22")).toThrow(/разные файлы/);
    expect(() => recordSentPackage(item, sent.versionId, technical.versionId, "2026-02-30")).toThrow(/дату отправки/);
    const baseline = item.documentVersions.filter(({ versionId }) => [recorded.proposalVersionId, recorded.technicalVersionId].includes(versionId));
    const report = compareProcurementDocuments(baseline, draft, "contract");
    expect(report.changes).toEqual([
      expect.objectContaining({ kind: "modified", topic: "scope", before: expect.objectContaining({ versionId: sent.versionId }) }),
      expect.objectContaining({ kind: "added", topic: "liability" }),
    ]);
  });

  it("keeps leading quantities and missing text visible as unassessed", () => {
    const old = file("КП", ["1 ретест включён в цену предложения."]);
    const next = file("Договор", ["2 ретеста включены в цену предложения."]);
    expect(compareProcurementDocuments([old], next, "contract").changes).toHaveLength(1);
    const empty = file("Скан", []);
    expect(compareProcurementDocuments([old], empty, "revision")).toMatchObject({
      compared: 0, total: 0, coverageNotes: [expect.stringContaining("OCR")],
    });
  });

  it("avoids pairing equally plausible paragraphs", () => {
    const before = file("ТЗ-1", ["Отсрочка оплаты по основному объёму работ составляет 10 дней.", "Отсрочка оплаты по основному объёму работ составляет 20 дней."]);
    const after = file("ТЗ-2", ["Отсрочка оплаты по основному объёму работ составляет 30 дней."]);
    const report = compareProcurementDocuments([before], after, "revision");
    expect(report.changes.map(({ kind }) => kind)).toEqual(["added", "removed", "removed"]);
  });
});
