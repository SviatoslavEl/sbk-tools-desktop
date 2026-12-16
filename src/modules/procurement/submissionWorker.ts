import { trackedOperation } from "../../lib/activity";
import { invoke } from "../../lib/networkDiagnostics";

export type SubmissionProgress = { stage: string; currentPage: number; totalPages: number };
export type SubmissionCommand = "inspectRebidWorkbook" | "generateRebidWorkbooks" | "checkSubmission" | "captureSubmission";

export function runSubmissionWorker<T>(label: string, operation: SubmissionCommand, config: Record<string, unknown>, jobId: string) {
  return trackedOperation(label, () => invoke<T>("scanner_run", {
    jobId, operation, config: { protocolVersion: 2, ...config },
  }));
}

export function parseSubmissionPrice(value: string): number | undefined {
  const compact = value.trim().replace(/[ \u00a0\u202f]/gu, "");
  const match = /^(\d{1,13})(?:[.,](\d{1,2}))?$/u.exec(compact);
  if (!match) return undefined;
  const minor = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return minor > 0 && minor < 1e15 ? minor : undefined;
}
