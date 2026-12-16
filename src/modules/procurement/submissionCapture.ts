import { recordSentPackage } from "./documentComparison";
import type { DocumentTextFragment, ProcurementData, ProcurementDocumentVersion, SubmissionOrigin } from "./types";

export type CheckedSubmissionDocument = { name: string; sha256: string };
export type CapturedSubmissionDocument = {
  fileName: string; packagePath: string; mimeType: string; sizeBytes: number; sha256: string; relativePath: string;
  extractedText: string; fragments: DocumentTextFragment[]; warnings: string[]; extractionEngineVersion: string;
};
export type SubmissionCapture = {
  sentDate: string; checkedAt: string; findingsCount: number;
  selected: CheckedSubmissionDocument[];
  files: CapturedSubmissionDocument[];
};

export function wasSubmissionCaptured(
  item: ProcurementData, sentDate: string, selected: CheckedSubmissionDocument[],
): boolean {
  return (item.sentPackages ?? []).some((entry) => entry.sentDate === sentDate &&
    entry.origin?.files.length === selected.length && entry.origin.files.every((file, index) =>
      file.packagePath === selected[index].name && file.sha256 === selected[index].sha256));
}

export function attachCapturedSubmission(item: ProcurementData, capture: SubmissionCapture): ProcurementData {
  const { sentDate, checkedAt, findingsCount, selected, files } = capture;
  if (!files.length || files.length > 2 || selected.length !== files.length || files.some((file, index) =>
    file.packagePath !== selected[index].name || file.sha256 !== selected[index].sha256 || !file.relativePath)) {
    throw new Error("Копии документов не совпали с проверенным комплектом.");
  }
  if (wasSubmissionCaptured(item, sentDate, selected)) throw new Error("Эти документы с этой датой уже зафиксированы в карточке.");
  const versions: ProcurementDocumentVersion[] = files.map((file) => ({
    documentId: crypto.randomUUID(), versionId: crypto.randomUUID(), fileName: file.fileName,
    mimeType: file.mimeType, sizeBytes: file.sizeBytes, sha256: file.sha256, source: "Отправленный комплект",
    relativePath: file.relativePath, addedAt: new Date().toISOString(), extractionEngineVersion: file.extractionEngineVersion,
    processingStatus: file.warnings.length ? "С предупреждениями" : "Обработан",
    warnings: file.warnings, extractedText: file.extractedText, fragments: file.fragments,
  }));
  const withVersions = { ...item, documentVersions: [...item.documentVersions, ...versions] };
  const record = recordSentPackage(withVersions, versions[0].versionId, versions[1]?.versionId ?? "", sentDate);
  const origin: SubmissionOrigin = {
    checkedAt, findingsCount,
    files: files.map(({ packagePath, sha256 }, index) => ({ packagePath, sha256, role: index === 0 ? "proposal" : "technical" })),
  };
  return { ...withVersions, sentPackages: [...(item.sentPackages ?? []), { ...record, origin }] };
}
