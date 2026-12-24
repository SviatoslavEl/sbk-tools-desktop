import { getWorkspaceInfo, listRecords, readContractWorkspace, readDraft, saveDraft } from "../../lib/storage";
import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";
import type { ContractData } from "../contracts/types";
import type { CompanyDirectoryData } from "../contracts/companies";
import type { StaffData } from "../staff/types";
import type { ProcurementData } from "../procurement/types";
import {
  analyseQuality,
  applyDecision,
  type Finding,
  type Decision,
  type QualityInput,
  type ReviewLedger,
} from "./qualityReview";

const draftKey = "quality-decisions-v1";
export interface QualityReport {
  checkedAt: number;
  findings: Finding[];
  ledger: ReviewLedger;
  records: number;
  paths: number;
  filesChecked: boolean;
}

export function todayLocal(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join(
    "-",
  );
}
type Progress = (stage: string) => void;

function verifyRun(signal: AbortSignal) {
  if (signal.aborted) throw new Error("Проверка отменена.");
  if (networkAccessIsPaused()) throw new Error("Доступ к рабочей папке приостановлен.");
}

export async function inspectQuality(root: string, signal: AbortSignal, progress: Progress): Promise<QualityReport> {
  verifyRun(signal);
  progress("Читаем договоры и справочник компаний…");
  const { records: contracts, directory } = await readContractWorkspace<ContractData, CompanyDirectoryData>();
  const companies = (directory?.companies ?? []).filter((c) => !c.archived && !c.accessDenied);
  verifyRun(signal);
  progress("Проверяем сведения о сотрудниках…");
  const staff = await listRecords<StaffData>("staff");
  verifyRun(signal);
  progress("Сопоставляем источники и закупки…");
  const procurements = await listRecords<ProcurementData>("procurement");
  verifyRun(signal);
  const ledger = (await readDraft<ReviewLedger>("settings", draftKey)) ?? {};
  if (typeof ledger !== "object" || Array.isArray(ledger))
    throw new Error("Не удалось прочитать решения по проверке. Проверьте копию настроек.");
  const sizes: QualityInput["sizes"] = new Map();
  const sources = { contracts, companies, staff, procurements, sizes };
  const paths = [
    ...new Set(
      [
        ...contracts.flatMap((r) => r.payload.documents ?? []),
        ...staff.flatMap((r) => r.payload.documents ?? []),
        ...companies.flatMap((c) => (c.restrictedFields?.includes("documents") ? [] : (c.documents ?? []))),
        ...procurements.flatMap((r) => r.payload.documentVersions ?? []),
      ].flatMap((d) => (d.relativePath ? [d.relativePath] : [])),
    ),
  ];
  const filesChecked = "__TAURI_INTERNALS__" in window;
  if (filesChecked) {
    for (let i = 0; i < paths.length; i += 48) {
      verifyRun(signal);
      progress(`Проверяем вложения · ${i} из ${paths.length}`);
      const batch = paths.slice(i, i + 48);
      const result = await invoke<(number | null)[]>("quality_attachment_sizes", {
        paths: batch.map((p) => p.replace(/\\/g, "/")),
      });
      if (result.length !== batch.length) throw new Error("Получен неполный ответ при проверке вложений.");
      batch.forEach((p, index) => sizes.set(p, result[index]));
    }
  }
  verifyRun(signal);
  const current = await getWorkspaceInfo();
  if (current.root !== root) throw new Error("Рабочая папка изменилась. Выполните проверку заново.");
  verifyRun(signal);
  return {
    checkedAt: Date.now(),
    findings: analyseQuality(sources),
    ledger,
    paths: paths.length,
    filesChecked,
    records: contracts.length + companies.length + staff.length + procurements.length,
  };
}

export async function storeQualityDecision(
  root: string,
  previous: ReviewLedger,
  issue: Finding,
  decision: Decision | null,
  signal: AbortSignal,
  progress: Progress,
) {
  verifyRun(signal);
  const start = await getWorkspaceInfo();
  if (start.root !== root || !start.editor) throw new Error("Решения может сохранять только редактор текущей базы.");
  if (decision) applyDecision(previous, issue, decision, todayLocal());
  const report = await inspectQuality(root, signal, progress);
  const fresh = report.findings.find((f) => f.id === issue.id);
  if (
    !fresh ||
    fresh.version !== issue.version ||
    fresh.value !== issue.value ||
    fresh.source !== issue.source ||
    JSON.stringify(report.ledger[issue.id]) !== JSON.stringify(previous[issue.id])
  ) {
    return { report, conflict: true, fresh };
  }
  const next = decision ? applyDecision(report.ledger, fresh, decision, todayLocal()) : { ...report.ledger };
  if (!decision) delete next[issue.id];
  const current = await getWorkspaceInfo();
  verifyRun(signal);
  if (current.root !== root || !current.editor)
    throw new Error("Доступ к редактированию изменился. Решение не записано.");
  progress("Сохраняем решение…");
  await saveDraft("settings", next, draftKey);
  return { report: { ...report, ledger: next }, conflict: false, fresh };
}
