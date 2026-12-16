import { describe, expect, it } from "vitest";
import { attachCapturedSubmission, wasSubmissionCaptured, type SubmissionCapture } from "./submissionCapture";
import { emptyProcurement } from "./types";

const capture: SubmissionCapture = {
  sentDate: "2026-11-23", checkedAt: "2026-11-23T08:00:00Z", findingsCount: 2,
  selected: [{ name: "Документы/КП.pdf", sha256: "a".repeat(64) }, { name: "ТП.docx", sha256: "f".repeat(64) }],
  files: [
    { fileName: "КП.pdf", packagePath: "Документы/КП.pdf", mimeType: "application/pdf", sizeBytes: 600, sha256: "a".repeat(64),
      relativePath: "attachment-staging/procurement/record/КП.pdf", extractedText: "Отправленное предложение", fragments: [],
      warnings: [], extractionEngineVersion: "test" },
    { fileName: "ТП.docx", packagePath: "ТП.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 1200, sha256: "f".repeat(64), relativePath: "attachment-staging/procurement/record/ТП.docx", extractedText: "",
      fragments: [], warnings: ["Требуется сверка"], extractionEngineVersion: "test" },
  ],
};

describe("recording the checked submission", () => {
  it("binds the exact copies to the send date and freezes the check results", () => {
    const item = emptyProcurement();
    const result = attachCapturedSubmission(item, capture);
    const entry = result.sentPackages![0];
    expect(entry.proposalVersionId).toBe(result.documentVersions[0].versionId);
    expect(entry.technicalVersionId).toBe(result.documentVersions[1].versionId);
    expect(entry.origin).toEqual({
      checkedAt: capture.checkedAt, findingsCount: 2,
      files: [{ role: "proposal", packagePath: capture.selected[0].name, sha256: capture.selected[0].sha256 },
        { role: "technical", packagePath: capture.selected[1].name, sha256: capture.selected[1].sha256 }],
    });
    expect(result.documentVersions[1].processingStatus).toBe("С предупреждениями");
    expect(wasSubmissionCaptured(result, capture.sentDate, capture.selected)).toBe(true);
    expect(() => attachCapturedSubmission(result, capture)).toThrow(/уже зафиксированы/);
    expect(item.documentVersions).toEqual([]);
  });

  it("does not accept a different digest, role order or file path", () => {
    for (const files of [
      [...capture.files].reverse(),
      [{ ...capture.files[0], sha256: "0".repeat(64) }, capture.files[1]],
      [{ ...capture.files[0], relativePath: "" }, capture.files[1]],
    ]) expect(() => attachCapturedSubmission(emptyProcurement(), { ...capture, files })).toThrow(/не совпали/);
  });
});
