import { trackedOperation } from "../../lib/activity";
import { invoke } from "../../lib/networkDiagnostics";

export type SubmissionProgress = { stage: string; currentPage: number; totalPages: number };
export type SubmissionCommand = "inspectRebidWorkbook" | "generateRebidWorkbooks" | "checkSubmission" | "captureSubmission";

export function runSubmissionWorker<T>(label: string, operation: SubmissionCommand, config: Record<string, unknown>, jobId: string) {
  return trackedOperation(label, () => invoke<T>("scanner_run", {
    jobId, operation, config: { protocolVersion: 2, ...config },
  }));
}

export { priceMinor as parseSubmissionPrice } from "./invitationPrice";
