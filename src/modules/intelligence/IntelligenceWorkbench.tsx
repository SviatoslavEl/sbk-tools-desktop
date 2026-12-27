import { manualCopyHint } from "../../lib/clipboard";
import { useClipboardAction } from "../../hooks/useClipboardAction";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { chooseOpenPath } from "../../lib/files";
import { getWorkspaceInfo } from "../../lib/storage";
import { invoke, networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { formatRussianCount } from "../../lib/russianCount";
import { cancelIntelligenceRequest, runIntelligenceAnalysis, runContractFactAnalysis, runIntelligenceChat, testIntelligenceConnection, validateConnectionProfile, type ConnectionProfile, type IntelligenceAnalysisResult } from "./connectionApi";
import { buildIntelligenceHandoff, destinationLabels, emptyIntelligenceItem, fieldDefinitions, fieldInputValue, intelligenceFieldError, parseFieldInput, validateIntelligenceItem } from "./workbenchModel";
import { buildAnalysisPlan, mergeAnalysisResponses, type AnalysisMode, type AnalysisResponsePart } from "./analysisPlan";
import { buildGroundedAnalysisInput } from "./groundedAnalysis";
import type { ModelResponseContribution } from "./modelContribution";
import type { IntelligenceDestination, IntelligenceFieldValue, IntelligenceHandoff, IntelligenceItem, IntelligenceSource } from "./workbenchTypes";
import { getBlockingEvidenceFindings, type CoverageCheck, type IntelligenceEvidenceReport } from "./resultEvidence";
import { runEvidenceAudit, type EvidenceAuditReply } from "./evidenceAuditWorker";
import { getItemTaskCompletion, type TaskCompletionReport } from "./taskCompletion";
import { ItemTaskCompletionSummary, TaskCompletionSummary } from "./TaskCompletionSummary";
import { AnalysisProgress, analysisStage, contractStage } from "./AnalysisProgress";
import { IntelligenceChat } from "./IntelligenceChat";
import type { ChatDocument } from "./chatDocuments";
import type { ChatTool } from "./chatModel";
import { chatAnalysisInstruction, chatAnalysisSources, selectedAnalysisSources, type WorkbenchSource } from "./chatAnalysis";
import { EvidenceQuotes, ResultReview } from "./ResultReview";
import { ProposalContentPreview } from "./ProposalContentPreview";
import { ProposalQuotedTextRepair } from "./ProposalQuotedTextRepair";
import { ProposalAnalysisProvenance } from "./ProposalAnalysisProvenance";
import { buildProposalQuotePlan, isProposalQuoteSelectionCandidate, parseProposalQuoteResponse } from "./proposalQuotePlan";
import { assertFullProposalQuotePlan, validProposalQuoteProvenance, type ProposalQuoteProvenance, type ProposalQuoteResponsePart } from "./proposalQuotePreparation";
import { SourceFactsDesk } from "./SourceFactsDesk";
import { TaskGoalPicker } from "./TaskGoalPicker";
import { normalizeTaskGoalSelection } from "./taskGoalSelection";
import { createTaskDocumentOrigin, projectTaskDocumentSession, sameTaskDocumentOrigin, type TaskDocumentOrigin, type TaskDocumentSession } from "./taskDocumentSession";
import { taskSourceSnapshotKey } from "./taskSourceIdentity";
import { prepareCommercialTaskProposal } from "../proposals/commercialTaskPreparation";
import { useSourceFactsInventory } from "./useSourceFactsInventory";
import { ResponsePreparationCancelled, startProposalQuotePreparation, startResponsePreparation, startSourceContractPreparation } from "./responsePreparation";
import { assertResponsePreparationSources } from "./responsePreparationBounds";
import { startContractFactRun, ContractFactRunError } from "./contractFactRun";
import { createWorkingProposalFromFacts } from "../proposals/contractFactWorking";
import { ProposalWorkingHost } from "../proposals/ProposalWorkingRoute";
import type { AutoConditionResult } from "./automaticConditions";
import { AutomaticConditionsSummary } from "./AutomaticConditionsSummary";
import { SourcePreparationSummary } from "./SourcePreparationSummary";
import { StaffCertificateSummary } from "./StaffCertificateSummary";
import type { ResponsePreparationReply, SourcePreparationReceipt } from "./responsePreparationWorker";
import { failedIntelligenceResponse, sourceReferenceMessage, type FailedIntelligenceResponse } from "./responseRecovery";
import "./intelligence-workbench.css";

const profilesKey = "sbk-intelligence-connections-v1";
const maxTextBytes = 2 * 1024 * 1024;
const maxSessionSourceBytes = 4 * 1024 * 1024;
const maxSources = 100;
const coldStartSeconds = 300;
export const evidenceAuditTimeoutMilliseconds = 60_000;
const localAttributes = { "data-workspace-viewer-allowed": true, "data-network-offline-allowed": true } as const;
function focusBeforeConfirmation(open: () => unknown) {
  return (event?: { currentTarget: Pick<HTMLElement, "focus"> }) => {
    // Pointer activation need not focus a button. Establish the real opener
    // before the modal snapshots activeElement; keyboard focus stays in place.
    event?.currentTarget.focus({ preventScroll: true });
    return open();
  };
}
const scopes: Record<ConnectionProfile["scope"], string> = { local: "На этом компьютере", network: "В локальной сети", external: "Внешний сервис" };
const protocols: Record<ConnectionProfile["protocol"], string> = {
  ollama: "Ollama", "openai-compatible": "Совместимый с OpenAI API", dashscope: "Alibaba Cloud Model Studio",
};
const destinations: IntelligenceDestination[] = ["procurement", "contracts", "staff", "counterparties", "proposals"];
const taskInstructions: Record<IntelligenceDestination, string> = {
  procurement: "Извлеки сведения о закупке: наименование, заказчик, предмет, явно указанная НМЦ, сроки и все требования. Если НМЦ не указана, пропусти поле nmc: нулевые цены строк спецификации не являются НМЦ. Дата редакции технического задания не является датой публикации закупки. Заполняй даты только по явно указанному событию в формате ГГГГ-ММ-ДД, а время и часовой пояс сохрани в примечаниях. Каждое обязательное условие, требование к участнику, срокам, составу работ и подтверждающим документам укажи отдельным пунктом requirements без сокращения важных ограничений. Не придумывай отсутствующие данные.",
  contracts: "Выдели существующие договоры и опыт выполненных работ: номер, заказчик, исполнитель, предмет, стоимость и сроки. Каждый договор — отдельная карточка опыта в реестре, не проект нового договора. Не придумывай отсутствующие данные.",
  staff: "Выдели сотрудников, их должности, образование, навыки и сертификаты. Каждый сотрудник — отдельная карточка. Не придумывай отсутствующие данные.",
  counterparties: "Выдели компании и их реквизиты, контактных лиц, телефоны и адреса электронной почты. Каждая компания — отдельная карточка. Не придумывай отсутствующие данные.",
  proposals: "Подготовь проект коммерческого предложения по выбранным источникам: получатель, предмет, состав работ, сроки и условия оплаты. Не придумывай стоимость и реквизиты.",
};
const preparationLabels: Record<IntelligenceDestination, string> = {
  procurement: "Подготовить карточку закупки", contracts: "Разобрать договоры", staff: "Подготовить карточки сотрудников",
  counterparties: "Подготовить карточки контрагентов", proposals: "Подготовить КП",
};
function generatedInstruction(selected: readonly IntelligenceDestination[]): string {
  return selected.map((destination) => taskInstructions[destination]).join("\n\n");
}
interface ExtractionSheet { id: string; name: string; state: "visible" | "hidden" | "veryHidden"; included: boolean; }
interface ExtractionResult { fileName: string; sha256: string; extractedText: string; fragments: IntelligenceSource["fragments"]; warnings: string[]; sheets?: ExtractionSheet[]; coverage?: IntelligenceSource["coverage"]; }
interface ChatDraftInput { sources: IntelligenceSource[]; destination: IntelligenceDestination; instruction: string; }
interface PendingRequest { id: string; epoch: number; }
interface EvidenceState { items: IntelligenceItem[]; sources: IntelligenceSource[]; destinations: IntelligenceDestination[]; report: IntelligenceEvidenceReport; completion?: TaskCompletionReport; failed?: boolean; }
const emptyEvidenceReport = (): IntelligenceEvidenceReport => ({ fields: [], findings: [], coverage: [] });

function defaultProfile(): ConnectionProfile {
  return { id: crypto.randomUUID(), name: "Локальная модель", scope: "local", protocol: "ollama", endpoint: "http://127.0.0.1:11434", model: "", timeoutSeconds: coldStartSeconds, outputMode: "schema" };
}
function safeProfiles(value: unknown): ConnectionProfile[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.name !== "string" || typeof item.endpoint !== "string" || typeof item.model !== "string"
      || !["local", "network", "external"].includes(String(item.scope)) || !Object.keys(protocols).includes(String(item.protocol))) return [];
    // Only this allowlist is stored. Credentials never survive a reload.
    const profile: ConnectionProfile = { id: item.id.slice(0, 100), name: item.name.slice(0, 100), scope: item.scope as ConnectionProfile["scope"], protocol: item.protocol as ConnectionProfile["protocol"], endpoint: item.endpoint, model: item.model, timeoutSeconds: Number(item.timeoutSeconds), outputMode: (item.outputMode === undefined ? "json" : item.outputMode) as ConnectionProfile["outputMode"] };
    try { validateConnectionProfile(profile); return [profile]; } catch { return []; }
  });
}
function loadProfiles(): ConnectionProfile[] {
  try { return safeProfiles(JSON.parse(window.localStorage.getItem(profilesKey) || "[]")); } catch { return []; }
}
function bytes(value: string) { return new TextEncoder().encode(value).byteLength; }
function errorMessage(reason: unknown) { return reason instanceof Error ? reason.message : String(reason); }
function coverageTextKey(value: string) {
  // Only presentation changes are equivalent. Keep every business number,
  // qualifier and unit; a list's leading "8." is not part of its condition.
  return value.normalize("NFKC").trim().replace(/^(?:\d{1,3}(?:\.\d{1,3}){0,3}[.)]|[•▪●])\s+/u, "")
    .toLocaleLowerCase("ru").replace(/ё/gu, "е").replace(/[–—]/gu, "-").replace(/\s+/gu, " ").replace(/[.;,]+$/u, "").trim();
}
function noteContainsCoverageText(note: string, quote: string) {
  // Notes keep literal proof, unlike an equivalent requirements entry. Do not
  // suppress a genuine quote merely because a manual paraphrase looks similar.
  const haystack = note.replace(/\s+/gu, " ").trim(), needle = quote.replace(/\s+/gu, " ").trim();
  if (!needle) return false;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    const before = haystack[at - 1] || "", after = haystack[at + needle.length] || "";
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
    at = haystack.indexOf(needle, at + 1);
  }
  return false;
}

export function IntelligenceWorkbench({ active = true, workspaceRoot, onTransfer, onSettings, onRecognizeFile, ocrReturn, onOcrReturnConsumed, taskDocumentSessions = [], chat }: {
  active?: boolean;
  workspaceRoot: string;
  onTransfer: (handoff: IntelligenceHandoff) => void;
  onSettings?: () => void;
  onRecognizeFile?: (request: { id: string; inputPath: string }) => void;
  ocrReturn?: { id: string; outputPath: string; sha256: string };
  onOcrReturnConsumed?: () => void;
  taskDocumentSessions?: readonly TaskDocumentSession[];
  chat?: { docked: boolean; tools: readonly ChatTool[]; onOpenTool: (id: string) => void; onOpenAnalysis: () => void };
}) {
  const access = useWorkspaceAccess();
  const network = useNetworkAccess();
  const [mode, setMode] = useState<"chat" | "analysis">(chat ? "chat" : "analysis");
  const [chatTask, setChatTask] = useState<{ threadId: string; destination: IntelligenceDestination; sourceIds: string[] }>();
  const chatTaskOwner = useRef(chatTask);
  const analysisChatSource = useRef<string | undefined>(undefined);
  chatTaskOwner.current = chatTask;
  const showChat = Boolean(chat) && (mode === "chat" || chat?.docked);
  const [profiles, setProfiles] = useState<ConnectionProfile[]>(loadProfiles);
  const [profile, setProfile] = useState<ConnectionProfile>(() => loadProfiles()[0] || defaultProfile());
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const [modelFocusRequest, setModelFocusRequest] = useState(0);
  const outputModeRef = useRef<HTMLSelectElement | null>(null);
  const [outputFocusRequest, setOutputFocusRequest] = useState(0);
  const [connectionPhase, setConnectionPhase] = useState<"catalog" | "answer" | null>(null);
  const connectionBusy = connectionPhase !== null;
  const [verifiedModel, setVerifiedModel] = useState("");
  const connectionProbe = useRef<string | null>(null);
  const [connectionMessage, setConnectionMessage] = useState("");
  const sourcesHeading = useRef<HTMLHeadingElement | null>(null);
  const [focusSources, setFocusSources] = useState(false);
  const modelName = profile.model.trim();
  const modelConfirmed = Boolean(modelName && models.includes(profile.model));
  const modelIssue = useMemo(() => {
    try { validateConnectionProfile(profile, true); return ""; }
    catch (reason) { return errorMessage(reason); }
  }, [profile]);
  const taskToolsAvailable = modelConfirmed && !modelIssue && verifiedModel === modelName && !connectionBusy;
  const taskToolsWereAvailable = useRef(false);
  const [sources, setSources] = useState<WorkbenchSource[]>([]);
  const sourcesRef = useRef<WorkbenchSource[]>([]);
  const [sourceName, setSourceName] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [taskDestinations, setTaskDestinations] = useState<IntelligenceDestination[]>([]);
  const [preparationMethod, setPreparationMethod] = useState<"model" | "source-contract" | "whole-proposal" | null>(null);
  const [wholeProposal, setWholeProposal] = useState<{ id: string; seed: Awaited<ReturnType<typeof createWorkingProposalFromFacts>>; root: string; epoch: number } | null>(null);
  const [wholeProposalOpen, setWholeProposalOpen] = useState(false);
  const [wholeRunFailure, setWholeRunFailure] = useState<{ error: ContractFactRunError; runId: number } | null>(null);
  const wholeRunFailureRef = useRef<typeof wholeRunFailure>(null);
  const wholeRunSequence = useRef(0);
  const wholeRunPending = useRef<ReturnType<typeof startContractFactRun> | null>(null);
  const preparedResultRef = useRef<HTMLElement | null>(null);
  const [preparedResultFocus, setPreparedResultFocus] = useState(0);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>("combined");
  const [analysisProgress, setAnalysisProgress] = useState<string | null>(null);
  const [analysisStartedAt, setAnalysisStartedAt] = useState(0);
  const retryChat = useRef<{ input: ChatDraftInput; root: string } | null>(null);
  const [analysisParts, setAnalysisParts] = useState<Array<AnalysisResponsePart & { model: string; batchId?: string }>>([]);
  const [analysisPartsOpen, setAnalysisPartsOpen] = useState(false);
  const [rawResponse, setRawResponse] = useState("");
  const [rawResponseOpen, setRawResponseOpen] = useState(false);
  const [failedResponse, setFailedResponse] = useState<FailedIntelligenceResponse | null>(null);
  const failedResponseRef = useRef<FailedIntelligenceResponse | null>(null);
  const [failedCopyMessage, setFailedCopyMessage] = useState("");
  const failedCopyField = useRef<HTMLTextAreaElement>(null);
  const [manualPrompt, setManualPrompt] = useState("");
  const clipboard = useClipboardAction(workspaceRoot);
  const [emptyWarning, setEmptyWarning] = useState("");
  const [responseDetails, setResponseDetails] = useState<Omit<IntelligenceAnalysisResult, "text"> | null>(null);
  const [modelContribution, setModelContribution] = useState<ModelResponseContribution | null>(null);
  const [modelQuoteProvenance, setModelQuoteProvenance] = useState<ProposalQuoteProvenance | null>(null);
  const quoteProvenanceRef = useRef(modelQuoteProvenance); quoteProvenanceRef.current = modelQuoteProvenance;
  const [manualDestination, setManualDestination] = useState<IntelligenceDestination>("procurement");
  const [items, setItems] = useState<IntelligenceItem[]>([]);
  const itemsRef = useRef<IntelligenceItem[]>([]); itemsRef.current = items;
  const taskId = useRef("");
  if (!taskId.current) taskId.current = crypto.randomUUID();
  const baseResultRevision = useRef(0);
  const itemResultRevisions = useRef(new Map<string, number>());
  const proposalTransferOrigins = useRef(new Map<string, TaskDocumentOrigin>());
  const [resultSources, setResultSources] = useState<IntelligenceSource[]>([]);
  const [resultDestinations, setResultDestinations] = useState<IntelligenceDestination[]>([]);
  const [automaticConditions, setAutomaticConditions] = useState<Omit<AutoConditionResult, "items"> | null>(null);
  const [sourcePreparation, setSourcePreparation] = useState<SourcePreparationReceipt | null>(null);
  const preparationLimited = Boolean(sourcePreparation?.limited || automaticConditions?.limited);
  const [preparingResponse, setPreparingResponse] = useState(false);
  const preparationPending = useRef<ReturnType<typeof startResponsePreparation> | null>(null);
  const preparationRevision = useRef(0);
  const [sourceFactsRequested, setSourceFactsRequested] = useState(false);
  const sourceFacts = useSourceFactsInventory(resultSources, sourceFactsRequested && items.length > 0);
  const [manualItemIds, setManualItemIds] = useState<string[]>([]);
  const [reviewedFindings, setReviewedFindings] = useState<Record<string, string[]>>({});
  const [evidenceState, setEvidenceState] = useState<EvidenceState | null>(null);
  const [auditAttempt, setAuditAttempt] = useState(0);
  const auditRevision = useRef(0);
  const previousAuditItems = useRef<IntelligenceItem[]>([]);
  const auditItems = useMemo(() => { const next = items.filter((item) => !manualItemIds.includes(item.id)); const previous = previousAuditItems.current; if (next.length === previous.length && next.every((item, index) => item === previous[index])) return previous; previousAuditItems.current = next; return next; }, [items, manualItemIds]);
  const evidenceReady = Boolean(evidenceState && evidenceState.items === auditItems && evidenceState.sources === resultSources && evidenceState.destinations === resultDestinations);
  const evidenceReport = evidenceReady && evidenceState ? evidenceState.report : emptyEvidenceReport();
  const manualReviewCount = items.reduce((total, item) => total + new Set(reviewedFindings[item.id] || []).size, 0);
  const evidenceCurrent = useRef({ evidenceState, auditItems, resultSources, resultDestinations, reviewedFindings, manualItemIds });
  evidenceCurrent.current = { evidenceState, auditItems, resultSources, resultDestinations, reviewedFindings, manualItemIds };
  const [openedItems, setOpenedItems] = useState<string[]>([]);
  const [resultStale, setResultStale] = useState(false);
  const [running, setRunning] = useState(false);
  const [transferring, setTransferring] = useState<string | null>(null);
  const [error, setErrorState] = useState("");
  const [notice, setNoticeState] = useState("");
  // Feedback always describes the latest completed action, never a stale green
  // success alongside a later failure (including failures in async imports).
  const setError = (message: string) => { setErrorState(message); if (message) setNoticeState(""); };
  const setNotice = (message: string) => { setNoticeState(message); if (message) setErrorState(""); };
  const [scanWithoutText, setScanWithoutText] = useState<{ inputPath: string; name: string } | null>(null);
  const pendingOcr = useRef<{ id: string; workspaceRoot: string } | null>(null);
  const consumedOcrReturn = useRef<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; message: string; label?: string; run: () => void } | null>(null);
  const confirmOwner = useRef(confirm);
  confirmOwner.current = confirm;
  const mounted = useRef(true);
  const epoch = useRef(0);
  const extractionEpoch = useRef(0);
  const extractionPending = useRef<number | null>(null);
  const extractionJob = useRef<string | null>(null);
  const [extractionStage, setExtractionStage] = useState<{ startedAt: number; label: string } | null>(null);
  const connectionEpoch = useRef(0);
  const connectionPending = useRef<number | null>(null);
  const transferPending = useRef(false);
  const pending = useRef<PendingRequest | null>(null);
  const accessRef = useRef({ access, phase: network.phase, workspaceRoot });
  accessRef.current = { access, phase: network.phase, workspaceRoot };
  const selectedSources = useMemo(() => selectedAnalysisSources(sources), [sources]);
  const effectiveInstruction = () => {
    const conversation = sources.find(entry => entry.fromChat && entry.selected && !entry.filePath);
    return [instruction.trim() ? instruction : generatedInstruction(taskDestinations), chatAnalysisInstruction(conversation, taskDestinations)].filter(Boolean).join("\n\n");
  };
  const quoteRouteAvailable = useMemo(() => taskDestinations.length === 1 && taskDestinations[0] === "proposals" && isProposalQuoteSelectionCandidate(selectedSources), [selectedSources, taskDestinations]);
  const wholeProposalAvailable = taskDestinations.length === 1 && taskDestinations[0] === "proposals" && selectedSources.length > 0
    && selectedSources.every(source => source.coverage?.complete !== false && !source.coverage?.requiresOcr && !source.coverage?.pagesWithoutText?.length);
  const sourceCharacters = selectedSources.reduce((count, source) => count + source.text.length, 0);
  const canTransfer = access.editor && network.phase === "connected";
  const updateSources = (update: (previous: WorkbenchSource[]) => WorkbenchSource[]) => { const next = update(sourcesRef.current); sourcesRef.current = next; setSources(next); };
  const rememberFailedResponse = (raw: string, snapshot: readonly IntelligenceSource[], reason: unknown, format: FailedIntelligenceResponse["format"], stage?: string) => {
    setRawResponseOpen(true);
    // Keep the first failed reply until explicit dismissal/new task. A later
    // model response must not silently replace the only recovery copy.
    if (failedResponseRef.current) return;
    const retained = failedIntelligenceResponse(raw, snapshot, errorMessage(reason), format, stage);
    if (retained) { failedResponseRef.current = retained; setFailedResponse(retained); setFailedCopyMessage(""); }
  };
  const appendSource = (source: WorkbenchSource) => {
    if (sourcesRef.current.length >= maxSources) throw new Error("В одной задаче можно добавить не более 100 источников.");
    if (sourcesRef.current.reduce((total, entry) => total + bytes(entry.text), bytes(source.text)) > maxSessionSourceBytes) throw new Error("Тексты в окне ИИ превышают 4 МБ. Удалите ненужные источники или начните новую задачу.");
    updateSources((previous) => [...previous, source]);
  };

  const cancelExtraction = () => {
    extractionEpoch.current++;
    extractionPending.current = null;
    const jobId = extractionJob.current;
    extractionJob.current = null;
    if (jobId) void invoke("scanner_cancel", { jobId }).catch(() => undefined);
    if (mounted.current) { setExtracting(false); setExtractionStage(null); }
  };
  const cancelPending = (allowRetry = false) => {
    clipboard.reset();
    setManualPrompt("");
    if (!allowRetry) retryChat.current = null;
    epoch.current++;
    wholeRunPending.current?.cancel(); wholeRunPending.current = null;
    const preparation = preparationPending.current; preparationPending.current = null; preparation?.cancel(); setPreparingResponse(false);
    const request = pending.current; pending.current = null;
    if (request) void cancelIntelligenceRequest(request.id).catch(() => undefined);
    setRunning(false); setAnalysisProgress(null);
  };
  const invalidateTask = (changedSourceId?: string) => {
    cancelPending();
    // Results own immutable evidence snapshots. New independent material and
    // connection/task settings cannot alter those snapshots. A mutation of an
    // existing snapshot source still revokes decisions immediately, even for a
    // retained transfer callback. Coverage considers the complete snapshot, not
    // only each card's cited field sources, so all its cards may be affected.
    if (changedSourceId && evidenceCurrent.current.resultSources.some((source) => source.id === changedSourceId)) {
      proposalTransferOrigins.current.clear();
      evidenceCurrent.current = { ...evidenceCurrent.current, reviewedFindings: {} };
      setReviewedFindings({});
    }
    if (itemsRef.current.length || rawResponse) setResultStale(true);
    setEmptyWarning(""); setError(""); setNotice("");
  };
  const selectTaskGoals = (selected: readonly IntelligenceDestination[]) => {
    const next = normalizeTaskGoalSelection(selected);
    if (next.length === taskDestinations.length && next.every((destination, index) => destination === taskDestinations[index])) return;
    const previousGenerated = generatedInstruction(taskDestinations);
    invalidateTask();
    setInstruction((previous) => !previous.trim() || previous === previousGenerated ? generatedInstruction(next) : previous);
    setTaskDestinations(next);
    setPreparationMethod(null);
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      epoch.current++; cancelExtraction(); connectionEpoch.current++;
      wholeRunPending.current?.cancel(); wholeRunPending.current = null;
      preparationPending.current?.cancel(); preparationPending.current = null;
      const request = pending.current; pending.current = null;
      if (request) void cancelIntelligenceRequest(request.id).catch(() => undefined);
      const probe = connectionProbe.current; connectionProbe.current = null;
      if (probe) void cancelIntelligenceRequest(probe).catch(() => undefined);
    };
  }, []);
  useEffect(() => {
    if (network.phase !== "connected") cancelExtraction();
  }, [network.phase]); // The local draft stays available while the shared folder is paused.
  useEffect(() => {
    // A revoked access/root snapshot must stop local waiting immediately,
    // rather than relying on a provider to eventually return a reply.
    if (wholeRunPending.current) cancelPending();
  }, [workspaceRoot, access.editor, network.phase]);
  useEffect(() => { if (connectionOpen && outputFocusRequest > 0) outputModeRef.current?.focus(); }, [connectionOpen, outputFocusRequest]);
  useEffect(() => { if (connectionOpen && modelFocusRequest > 0) modelInputRef.current?.focus(); }, [connectionOpen, modelFocusRequest]);
  useEffect(() => {
    if (!active || !taskToolsAvailable || !focusSources || connectionOpen) return;
    sourcesHeading.current?.focus();
    setFocusSources(false);
  }, [active, connectionOpen, focusSources, taskToolsAvailable]);
  useEffect(() => {
    if (taskToolsWereAvailable.current && !taskToolsAvailable) {
      // Dialogs render in a portal. Close any task confirmation when the
      // tools are hidden, so no action stays visible over the connection form.
      setConfirm(null);
      setFocusSources(false);
    }
    taskToolsWereAvailable.current = taskToolsAvailable;
  }, [taskToolsAvailable]);
  useEffect(() => { if (active && preparedResultFocus > 0) preparedResultRef.current?.focus(); }, [preparedResultFocus]);
  useEffect(() => {
    const revision = ++auditRevision.current;
    if (!resultDestinations.length) { setEvidenceState({ items: auditItems, sources: resultSources, destinations: resultDestinations, report: emptyEvidenceReport() }); return; }
    setEvidenceState(null);
    const accept = (reply: EvidenceAuditReply) => {
      if (!mounted.current || revision !== auditRevision.current || reply.revision !== revision) return;
      setEvidenceState({ items: auditItems, sources: resultSources, destinations: resultDestinations, report: reply.report || emptyEvidenceReport(), completion: reply.completion, failed: reply.failed || !reply.report || !reply.completion });
    };
    // Keep large documents off the WebView's input/render thread. Cancellation
    // terminates the old worker, and stale results cannot authorize newer fields.
    if (typeof Worker === "function") {
      let worker: Worker | null = null;
      let settled = false, disposed = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        if (timeout !== undefined) { clearTimeout(timeout); timeout = undefined; }
        const current = worker; worker = null;
        if (current) { current.onmessage = null; current.onerror = null; current.onmessageerror = null; current.terminate(); }
      };
      const finish = (reply: EvidenceAuditReply) => {
        if (settled || disposed || !mounted.current || revision !== auditRevision.current || !reply || reply.revision !== revision) return;
        settled = true; release(); accept(reply);
      };
      const fail = (event?: Event) => { event?.preventDefault(); finish({ revision, failed: true }); };
      try {
        worker = new Worker(new URL("./evidenceAuditWorker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<EvidenceAuditReply>) => finish(event.data);
        worker.onerror = fail; worker.onmessageerror = fail;
        timeout = setTimeout(() => fail(), evidenceAuditTimeoutMilliseconds);
        worker.postMessage({ revision, items: auditItems, sources: resultSources, destinations: resultDestinations, preparationLimited });
      } catch { fail(); }
      return () => { disposed = true; auditRevision.current++; release(); };
    }
    // Non-browser regression harness only; native WebViews provide Web Workers.
    try { accept(runEvidenceAudit({ revision, items: auditItems, sources: resultSources, destinations: resultDestinations, preparationLimited })); }
    catch { accept({ revision, failed: true }); }
  }, [auditItems, resultSources, resultDestinations, preparationLimited, auditAttempt]);

  const cancelConnection = (message = "") => {
    connectionEpoch.current++;
    connectionPending.current = null;
    const probe = connectionProbe.current;
    connectionProbe.current = null;
    if (probe) void cancelIntelligenceRequest(probe).catch(() => undefined);
    setConnectionPhase(null);
    setConnectionMessage(message);
  };
  const editProfile = (patch: Partial<ConnectionProfile>) => {
    cancelConnection();
    const changedService = patch.id !== undefined || (patch.endpoint !== undefined && patch.endpoint !== profile.endpoint)
      || (patch.protocol !== undefined && patch.protocol !== profile.protocol) || (patch.scope !== undefined && patch.scope !== profile.scope);
    if (changedService || (patch.model !== undefined && patch.model !== profile.model)) {
      invalidateTask();
      setVerifiedModel("");
    } else if (patch.outputMode !== undefined || patch.timeoutSeconds !== undefined) invalidateTask();
    if (changedService) { setApiKey(""); setModels([]); }
    setProfile((previous) => ({ ...previous, ...patch }));
  };
  const saveProfile = () => {
    if (!profile.name.trim() || !profile.endpoint.trim()) { setConnectionMessage("Укажите название подключения и адрес сервиса."); return; }
    const clean = { ...profile, name: profile.name.trim(), endpoint: profile.endpoint.trim() };
    try { validateConnectionProfile(clean); } catch (reason) { setConnectionMessage(errorMessage(reason)); return; }
    const next = profiles.some((entry) => entry.id === clean.id) ? profiles.map((entry) => entry.id === clean.id ? clean : entry) : [...profiles, clean];
    if (next.length > 20) { setConnectionMessage("Можно сохранить не более 20 подключений."); return; }
    try { window.localStorage.setItem(profilesKey, JSON.stringify(next)); setProfiles(next); setProfile(clean); setConnectionMessage("Подключение сохранено на этом компьютере. Ключ доступа не сохранён."); }
    catch { setConnectionMessage("Не удалось сохранить подключение на этом компьютере."); }
  };
  // The models endpoint can respond while the inference engine is still
  // loading or credentials lack generation access. Test a real turn, separate
  // from the user's chat and its local history.
  const testConnection = async (choice?: string) => {
    if (connectionPending.current !== null) return;
    const token = ++connectionEpoch.current;
    connectionPending.current = token;
    const current = () => mounted.current && token === connectionEpoch.current;
    setVerifiedModel("");
    setConnectionMessage("");
    let hasCatalog = Boolean(choice);
    try {
      let model = choice ?? profile.model;
      if (!choice) {
        setConnectionPhase("catalog");
        const result = await testIntelligenceConnection(profile, apiKey || undefined);
        if (!current()) return;
        const discovered = [...new Set(result.models.filter((name) => typeof name === "string"
          && Boolean(name.trim()) && name === name.trim() && name.length <= 200 && !/[\x00-\x1f\x7f]/u.test(name)))];
        setModels(discovered);
        hasCatalog = true;
        if (!model.trim() && discovered.length === 1) {
          model = discovered[0];
          setProfile((previous) => ({ ...previous, model }));
        }
        if (!discovered.includes(model)) {
          setConnectionMessage(discovered.length
            ? result.message + " Выберите модель в списке для проверки ответа."
            : "Сервис ответил, но не сообщил доступных моделей. Проверьте установку и права доступа.");
          return;
        }
      } else if (!models.includes(choice)) return;
      const selected = { ...profile, model };
      validateConnectionProfile(selected, true);
      // Give a cold local model extra time for the probe only. Preserve the
      // saved timeout for user messages, and all network provider timeouts.
      if (selected.scope === "local") selected.timeoutSeconds = Math.max(coldStartSeconds, selected.timeoutSeconds);
      const id = crypto.randomUUID();
      connectionProbe.current = id;
      setConnectionPhase("answer");
      const reply = await runIntelligenceChat(selected, [{ role: "user", content: "Проверка связи. Ответь только словом ОК." }], apiKey || undefined, id);
      if (!current()) return;
      if (reply.truncated || !reply.text.trim()) throw new Error("Пробный ответ пуст или оборван.");
      setVerifiedModel(model);
      setConnectionMessage("Пробный ответ получен. Можно начинать работу.");
    } catch (reason) {
      if (!current()) return;
      if (!hasCatalog) setModels([]);
      setConnectionMessage(hasCatalog ? "Сервис доступен, но модель ещё не готова. " + errorMessage(reason) : errorMessage(reason));
    } finally {
      if (current()) {
        connectionPending.current = null;
        connectionProbe.current = null;
        setConnectionPhase(null);
      }
    }
  };
  const addTextSource = () => {
    if (!sourceText.trim()) { setError("Добавьте текст источника."); return; }
    if (bytes(sourceText) > maxTextBytes) { setError("Текст источника слишком большой: допускается до 2 МБ."); return; }
    try { appendSource({ id: crypto.randomUUID(), name: sourceName.trim() || `Текст ${sourcesRef.current.length + 1}`, text: sourceText, selected: true, warnings: [] }); }
    catch (reason) { setError(errorMessage(reason)); return; }
    invalidateTask();
    setSourceName(""); setSourceText(""); setNotice("Текст добавлен. Выберите источники и задайте вопрос.");
  };
  const editSourceText = (id: string, text: string) => {
    if (bytes(text) > maxTextBytes) { setError("Текст одного источника не должен превышать 2 МБ."); return; }
    if (sourcesRef.current.reduce((total, entry) => total + (entry.id === id ? bytes(text) : bytes(entry.text)), 0) > maxSessionSourceBytes) { setError("Тексты в окне ИИ не должны превышать 4 МБ."); return; }
    if (sourcesRef.current.find((entry) => entry.id === id)?.text === text) return;
    invalidateTask(id); updateSources((previous) => previous.map((entry) => entry.id === id ? { ...entry, fromChat: false, text, sha256: undefined, fragments: undefined, filePath: undefined, sheets: undefined, coverage: undefined } : entry));
  };
  const extract = async (label: string, config: Record<string, unknown>) => {
    const jobId = crypto.randomUUID();
    extractionJob.current = jobId;
    setExtractionStage({ startedAt: performance.now(), label });
    try { return await invoke<ExtractionResult>("scanner_run", { jobId, operation: "extract", config: { protocolVersion: 2, ...config } }); }
    finally {
      if (extractionJob.current === jobId) { extractionJob.current = null; setExtractionStage(null); }
    }
  };
  const readDocument = async (path: string, token: number, expectedSha256?: string) => {
    const result = await extract(expectedSha256 ? "Читаем распознанный текст" : "Читаем документ", { inputPath: path });
    if (token !== extractionEpoch.current || !mounted.current || networkAccessIsPaused()) return;
    if (expectedSha256 !== undefined && result.sha256?.toLowerCase() !== expectedSha256.toLowerCase()) throw new Error("Результат OCR изменился после сохранения. Текст не добавлен: вернитесь в сканер и сохраните новый результат.");
    if (!result.extractedText.trim() && !result.sheets?.length) {
      const name = result.fileName || path.split(/[\\/]/).pop() || "Документ";
      setScanWithoutText(/\.(?:pdf|docx)$/iu.test(path) ? { inputPath: path, name } : null);
      throw new Error(`«${name}»: в документе не найден текст. Для скана сначала выполните распознавание в сканере.`);
    }
    if (bytes(result.extractedText) > maxTextBytes) throw new Error("Извлечённый текст превышает 2 МБ. Добавьте нужные фрагменты как текст.");
    appendSource({ id: crypto.randomUUID(), name: result.fileName, text: result.extractedText, sha256: result.sha256, fragments: result.fragments, filePath: path, sheets: result.sheets, coverage: result.coverage, selected: true, warnings: result.warnings || [] });
    invalidateTask(); setScanWithoutText(null);
    setNotice(`Документ «${result.fileName}» прочитан. Его текст остаётся в этой задаче до явной отправки.`);
  };
  const addDocument = async () => {
    if (extractionPending.current !== null || networkAccessIsPaused()) return;
    if (sourcesRef.current.length >= maxSources) { setError("В одной задаче можно добавить не более 100 источников."); return; }
    const token = ++extractionEpoch.current; extractionPending.current = token; setExtracting(true); setError(""); setNotice(""); setScanWithoutText(null);
    try {
      const path = await chooseOpenPath("Источник для ИИ — PDF, DOC, DOCX или XLSX", ["pdf", "doc", "docx", "xlsx"]);
      if (!path || token !== extractionEpoch.current || !mounted.current || networkAccessIsPaused()) return;
      await readDocument(path, token);
    } catch (reason) { if (mounted.current && token === extractionEpoch.current) setError(errorMessage(reason)); }
    finally { if (extractionPending.current === token) extractionPending.current = null; if (mounted.current && token === extractionEpoch.current) setExtracting(false); }
  };
  useEffect(() => {
    if (!ocrReturn || extractionPending.current !== null || network.phase !== "connected") return;
    if (consumedOcrReturn.current === ocrReturn.id) return;
    const expected = pendingOcr.current;
    consumedOcrReturn.current = ocrReturn.id;
    if (!expected || expected.id !== ocrReturn.id || expected.workspaceRoot !== workspaceRoot) { onOcrReturnConsumed?.(); return; }
    pendingOcr.current = null;
    if (!/^[a-f0-9]{64}$/iu.test(ocrReturn.sha256 || "")) { setError("Не удалось подтвердить сохранённый результат OCR. Вернитесь в сканер и повторите сохранение."); onOcrReturnConsumed?.(); return; }
    const token = ++extractionEpoch.current; extractionPending.current = token;
    setExtracting(true); setError(""); setNotice(""); setScanWithoutText(null);
    onOcrReturnConsumed?.();
    void readDocument(ocrReturn.outputPath, token, ocrReturn.sha256).catch((reason: unknown) => {
      if (mounted.current && token === extractionEpoch.current) setError(errorMessage(reason));
    }).finally(() => {
      if (extractionPending.current === token) extractionPending.current = null;
      if (mounted.current && token === extractionEpoch.current) setExtracting(false);
    });
  }, [ocrReturn, network.phase, workspaceRoot, extracting]);
  const selectSheet = async (sourceId: string, sheetId: string, included: boolean) => {
    if (extractionPending.current !== null || networkAccessIsPaused()) return;
    const original = sourcesRef.current.find((source) => source.id === sourceId);
    if (!original?.filePath || !original.sheets?.some((sheet) => sheet.id === sheetId)) return;
    const selectedSheets = original.sheets.filter((sheet) => sheet.id === sheetId ? included : sheet.included).map((sheet) => sheet.id);
    const includeHiddenSheets = original.sheets.some((sheet) => selectedSheets.includes(sheet.id) && sheet.state !== "visible");
    const path = original.filePath;
    const token = ++extractionEpoch.current; extractionPending.current = token; setExtracting(true); setError(""); setNotice(""); invalidateTask(sourceId);
    try {
      const result = await extract("Читаем выбранные листы", { inputPath: path, selectedSheets, includeHiddenSheets });
      if (token !== extractionEpoch.current || !mounted.current || networkAccessIsPaused() || sourcesRef.current.find((source) => source.id === sourceId)?.filePath !== path) return;
      if (bytes(result.extractedText) > maxTextBytes || sourcesRef.current.reduce((total, source) => total + (source.id === sourceId ? bytes(result.extractedText) : bytes(source.text)), 0) > maxSessionSourceBytes) throw new Error("Тексты выбранных листов превышают допустимый объём. Выберите меньше листов.");
      updateSources((previous) => previous.map((source) => source.id === sourceId ? { ...source, fromChat: false, text: result.extractedText, sha256: result.sha256, fragments: result.fragments, sheets: result.sheets, coverage: result.coverage, warnings: result.warnings || [] } : source));
      invalidateTask(sourceId);
      setNotice(result.sha256 !== original.sha256 ? "Файл изменился: перечитан новый цельный снимок документа. Проверьте текст и повторите анализ." : "Обновлён текст выбранных листов. Скрытые листы используются только по вашему выбору.");
    } catch (reason) { if (mounted.current && token === extractionEpoch.current) setError(errorMessage(reason)); }
    finally { if (extractionPending.current === token) extractionPending.current = null; if (mounted.current && token === extractionEpoch.current) setExtracting(false); }
  };
  const installPreparedResult = (prepared: NonNullable<ResponsePreparationReply["prepared"]>, snapshot: IntelligenceSource[], requestedDestinations: IntelligenceDestination[], contribution?: ModelResponseContribution, quoteProvenance?: ProposalQuoteProvenance) => {
    retryChat.current = null;
    const revision = ++baseResultRevision.current;
    itemResultRevisions.current = new Map(prepared.items.map((item) => [item.id, revision]));
    proposalTransferOrigins.current.clear();
    setModelContribution(contribution || null);
    quoteProvenanceRef.current = quoteProvenance || null; setModelQuoteProvenance(quoteProvenance || null);
    itemsRef.current = prepared.items;
    setItems(prepared.items); setResultSources(snapshot); setResultDestinations([...requestedDestinations]); setAutomaticConditions({ changes: prepared.changes, skipped: prepared.skipped, limited: prepared.limited }); setSourcePreparation(prepared.sourcePreparation || null); setManualItemIds([]); setReviewedFindings({}); setOpenedItems([]); setResultStale(false); setError("");
    setEmptyWarning("");
    setPreparedResultFocus((value) => value + 1);
    const added = prepared.changes.filter((change) => change.kind === "added").length;
    setNotice(prepared.sourcePreparation?.origin === "source-contract"
      ? "Проект КП подготовлен локально по полному тексту договора, без модели. Прежний ответ модели не использован и не изменён. Проверьте цену, спорные условия и полноту документа перед выпуском."
      : quoteProvenance ? "Модель выбрала цитаты договора; программа отдельно подготовила черновик и дополнения из источника. Исходные ответы и выбор модели сохранены в журнале участия ИИ. Проверьте состав, цену и условия: выбор цитат не означает готовность КП."
      : `Получено черновиков: ${prepared.items.length}.${added ? ` Из источников автоматически добавлено пунктов: ${added}.` : ""}`);
  };
  const acceptResponse = async (raw: string, snapshot: IntelligenceSource[], requestedDestinations: IntelligenceDestination[], format: FailedIntelligenceResponse["format"] = "manual") => {
    preparationPending.current?.cancel();
    const token = epoch.current, root = workspaceRoot;
    if (!pending.current) setAnalysisStartedAt(performance.now());
    const preparation = startResponsePreparation({ revision: ++preparationRevision.current, raw, sources: snapshot, destinations: requestedDestinations });
    preparationPending.current = preparation; setPreparingResponse(true);
    try {
      const reply = await preparation.promise;
      if (!mounted.current || preparationPending.current !== preparation || epoch.current !== token || accessRef.current.workspaceRoot !== root) return;
      if (reply.failed) throw new Error(reply.failed);
      if (reply.empty) {
      setError(""); setNotice(""); setResultStale(items.length > 0);
      setEmptyWarning(`Последняя попытка не дала результата для: ${requestedDestinations.map((destination) => destinationLabels[destination]).join(", ")}. Модель не подготовила ни одной карточки и автоматический разбор не смог восстановить результат. Проверьте источники или повторите анализ. Предыдущие карточки ниже, если они были, относятся к другой попытке и не подтверждают выполнение текущей задачи.`);
      return;
      }
      installPreparedResult(reply.prepared!, snapshot, requestedDestinations, reply.modelContribution);
    } catch (reason) {
      if (mounted.current && preparationPending.current === preparation && epoch.current === token && accessRef.current.workspaceRoot === root && !(reason instanceof ResponsePreparationCancelled)) {
        rememberFailedResponse(raw, snapshot, reason, format);
        setResultStale(itemsRef.current.length > 0);
      }
      throw reason;
    } finally {
      if (preparationPending.current === preparation) { preparationPending.current = null; if (mounted.current) setPreparingResponse(false); }
    }
  };
  const prepareSourceContract = async () => {
    if (pending.current || preparationPending.current) return;
    if (extractionPending.current !== null) { setError("Дождитесь чтения документа или отмените его перед подготовкой проекта."); return; }
    if (taskDestinations.length !== 1 || taskDestinations[0] !== "proposals") { setError("Локальный проект по договору доступен только для одного результата — коммерческого предложения."); return; }
    if (!selectedSources.length) { setError("Добавьте и выберите полный договор."); return; }
    const token = epoch.current, root = workspaceRoot, snapshot = structuredClone(selectedSources);
    setChatTask(undefined);
    setAnalysisStartedAt(performance.now());
    const preparation = startSourceContractPreparation({ revision: ++preparationRevision.current, sources: snapshot });
    preparationPending.current = preparation; setPreparingResponse(true); setError(""); setNotice("");
    try {
      const reply = await preparation.promise;
      if (!mounted.current || preparationPending.current !== preparation || epoch.current !== token || accessRef.current.workspaceRoot !== root) return;
      if (reply.failed) throw new Error(reply.failed);
      if (reply.origin !== "source-contract" || reply.empty || !reply.prepared) throw new Error("Не удалось безопасно подготовить полный договор. Прежние карточки и ответ модели сохранены.");
      installPreparedResult(reply.prepared, snapshot, ["proposals"]);
    } catch (reason) {
      if (mounted.current && preparationPending.current === preparation && epoch.current === token && accessRef.current.workspaceRoot === root && !(reason instanceof ResponsePreparationCancelled)) setError(errorMessage(reason));
    } finally {
      if (preparationPending.current === preparation) { preparationPending.current = null; if (mounted.current) setPreparingResponse(false); }
    }
  };
  const requestSourceContract = () => {
    if (pending.current || preparationPending.current) return;
    const confirmationEpoch = epoch.current;
    if (itemsRef.current.length) setConfirm({ title: "Подготовить локальный проект по всему договору?", message: "При успехе новый проект заменит карточки в этом окне, включая ручные правки. Используется весь состав договора: уточнённое задание и ответ модели не применяются. Прежний ответ модели остаётся доступен, уже открытые карточки и сохранённые записи не изменятся.", label: "Подготовить по договору без модели", run: () => {
      setConfirm(null);
      if (epoch.current !== confirmationEpoch) { setError("Материалы или задача изменились. Проверьте их и повторите подготовку."); return; }
      void prepareSourceContract();
    } });
    else void prepareSourceContract();
  };
  const analyze = async (fromChat?: ChatDraftInput) => {
    if (pending.current || preparationPending.current) return;
    if (extractionPending.current !== null) { setError("Дождитесь чтения документа или отмените его перед отправкой источников."); return; }
    const requestedSources = fromChat?.sources || selectedSources;
    const requestedDestinations = fromChat ? [fromChat.destination] : taskDestinations;
    if (!requestedSources.length) { setError("Выберите хотя бы один источник."); return; }
    if (!requestedDestinations.length) { setError("Выберите хотя бы один результат для подготовки."); return; }
    if (!profile.model.trim()) { setError("Для подготовки с ИИ сначала настройте и выберите модель. Локальный способ выбирается отдельно и не запускается автоматически."); return; }
    if (modelIssue) { setError(modelIssue); return; }
    const instructionSnapshot = fromChat?.instruction || effectiveInstruction();
    const destinationSnapshot = [...requestedDestinations], snapshot = structuredClone(requestedSources), profileSnapshot = { ...profile }, keySnapshot = apiKey || undefined, modeSnapshot = analysisMode, rootSnapshot = workspaceRoot;
    // Choose the quote grammar before preflight. A budget/ID/protocol failure
    // of an eligible contract must not silently send the old full-document job.
    const useWholeProposal = !fromChat && preparationMethod === "whole-proposal";
    if (useWholeProposal && !wholeProposalAvailable) { setError("Для полного КП нужны полностью извлечённые материалы без пропущенных страниц OCR. Другой способ не подставлен."); return; }
    const useQuotes = !useWholeProposal && destinationSnapshot.length === 1 && destinationSnapshot[0] === "proposals" && isProposalQuoteSelectionCandidate(snapshot);
    let plan: ReturnType<typeof buildAnalysisPlan> = [];
    if (!useQuotes && !useWholeProposal) try { plan = buildAnalysisPlan(instructionSnapshot, snapshot, destinationSnapshot, modeSnapshot); } catch (reason) { setError(errorMessage(reason)); return; }
    if (!fromChat) setChatTask(undefined);
    const request = { id: crypto.randomUUID(), epoch: epoch.current }; pending.current = request;
    const current = () => mounted.current && pending.current === request && epoch.current === request.epoch && accessRef.current.workspaceRoot === rootSnapshot;
    const parts: Array<AnalysisResponsePart & { model: string }> = [];
    analysisChatSource.current = fromChat?.sources[0]?.id;
    retryChat.current = fromChat ? { input: fromChat, root: rootSnapshot } : null;
    setAnalysisStartedAt(performance.now());
    setAnalysisProgress(useQuotes ? "Разделяем договор на части" : "Подготавливаем материалы");
    setRunning(true); setError(""); setNotice(""); setEmptyWarning(""); setResponseDetails(null); setAnalysisParts([]); setAnalysisPartsOpen(false);
    try {
      if (useWholeProposal) {
        const runId = ++wholeRunSequence.current;
        const ownerTaskId = taskId.current, editorSnapshot = accessRef.current.access.editor, phaseSnapshot = accessRef.current.phase;
        const wholeCurrent = () => current() && taskId.current === ownerTaskId && accessRef.current.access.editor === editorSnapshot && accessRef.current.phase === phaseSnapshot;
        const wholeParts: typeof analysisParts = [];
        const wholeSchemaCarrier = profileSnapshot.outputMode === "schema" ? "native" : "prompt";
        const factResponseBudget = profileSnapshot.protocol === "ollama" ? 4096 : null;
        const handle = startContractFactRun({ sources: snapshot, options: { instruction: instructionSnapshot, schemaCarrier: wholeSchemaCarrier, responseTokenBudget: factResponseBudget }, isCurrent: wholeCurrent,
          currentSources: () => selectedAnalysisSources(sourcesRef.current),
          transport: async job => {
            if (!wholeCurrent() || job.signal.aborted) throw new Error("Задача изменилась перед отправкой. Запрос не отправлен.");
            if (job.schemaCarrier !== wholeSchemaCarrier || job.schemaCarrier === "native" && profileSnapshot.outputMode !== "schema") throw new Error("Формат подключения не соответствует носителю схемы плана. Запрос не отправлен.");
            if (job.responseTokenBudget !== factResponseBudget) throw new Error("Бюджет ответа изменился. Запрос не отправлен.");
            request.id = job.requestId;
            const abort = () => { void cancelIntelligenceRequest(job.requestId).catch(() => undefined); };
            job.signal.addEventListener("abort", abort, { once: true });
            try {
              if (job.signal.aborted) throw new Error("Запрос отменён до отправки.");
              const reply = await runContractFactAnalysis(profileSnapshot, job.prompt, keySnapshot, job.requestId, job.responseSchema as Record<string, unknown>);
              return { text: reply.text, model: reply.model };
            } finally { job.signal.removeEventListener("abort", abort); }
          },
          onProgress: progress => { if (wholeCurrent()) setAnalysisProgress(contractStage(progress)); },
          onPart: part => { if (wholeCurrent()) { wholeParts.push({ batchId: `whole:${part.blockId}:${part.kind}`, model: part.model || profileSnapshot.model, text: part.raw, destinations: ["proposals"] }); setAnalysisParts([...wholeParts]); } },
        });
        wholeRunPending.current = handle;
        try {
          const result = await handle.promise;
          if (!wholeCurrent()) return;
          const seed = await createWorkingProposalFromFacts(result, snapshot);
          if (!wholeCurrent()) return;
          setWholeProposal({ id: crypto.randomUUID(), seed, root: rootSnapshot, epoch: request.epoch }); setWholeProposalOpen(true);
          setNotice("Рабочий КП открыт. Проверьте факты, условия и выбранный состав перед сохранением и выгрузкой. Замечания ИИ не являются доказательством пропуска.");
        } catch (reason) {
          // Keep the first bounded failure until explicit dismissal/new task.
          // A cancelled older run cannot overwrite a newer run's diagnostics;
          // its own retained bytes remain labelled with its run identity.
          if (reason instanceof ContractFactRunError && mounted.current && taskId.current === ownerTaskId && accessRef.current.workspaceRoot === rootSnapshot && !wholeRunFailureRef.current) {
            const failure = { error: reason, runId }; wholeRunFailureRef.current = failure; setWholeRunFailure(failure);
          }
          throw reason;
        } finally { if (wholeRunPending.current === handle) wholeRunPending.current = null; }
        return;
      }
      if (useQuotes) {
        const options = { maxUnitsPerBatch: 6, instruction: instructionSnapshot };
        const quotePlan = await buildProposalQuotePlan(snapshot, options);
        if (!current()) return;
        // The legacy source tail interprets visible false as default inclusion.
        // Do not pass a partial quote selection to that different contract.
        assertFullProposalQuotePlan(quotePlan);
        const quoteParts: ProposalQuoteResponsePart[] = [];
        let rawBytes = 0;
        for (const [index, batch] of quotePlan.batches.entries()) {
          if (!current()) return;
          if (index > 0) request.id = crypto.randomUUID();
          setAnalysisProgress(analysisStage("Модель выбирает цитаты договора", index + 1, quotePlan.batches.length));
          const result = await runIntelligenceAnalysis(profileSnapshot, batch.prompt, keySnapshot, request.id, batch.responseSchema as Record<string, unknown>);
          if (!current()) return;
          setResponseDetails({ model: result.model, metrics: result.metrics, diagnostics: result.diagnostics });
          quoteParts.push({ batchId: batch.id, model: result.model, raw: result.text });
          setAnalysisParts(quoteParts.map(part => ({ batchId: part.batchId, model: part.model, text: part.raw, destinations: ["proposals"] })));
          rawBytes += bytes(result.text);
          if (rawBytes > maxTextBytes) throw new Error("Общий объём ответов выбора цитат превышает 2 МБ. Ничего не усечено; частичный результат не принят.");
          // Stop before sending another batch if any exact slot/quote is bad.
          // The legacy items parser is deliberately not a recovery path here.
          setAnalysisProgress(analysisStage("Сверяем цитаты с договором", index + 1, quotePlan.batches.length));
          await parseProposalQuoteResponse(result.text, quotePlan, batch.id, snapshot);
          if (!current()) return;
        }
        const preparation = startProposalQuotePreparation({ revision: ++preparationRevision.current, sources: snapshot, options, parts: quoteParts });
        preparationPending.current = preparation; setPreparingResponse(true);
        try {
          const reply = await preparation.promise;
          if (!current() || preparationPending.current !== preparation) return;
          if (reply.failed) throw new Error(reply.failed);
          if (reply.empty) {
            setResultStale(itemsRef.current.length > 0);
            setEmptyWarning("Модель не выбрала содержательный предмет, состав работ или результат. Локальный проект не подставлен вместо её ответа. Исходные ответы доступны по пакетам; прежние карточки, если были, сохранены.");
            return;
          }
          if (reply.origin !== "model-selected-quotes" || !reply.prepared || !validProposalQuoteProvenance(reply.modelQuoteProvenance)
            || reply.modelQuoteProvenance.sourceSnapshotKey !== quotePlan.sourceSnapshotKey) throw new Error("Результат выбора цитат не соответствует текущему договору. Прежние карточки сохранены.");
          installPreparedResult(reply.prepared, snapshot, destinationSnapshot, undefined, reply.modelQuoteProvenance);
        } finally {
          if (preparationPending.current === preparation) { preparationPending.current = null; if (mounted.current) setPreparingResponse(false); }
        }
        return;
      }
      for (const [index, step] of plan.entries()) {
        if (!current()) return;
        if (index > 0) request.id = crypto.randomUUID();
        setAnalysisProgress(analysisStage(fromChat ? "Ждём ответ модели" : `Ждём ответ модели · ${step.label}`, index + 1, plan.length));
        const result = await runIntelligenceAnalysis(profileSnapshot, step.prompt, keySnapshot, request.id, step.responseSchema);
        if (!current()) return;
        if (modeSnapshot === "combined") setRawResponse(result.text);
        setResponseDetails({ model: result.model, metrics: result.metrics, diagnostics: result.diagnostics });
        parts.push({ text: result.text, destinations: step.destinations, model: result.model });
        setAnalysisParts([...parts]);
        // Reject a malformed, wrong-direction or oversized part before the next
        // request. Existing cards and manual decisions stay untouched meanwhile.
        if (modeSnapshot === "by-destination") {
          try { mergeAnalysisResponses(parts, snapshot.map((source) => source.id)); }
          catch (reason) {
            rememberFailedResponse(result.text, snapshot, reason, profileSnapshot.outputMode === "schema" ? "schema" : "json", step.label);
            setResultStale(itemsRef.current.length > 0);
            throw reason;
          }
        }
      }
      if (!current()) return;
      const raw = modeSnapshot === "combined" ? parts[0].text : mergeAnalysisResponses(parts, snapshot.map((source) => source.id)).text;
      setRawResponse(raw);
      try { await acceptResponse(raw, snapshot, destinationSnapshot, profileSnapshot.outputMode === "schema" ? "schema" : "json"); } catch (reason) { if (current() && !(reason instanceof ResponsePreparationCancelled)) { setResultStale(itemsRef.current.length > 0); setError(`Ответ получен, но карточки не разобраны: ${errorMessage(reason)}. Текст ответа доступен ниже. Ранее подготовленные карточки относятся к предыдущему ответу.`); } }
    } catch (reason) { if (current()) { if (useQuotes) setResultStale(itemsRef.current.length > 0); setError(`${useWholeProposal ? "Подготовка полного черновика остановлена. Прежние результаты сохранены. " : useQuotes ? "Выбор цитат остановлен. Предыдущие карточки и решения сохранены; полученные ответы доступны по пакетам. " : modeSnapshot === "by-destination" ? "Разбор по направлениям остановлен. Предыдущие карточки и решения сохранены. " : ""}${errorMessage(reason)}`); } }
    finally { if (mounted.current && pending.current === request) { pending.current = null; setRunning(false); setAnalysisProgress(null); } }
  };
  const parseManualResponse = async () => {
    if (!taskDestinations.length) { setError("Выберите хотя бы один результат для подготовки."); return; }
    setChatTask(undefined);
    cancelPending(); setNotice(""); setEmptyWarning("");
    const token = epoch.current;
    try { if (!rawResponse.trim()) throw new Error("Вставьте ответ модели в формате JSON."); if (bytes(rawResponse) > maxTextBytes) throw new Error("Ответ превышает 2 МБ."); await acceptResponse(rawResponse, structuredClone(selectedSources), [...taskDestinations]); if (mounted.current && epoch.current === token) setResponseDetails(null); }
    catch (reason) { if (mounted.current && epoch.current === token && !(reason instanceof ResponsePreparationCancelled)) setError(errorMessage(reason)); }
  };
  const requestAnalysis = () => {
    if (!taskDestinations.length) { setError("Выберите хотя бы один результат для подготовки."); return; }
    if (!profile.model.trim()) { setError("Для подготовки с ИИ сначала настройте и выберите модель."); return; }
    if (modelIssue) { setError(modelIssue); return; }
    const transferNotice = profile.scope !== "local" && selectedSources.length
      ? `Сервис ${profile.endpoint} получит задание и тексты отмеченных источников (${selectedSources.length}). ` : "";
    const confirmationEpoch = epoch.current;
    if (preparationMethod === "whole-proposal") {
      const replacementWarning = wholeProposal ? "При успехе предыдущий полный черновик КП будет заменён: ручные правки блоков, ваши дополнения и ответы на уточнения будут потеряны. При отмене или ошибке прежний черновик останется. " : "";
      setConfirm({ title: "Подготовить полное КП?", message: transferNotice + replacementWarning + "Каждый пакет получит два прохода ИИ: исходные и уточнённые факты. Максимум 64 пакета и 128 последовательных запросов. Общие пределы: 90 минут, 8 МиБ текста запросов и схем (без упаковки провайдера), 2 МиБ ответов. Это может занять время и увеличить стоимость; при превышении лимита частичный КП не устанавливается. Модельные факты требуют проверки. После полного прохода откроется обычный рабочий редактор: выберите состав, сохраните документ и подготовьте DOCX/PDF после проверки пользователем. Прежние карточки не изменяются, клиентский файл автоматически не создаётся. При доступе редактора рабочее окно автоматически ведёт отдельную восстановительную копию в рабочей папке, включая частную историю источников и ответов; она не заменяет явное сохранение документа.", label: "Подготовить полное КП", run: () => { setConfirm(null); if (epoch.current !== confirmationEpoch) { setError("Задача изменилась. Проверьте материалы и повторите действие."); return; } void analyze(); } });
      return;
    }
    if (!items.length && !transferNotice) { void analyze(); return; }
    const batchNotice = quoteRouteAvailable
      ? "Договор будет обработан последовательными пакетами целых фрагментов с ближайшим контекстом. Число пакетов появится после проверки объёма. "
      : analysisMode === "by-destination" ? `Будет ${taskDestinations.length} последовательных запросов. Выбранные материалы отправятся модели ${taskDestinations.length} раз. ` : "";
    const replacementNotice = items.length
      ? "После успешного разбора ответ заменит подготовленные здесь карточки, включая внесённые вручную исправления. Уже открытые карточки в других инструментах не изменятся." : "";
    setConfirm({
      title: items.length ? "Подготовить новый результат?" : "Отправить материалы модели?",
      message: (transferNotice + batchNotice + replacementNotice).trim(),
      label: quoteRouteAvailable ? "Выбрать цитаты и подготовить КП" : analysisMode === "by-destination" ? `Отправить запросы (${taskDestinations.length})` : "Отправить запрос",
      run: () => {
        setConfirm(null);
        if (epoch.current !== confirmationEpoch) { setError("Задача изменилась после открытия подтверждения. Проверьте материалы и отправьте запрос заново."); return; }
        void analyze();
      },
    });
  };
  const requestParse = () => {
    if (preparationMethod === "whole-proposal") { setError("Ручной JSON items относится к прежнему разбору и не создаёт черновик по семи областям. Выберите другой способ для этого формата."); return; }
    if (!taskDestinations.length) { setError("Выберите хотя бы один результат для подготовки."); return; }
    const confirmationEpoch = epoch.current;
    if (items.length) setConfirm({ title: "Заменить подготовленные карточки?", message: "После успешного разбора текущего ответа он заменит карточки в этом окне, включая внесённые вручную исправления.", label: "Разобрать и заменить", run: () => { setConfirm(null); if (epoch.current !== confirmationEpoch) { setError("Задача изменилась после открытия подтверждения. Повторите разбор актуального ответа."); return; } parseManualResponse(); } });
    else parseManualResponse();
  };
  const editItem = (id: string, patch: Partial<IntelligenceItem>) => {
    if (!itemsRef.current.some((item) => item.id === id)) return;
    cancelPending(); const reviewed = { ...evidenceCurrent.current.reviewedFindings }; delete reviewed[id]; evidenceCurrent.current = { ...evidenceCurrent.current, reviewedFindings: reviewed }; setReviewedFindings(reviewed);
    itemResultRevisions.current.set(id, ++baseResultRevision.current);
    proposalTransferOrigins.current.delete(id);
    const next = itemsRef.current.map((item) => item.id === id ? { ...item, ...patch } : item); itemsRef.current = next; setItems(next);
    setOpenedItems((previous) => previous.filter((itemId) => itemId !== id)); setError("");
  };
  const transfer = async (item: IntelligenceItem, incompleteDraft = false) => {
    if (transferPending.current) return;
    if (preparationPending.current) { setError("Дождитесь подготовки карточек и условий из источников или отмените разбор."); return; }
    const now = accessRef.current;
    if (!now.access.editor || now.phase !== "connected" || networkAccessIsPaused()) { setError("Для передачи в карточку нужен активный режим редактора и связь с общей базой."); return; }
    if (itemsRef.current.find((entry) => entry.id === item.id) !== item) { setError("Карточка изменилась. Проверьте текущие значения и повторите передачу."); return; }
    const current = evidenceCurrent.current;
    if (!current.manualItemIds.includes(item.id)) {
      if (!current.evidenceState || current.evidenceState.items !== current.auditItems || current.evidenceState.sources !== current.resultSources || current.evidenceState.destinations !== current.resultDestinations || current.evidenceState.failed) { setError("Локальная проверка фактов и содержания ещё не завершена. Передача недоступна до её завершения."); return; }
      const completion = current.evidenceState.completion && getItemTaskCompletion(current.evidenceState.completion, item.id);
      if (!completion || !(incompleteDraft ? completion.canOpenIncompleteDraft : completion.canTransferPrepared)) { setError("Содержание задачи не подготовлено или его полнота не установлена. Проверьте конкретные пропуски; общее подтверждение фактов не заменяет недостающие сведения."); return; }
      const unreviewed = getBlockingEvidenceFindings(current.evidenceState.report, item, current.reviewedFindings[item.id] || []);
      if (unreviewed.length) { setError("Есть неподтверждённые факты или пропущенные условия. Исправьте / исключите значения либо проверьте каждое замечание по источнику перед передачей."); return; }
    }
    const errors = validateIntelligenceItem(item);
    if (errors.length) { setError(errors.join(" ")); return; }
    transferPending.current = true; const taskEpoch = epoch.current; setTransferring(item.id); setError("");
    const resultSnapshot = current.resultSources, provenanceSnapshot = quoteProvenanceRef.current, ownerTaskId = taskId.current, ownerRevision = itemResultRevisions.current.get(item.id);
    const checkLiveResult = () => {
      if (preparationPending.current) throw new Error("Подготавливается новый результат. Дождитесь завершения и проверьте текущую карточку.");
      if (itemsRef.current.find((entry) => entry.id === item.id) !== item || evidenceCurrent.current.resultSources !== resultSnapshot) throw new Error("Результат заменён. Проверьте новую карточку и повторите передачу.");
      const live = evidenceCurrent.current;
      const liveCompletion = live.evidenceState?.completion && getItemTaskCompletion(live.evidenceState.completion, item.id);
      if (!live.manualItemIds.includes(item.id) && (!live.evidenceState || live.evidenceState.items !== live.auditItems || live.evidenceState.sources !== live.resultSources || live.evidenceState.destinations !== live.resultDestinations || live.evidenceState.failed || !liveCompletion || !(incompleteDraft ? liveCompletion.canOpenIncompleteDraft : liveCompletion.canTransferPrepared) || getBlockingEvidenceFindings(live.evidenceState.report, item, live.reviewedFindings[item.id] || []).length)) throw new Error("Проверка результата изменилась. Повторно проверьте замечания перед передачей.");
      if (item.destination === "proposals" && (taskId.current !== ownerTaskId || itemResultRevisions.current.get(item.id) !== ownerRevision)) throw new Error("Редакция результата изменилась. Проверьте текущий черновик и повторите передачу.");
    };
    try {
      let taskOrigin: TaskDocumentOrigin | undefined;
      let proposalSourceKey: Awaited<ReturnType<typeof taskSourceSnapshotKey>> | undefined;
      if (item.destination === "proposals") {
        if (ownerRevision === undefined) throw new Error("Не удалось подтвердить редакцию результата задачи. Повторите подготовку карточки.");
        const sourceSnapshotKey = await taskSourceSnapshotKey(resultSnapshot);
        if (!mounted.current || taskEpoch !== epoch.current) return;
        if (accessRef.current.workspaceRoot !== workspaceRoot || !accessRef.current.access.editor || accessRef.current.phase !== "connected" || networkAccessIsPaused()) throw new Error("Доступ к редактированию изменился. Проверьте режим и рабочую папку.");
        checkLiveResult();
        taskOrigin = createTaskDocumentOrigin({ taskId: ownerTaskId, resultId: item.id, workspaceRoot, sourceSnapshotKey, baseResultRevision: ownerRevision });
        proposalSourceKey = sourceSnapshotKey;
      }
      let handoff = buildIntelligenceHandoff(item, resultSnapshot, workspaceRoot);
      if (handoff.destination === "proposals" && proposalSourceKey && !current.manualItemIds.includes(item.id)) {
        const structured = await prepareCommercialTaskProposal({ data: handoff.data, item, items: itemsRef.current, sources: resultSnapshot, sourceSnapshotKey: proposalSourceKey });
        if (!mounted.current || taskEpoch !== epoch.current) return;
        checkLiveResult();
        handoff = { ...handoff, data: structured.data };
      }
      if (handoff.destination === "proposals" && provenanceSnapshot?.projectedItemId === item.id) {
        if (!validProposalQuoteProvenance(provenanceSnapshot) || provenanceSnapshot.sourceSnapshotKey !== proposalSourceKey
          || provenanceSnapshot.selections.some(selection => !item.sourceIds.includes(selection.sourceId))) throw new Error("Журнал участия ИИ не соответствует источникам текущего результата. Повторно подготовьте КП.");
        // This is the original run's PRIVATE history, not an endorsement of
        // manual edits or current fields. Untrusted model/manual JSON cannot
        // create it through the public handoff schema.
        handoff = { ...handoff, data: { ...handoff.data, analysisProvenance: structuredClone(provenanceSnapshot) } };
      }
      const fresh = await getWorkspaceInfo();
      if (!mounted.current) return;
      if (taskEpoch !== epoch.current) return;
      if (!fresh.editor || fresh.root !== workspaceRoot || accessRef.current.workspaceRoot !== workspaceRoot || !accessRef.current.access.editor || networkAccessIsPaused()) throw new Error("Доступ к редактированию изменился. Проверьте режим и рабочую папку.");
      // A completed analysis can replace the result while the access check is
      // still in flight. Never open a superseded card or reuse its old ACK.
      checkLiveResult();
      onTransfer(handoff.destination === "proposals" ? { ...handoff, taskOrigin } : handoff);
      if (handoff.destination === "proposals" && taskOrigin) {
        proposalTransferOrigins.current.set(item.id, taskOrigin);
        setNotice("Запрошено открытие черновика КП. Открытие, сохранение и создание файла подтверждаются редактором отдельно; условия требуют проверки. Остальные результаты остаются в окне ИИ.");
      } else {
        setOpenedItems((previous) => [...new Set([...previous, item.id])]); setNotice(`Открыт ${incompleteDraft ? "неполный " : ""}черновик: ${destinationLabels[item.destination]}. ${incompleteDraft ? "Оставшиеся вопросы не решены автоматически. " : ""}Сохраните его в карточке. Остальные результаты остаются в окне ИИ.`);
      }
    } catch (reason) { if (mounted.current) setError(errorMessage(reason)); }
    finally { transferPending.current = false; if (mounted.current) setTransferring(null); }
  };
  const reset = () => {
    setChatTask(undefined);
    setWholeProposal(null); setWholeProposalOpen(false); wholeRunFailureRef.current = null; setWholeRunFailure(null);
    setModelContribution(null);
    quoteProvenanceRef.current = null; setModelQuoteProvenance(null); setAnalysisPartsOpen(false);
    taskId.current = crypto.randomUUID(); itemResultRevisions.current.clear(); proposalTransferOrigins.current.clear();
    pendingOcr.current = null; setScanWithoutText(null);
    failedResponseRef.current = null; setFailedResponse(null); setFailedCopyMessage(""); setRawResponseOpen(false);
    setTaskDestinations([]); setPreparationMethod(null); setInstruction(""); setAnalysisMode("combined");
    cancelPending(); cancelExtraction(); updateSources(() => []); setSourceName(""); setSourceText(""); setRawResponse(""); setItems([]); setResultSources([]); setResultDestinations([]); setAutomaticConditions(null); setSourcePreparation(null); setSourceFactsRequested(false); setManualItemIds([]); setReviewedFindings({}); setOpenedItems([]); setResultStale(false); setEmptyWarning(""); setResponseDetails(null); setAnalysisParts([]); setError(""); setNotice(""); setConfirm(null);
  };
  const requestIncompleteTransfer = (item: IntelligenceItem) => {
    const confirmationEpoch = epoch.current;
    setConfirm({ title: "Открыть черновик с нерешёнными вопросами?", message: "Содержание не считается завершённым. Пропуски и противоречия не исчезнут от этого действия. В редакторе проверьте условия; исходная цена потребует отдельного решения. Сохранение и экспорт выполняются там.", label: "Открыть неполный черновик", run: () => {
      setConfirm(null);
      if (epoch.current !== confirmationEpoch) { setError("Задача изменилась после открытия подтверждения. Проверьте текущий результат и повторите действие."); return; }
      void transfer(item, true);
    } });
  };
  const requestReset = () => {
    if (sources.length || sourceText || rawResponse || items.length || failedResponseRef.current || wholeProposal || wholeRunFailureRef.current || instruction.trim() && instruction !== generatedInstruction(taskDestinations)) setConfirm({ title: "Очистить окно ИИ?", message: "Из этого окна будут удалены источники, задание, выбор результатов, ответы и подготовленные здесь карточки. Полный черновик КП, включая несохранённые ручные правки блоков, ваши дополнения и ответы на уточнения, также будет удалён. Сохранённая диагностика незавершённого полного прохода и копия неразобранного ответа будут удалены. Уже сохранённые карточки в других инструментах останутся.", run: reset });
    else reset();
  };
  const copyPrompt = () => {
    if (clipboard.pending) return;
    if (preparationMethod === "whole-proposal") { setError("У полного черновика отдельные запросы извлечения и проверки. Прежний запрос items не копируется вместо них."); return; }
    if (!taskDestinations.length) { setError("Выберите хотя бы один результат для подготовки."); return; }
    const token = epoch.current;
    setFailedCopyMessage("");
    setManualPrompt("");
    setNotice("");
    setError("");
    let prompt: string;
    try {
      assertResponsePreparationSources(selectedSources);
      prompt = buildGroundedAnalysisInput(effectiveInstruction(), selectedSources, taskDestinations).prompt;
      if (bytes(prompt) > maxTextBytes) throw new Error("Запрос со схемой превышает 2 МБ. Разделите материалы.");
    } catch (reason) { setError(errorMessage(reason)); return; }
    return clipboard.copy(prompt, { onResult: ok => {
      if (!mounted.current || epoch.current !== token) return;
      if (ok) setNotice("Запрос с выбранными текстами и ограничениями фактов скопирован. Буфер обмена содержит тексты документов; передавайте их только выбранному вами сервису.");
      else setManualPrompt(prompt);
    } });
  };
  const copyFailedResponse = () => {
    const retained = failedResponseRef.current, token = epoch.current;
    if (!retained || clipboard.pending) return;
    setFailedCopyMessage("");
    setManualPrompt("");
    setNotice("");
    return clipboard.copy(retained.raw, { onResult: ok => {
      if (!mounted.current || epoch.current !== token || failedResponseRef.current !== retained) return;
      if (ok) {
        setFailedCopyMessage("Исходный неразобранный ответ скопирован без изменений. Он может содержать данные документов; передавайте его только выбранному вами сервису.");
        return;
      }
      const field = failedCopyField.current;
      const details = field?.closest("details");
      if (details) details.open = true;
      field?.focus();
      field?.select();
      setFailedCopyMessage(manualCopyHint);
    } });
  };
  const reviewFinding = (itemId: string, findingId: string, checked: boolean) => {
    cancelPending(); setError(""); const previous = evidenceCurrent.current.reviewedFindings; const next = { ...previous, [itemId]: checked ? [...new Set([...(previous[itemId] || []), findingId])] : (previous[itemId] || []).filter((id) => id !== findingId) }; evidenceCurrent.current = { ...evidenceCurrent.current, reviewedFindings: next }; setReviewedFindings(next);
  };
  const retryAudit = () => { evidenceCurrent.current = { ...evidenceCurrent.current, evidenceState: null }; setEvidenceState(null); setAuditAttempt((previous) => previous + 1); };
  const proposalReceipt = (item: IntelligenceItem): { label: string; staleExport: boolean; operation?: { label: string; attempt?: number; pending: boolean } } | undefined => {
    if (item.destination !== "proposals" || resultStale) return;
    const origin = proposalTransferOrigins.current.get(item.id);
    if (!origin || origin.taskId !== taskId.current || origin.resultId !== item.id || origin.workspaceRoot !== workspaceRoot || origin.baseResultRevision !== itemResultRevisions.current.get(item.id)) return;
    const sessions = taskDocumentSessions.filter((session) => sameTaskDocumentOrigin(session.origin, origin));
    if (sessions.length !== 1) return { label: "Открытие запрошено", staleExport: false };
    const session = sessions[0], progress = projectTaskDocumentSession(session);
    const staleExport = progress.hasStaleExports;
    // Durable receipts and the last attempted operation are independent. A
    // failed/cancelled retry neither erases a real earlier save/file nor makes
    // an old file current after editing.
    const label = progress.exportedCurrent ? progress.savedCurrent ? "Файл создан · Сохранено" : "Файл создан · Изменения не сохранены"
      : progress.savedCurrent ? "Сохранено"
      : progress.changedSinceAcceptance ? `Черновик изменён · Изменения не сохранены${session.saved ? " · Есть предыдущая сохранённая редакция" : ""}`
      : progress.acceptedCurrent && progress.editorAttached ? "Черновик открыт"
      : progress.phase === "released" ? "Черновик закрыт"
      : ["failed", "cancelled"].includes(progress.phase) ? "Черновик не открыт" : "Открытие запрошено";
    const last = session.lastTransition, pending = session.pending;
    let operation: { label: string; attempt?: number; pending: boolean } | undefined;
    if (pending) {
      operation = { label: pending.operation === "save" ? "Сохраняем карточку" : pending.operation === "export" ? "Создаём файл" : "Открываем черновик", attempt: pending.attempt, pending: true };
    } else if (last.phase === "failed" || last.phase === "cancelled") {
      let action = last.phase === "failed"
        ? last.operation === "save" ? "Не удалось сохранить изменения" : last.operation === "export" ? "Не удалось создать файл" : "Не удалось открыть черновик"
        : last.operation === "save" ? "Сохранение карточки отменено" : last.operation === "export" ? "Создание файла отменено" : "Открытие черновика отменено";
      if (last.phase === "failed" && session.saved) action += progress.savedCurrent ? "; сохранённая карточка не потеряна" : "; предыдущая сохранённая редакция не содержит этих правок";
      operation = { label: action, attempt: last.attempt, pending: false };
    }
    return { label, staleExport, ...(operation ? { operation } : {}) };
  };
  const focusReviewField = (itemId: string, field: string) => {
    const id = `iw-${itemId}-`;
    const target = document.getElementById(id + field) || document.getElementById(id + "positions");
    if (!target) return;
    const editor = target.closest<HTMLDetailsElement>(".iw-edit-result");
    if (editor) editor.open = true;
    target.focus();
  };
  const addCoverageText = (item: IntelligenceItem, check: CoverageCheck) => {
    // A retained callback may run twice or after a manual edit. Never rebuild
    // the field from the older card captured by that callback.
    const current = itemsRef.current.find((entry) => entry.id === item.id); if (!current) return;
    const quote = check.evidence.quote.trim(); if (!quote) return;
    const field = check.category === "deadline-time" ? "notes" : "requirements";
    const previous = current.fields[field];
    if (previous !== undefined && (field === "notes" ? typeof previous !== "string" : !Array.isArray(previous))) { setError("Сначала исправьте формат поля, в которое добавляется условие. Исходное значение сохранено."); return; }
    const excerpts = [check.evidence, ...(check.supportingEvidence || [])].filter((entry) => entry.quote.trim());
    let next: IntelligenceFieldValue;
    let added = false;
    if (field === "notes") {
      let note = typeof previous === "string" ? previous : "";
      const append = (value: string) => { note = [note, value].filter(Boolean).join("\n"); added = true; };
      if (!noteContainsCoverageText(note, quote)) append(check.label.trim() ? `${check.label.trim()} — ${quote}` : quote);
      else if (check.status === "uncertain" && check.label.trim() && !noteContainsCoverageText(note, check.label)) append(check.label.trim());
      // A source-wide MSK declaration is a separate genuine quote. Keep it in
      // the note as well as in provenance; do not invent a zone from locale.
      for (const supporting of excerpts.slice(1)) if (!noteContainsCoverageText(note, supporting.quote)) append(supporting.quote.trim());
      next = note;
    } else {
      const requirements = Array.isArray(previous) ? previous : [];
      const present = requirements.some((entry) => coverageTextKey(entry) === coverageTextKey(quote));
      if (!present && Array.from(quote).length > 2000) { setError("Условие длиннее 2000 символов. Разделите его на отдельные точные пункты в поле требований."); return; }
      next = present ? requirements : [...requirements, quote]; added = !present;
    }
    if (typeof next === "string" && Array.from(next).length > 20000) { setError("Примечания превышают 20 000 символов. Добавьте нужный фрагмент вручную."); return; }
    if (Array.isArray(next) && next.length > 100) { setError("В карточке допускается не более 100 требований."); return; }
    const evidence = [...(current.evidence || [])];
    for (const entry of excerpts) if (!evidence.some((claim) => claim.field === field && claim.sourceId === entry.sourceId && claim.fragmentId === entry.fragmentId && claim.quote === entry.quote.trim())) evidence.push({ field, sourceId: entry.sourceId, fragmentId: entry.fragmentId, quote: entry.quote.trim() });
    const sourceIds = [...new Set([...current.sourceIds, ...excerpts.map((entry) => entry.sourceId)])];
    const changed = added || !current.selectedFields.includes(field) || sourceIds.length !== current.sourceIds.length || evidence.length !== (current.evidence || []).length;
    if (changed) editItem(current.id, { fields: { ...current.fields, [field]: next }, selectedFields: [...new Set([...current.selectedFields, field])], sourceIds, evidence });
    setNotice(added ? "Точный текст и подтверждающий контекст добавлены из выбранного источника. Проверьте применимость; локальная проверка запущена заново." : "Эквивалентное условие уже есть — повторная строка не добавлена. Связь с источником проверена.");
  };
  const proposalPositions = (item: IntelligenceItem, itemIndex: number) => {
    const titles = Array.isArray(item.fields.lines) ? item.fields.lines : [];
    const descriptions = Array.isArray(item.fields.lineDescriptions) ? item.fields.lineDescriptions : [];
    const count = Math.max(titles.length, descriptions.length);
    const setPositions = (nextTitles: string[], nextDescriptions: string[], includeDescriptions = true) => editItem(item.id, { fields: { ...item.fields, lines: nextTitles, lineDescriptions: nextDescriptions }, selectedFields: [...new Set([...item.selectedFields, "lines", ...(includeDescriptions ? ["lineDescriptions"] : [])])] });
    const normalizedRows = () => ({ nextTitles: Array.from({ length: count }, (_, index) => titles[index] || ""), nextDescriptions: Array.from({ length: count }, (_, index) => descriptions[index] || "") });
    return <section id={`iw-${item.id}-positions`} tabIndex={-1} className="iw-proposal-positions"><h4>Позиции КП</h4><p className="help-text">Одна SKU или комплектация — одна позиция. Краткое наименование до 200 символов; многострочное описание до 20 000 символов сохраняется целиком. Цены, количества и налоги заполняются в редакторе КП.</p>
      <div className="iw-position-selection">{[["lines", "Позиции КП — без расчёта цен"], ["lineDescriptions", "Описания позиций КП — в том же порядке"]].map(([key, label]) => <label key={key}><input type="checkbox" aria-label={`Передать поле ${label} результата ${itemIndex + 1}`} checked={item.selectedFields.includes(key)} onChange={(event) => editItem(item.id, { fields: item.fields[key] === undefined && event.target.checked ? { ...item.fields, [key]: key === "lines" ? titles : Array.from({ length: titles.length }, (_, index) => descriptions[index] || "") } : item.fields, selectedFields: event.target.checked ? [...new Set([...item.selectedFields, key])] : item.selectedFields.filter((entry) => entry !== key) })} />{label}</label>)}</div>
      {typeof item.fields.lines === "string" && <div className="iw-position-recovery"><p className="iw-field-problem">Наименования пришли одной строкой вместо списка. Проверьте границы комплектаций перед разделением.</p><textarea id={`iw-${item.id}-lines`} aria-label={`Исходные наименования результата ${itemIndex + 1}`} rows={4} maxLength={20000} value={item.fields.lines} onChange={(event) => editItem(item.id, { fields: { ...item.fields, lines: event.target.value } })} /><button type="button" className="secondary" onClick={() => { const value = parseFieldInput(fieldDefinitions.proposals.find((field) => field.key === "lines")!, String(item.fields.lines)); const rows = Array.isArray(value) ? value : []; setPositions(rows, rows.map((_, index) => descriptions[index] || "")); }}>Разделить наименования на позиции</button></div>}
      {typeof item.fields.lineDescriptions === "string" && <div className="iw-position-recovery"><p className="iw-field-problem">Описание пришло строкой. Его переносы не означают отдельные позиции.</p><textarea id={`iw-${item.id}-lineDescriptions`} aria-label={`Исходное описание результата ${itemIndex + 1}`} rows={5} maxLength={20000} value={item.fields.lineDescriptions} onChange={(event) => editItem(item.id, { fields: { ...item.fields, lineDescriptions: event.target.value } })} /><button type="button" className="secondary" onClick={() => { const nextTitles = titles.length ? titles : [""]; setPositions(nextTitles, nextTitles.map((_, index) => index === 0 ? String(item.fields.lineDescriptions) : descriptions[index] || "")); }}>Использовать текст как одно описание</button></div>}
      {Array.from({ length: count }, (_, index) => <div className="iw-proposal-position" key={index}><header><strong>Позиция {index + 1}</strong><div><button type="button" className="secondary" aria-label={`Переместить позицию ${index + 1} вверх результата ${itemIndex + 1}`} disabled={index === 0} onClick={() => { const { nextTitles, nextDescriptions } = normalizedRows(); [nextTitles[index - 1], nextTitles[index]] = [nextTitles[index], nextTitles[index - 1]]; [nextDescriptions[index - 1], nextDescriptions[index]] = [nextDescriptions[index], nextDescriptions[index - 1]]; setPositions(nextTitles, nextDescriptions); }}>↑</button><button type="button" className="secondary" aria-label={`Переместить позицию ${index + 1} вниз результата ${itemIndex + 1}`} disabled={index === count - 1} onClick={() => { const { nextTitles, nextDescriptions } = normalizedRows(); [nextTitles[index + 1], nextTitles[index]] = [nextTitles[index], nextTitles[index + 1]]; [nextDescriptions[index + 1], nextDescriptions[index]] = [nextDescriptions[index], nextDescriptions[index + 1]]; setPositions(nextTitles, nextDescriptions); }}>↓</button><button type="button" className="text-danger" aria-label={`Удалить позицию ${index + 1} результата ${itemIndex + 1}`} onClick={() => { const { nextTitles, nextDescriptions } = normalizedRows(); nextTitles.splice(index, 1); nextDescriptions.splice(index, 1); setPositions(nextTitles, nextDescriptions); }}>Удалить</button></div></header>
        <label>Наименование<input id={`iw-position-${item.id}-${index}-title`} aria-label={`Наименование позиции ${index + 1} результата ${itemIndex + 1}`} type="text" maxLength={200} value={titles[index] || ""} onChange={(event) => { const { nextTitles, nextDescriptions } = normalizedRows(); nextTitles[index] = event.target.value; setPositions(nextTitles, nextDescriptions, item.selectedFields.includes("lineDescriptions")); }} /></label>
        <label>Подробное описание<textarea id={`iw-position-${item.id}-${index}-description`} aria-label={`Описание позиции ${index + 1} результата ${itemIndex + 1}`} rows={5} maxLength={20000} value={descriptions[index] || ""} onChange={(event) => { const { nextTitles, nextDescriptions } = normalizedRows(); nextDescriptions[index] = event.target.value; setPositions(nextTitles, nextDescriptions); }} /></label>
        {Array.from(titles[index] || "").length > 200 && <><p className="iw-field-problem">Наименование слишком длинное. Сохраните подробности в описании, затем вручную укажите краткое название.</p><button type="button" className="secondary" onClick={() => { const { nextTitles, nextDescriptions } = normalizedRows(); const description = [nextDescriptions[index], nextTitles[index]].filter(Boolean).join("\n"); if (Array.from(description).length > 20000) { setError("Описание превышает 20 000 символов."); return; } nextDescriptions[index] = description; setPositions(nextTitles, nextDescriptions); }}>Скопировать длинное наименование в описание</button></>}
      </div>)}
      <button type="button" className="secondary" disabled={count >= 100} onClick={() => { if (count >= 100) return; const { nextTitles, nextDescriptions } = normalizedRows(); setPositions([...nextTitles, ""], [...nextDescriptions, ""]); }}>Добавить позицию КП</button>
      {["lines", "lineDescriptions"].map((key) => { const status = evidenceReport.fields.find((entry) => entry.itemId === item.id && entry.field === key); return status ? <details className={`iw-field-evidence ${status.status}`} key={key}><summary>{key === "lines" ? "Наименования" : "Описания"} — {status.status === "confirmed" ? "найдено в источнике" : "сверить с источником"}</summary><p>{status.message}</p><EvidenceQuotes quotes={status.evidence} /></details> : null; })}
    </section>;
  };

  const localMethodAvailable = taskDestinations.length === 1 && taskDestinations[0] === "proposals";
  const method = preparationMethod === "source-contract" && !localMethodAvailable || preparationMethod === "whole-proposal" && !wholeProposalAvailable ? null : preparationMethod;
  const requestPreparation = () => {
    if (!taskDestinations.length) { requestAnalysis(); return; }
    if (!method) { setError("Выберите способ подготовки: с ИИ или локально по полному договору. Ничего не отправлено."); return; }
    if (method === "source-contract") requestSourceContract(); else requestAnalysis();
  };
  const proposalDisplayTitle = (item: IntelligenceItem) => {
    const candidates = [item.fields.title, item.title, ...(Array.isArray(item.fields.lines) ? item.fields.lines : [])];
    const meaningful = candidates.find((value) => typeof value === "string" && value.trim() && !/^(?:КП|Коммерческое предложение|Коммерческие предложения|Проект коммерческого предложения|Новая карточка — Коммерческие предложения)$/iu.test(value.trim()));
    return typeof meaningful === "string" ? `КП: ${meaningful.trim()}` : "КП — предмет требует уточнения";
  };
  // The compact next step and detailed card share the exact same gates/actions.
  const openActions = (item: IntelligenceItem) => {
    const errors = validateIntelligenceItem(item), manual = manualItemIds.includes(item.id);
    const completion = evidenceReady && evidenceState?.completion ? getItemTaskCompletion(evidenceState.completion, item.id) : undefined;
    const unreviewed = manual ? [] : getBlockingEvidenceFindings(evidenceReport, item, reviewedFindings[item.id] || []);
    return <>{(item.destination !== "proposals" || manual || completion?.canTransferPrepared || !completion?.canOpenIncompleteDraft) && <button type="button" className="primary" disabled={preparingResponse || !canTransfer || Boolean(transferring) || Boolean(errors.length) || (!manual && (!evidenceReady || Boolean(evidenceState?.failed) || unreviewed.length > 0 || !completion?.canTransferPrepared))} onClick={() => void transfer(item)}>{transferring === item.id ? "Проверяем доступ…" : `Открыть черновик: ${destinationLabels[item.destination]}`}</button>}
      {!manual && completion && !completion.canTransferPrepared && completion.canOpenIncompleteDraft && <button type="button" className="secondary" disabled={preparingResponse || !canTransfer || Boolean(transferring) || Boolean(errors.length) || !evidenceReady || Boolean(evidenceState?.failed) || unreviewed.length > 0} onClick={focusBeforeConfirmation(() => requestIncompleteTransfer(item))}>{completion.priceReviewRequired ? "Открыть КП — проверить цену и условия" : "Открыть неполный черновик"}</button>}</>;
  };
  const openAnalysis = () => {
    setMode("analysis");
    setConnectionOpen(false);
    chat?.onOpenAnalysis();
  };
  // Capture this before the chat starts reading files. A late callback must
  // not reuse the previous profile after a connection or task change.
  const importEpoch = epoch.current;
  const importChatMaterials = (
    documents: readonly ChatDocument[], messages: readonly string[], target?: { threadId: string; destination: IntelligenceDestination },
  ) => {
    if (importEpoch !== epoch.current || !mounted.current || !taskToolsAvailable) return;
    const prepare = () => {
      setConfirm(null);
      if (!mounted.current || !taskToolsAvailable || importEpoch !== epoch.current || accessRef.current.workspaceRoot !== workspaceRoot) return;
      if (networkAccessIsPaused() && documents.length) {
        setError("Восстановите связь с общей папкой, чтобы передать вложения из чата.");
        openAnalysis();
        return;
      }
      const { entries, conversation, split } = chatAnalysisSources(sourcesRef.current, documents, messages, !target);
      if (entries.length > maxSources || entries.reduce((total, source) => total + bytes(source.text), 0) > maxSessionSourceBytes) {
        setError("В окне разбора не хватает места для выбранных материалов. Удалите ненужные источники или выберите меньше файлов в чате.");
        openAnalysis();
        return;
      }
      invalidateTask();
      cancelExtraction();
      setScanWithoutText(null);
      updateSources(() => entries);
      const goals = target ? [target.destination] : [];
      setTaskDestinations(goals);
      setPreparationMethod(target ? "model" : null);
      const taskInstruction = generatedInstruction(goals);
      setInstruction(taskInstruction);
      const taskSources = selectedAnalysisSources(entries);
      if (target && taskSources.length) {
        setConnectionOpen(false);
        setChatTask({ ...target, sourceIds: taskSources.map(source => source.id) });
        setMode("chat");
        const instruction = [taskInstruction, chatAnalysisInstruction(conversation, goals)].filter(Boolean).join("\n\n");
        void analyze({ sources: taskSources, destination: target.destination, instruction });
        return;
      }
      setChatTask(undefined);
      setNotice(split
        ? "Крупные файлы разбиты на части. Отмечена первая часть каждого файла. Выберите нужные части и результат разбора."
        : taskSources.length ? "Материалы чата добавлены. Выберите результат и запустите разбор." : "Добавьте текст или файл для разбора.");
      setFocusSources(true);
      openAnalysis();
    };
    const replacement = itemsRef.current.length || running || preparingResponse || extracting || (mode === "analysis" && (sourcesRef.current.length || instruction.trim()));
    const delivery = target && profile.scope !== "local"
      ? `Сервис ${profile.endpoint} получит задание и ваши сообщения из чата.`
        + (documents.length ? " Выбранные документы: " + documents.map(doc => doc.fileName).join(", ") + "." : "")
      : "";
    if (replacement || delivery) {
      setConfirm({
        title: target ? (replacement ? "Подготовить новый черновик?" : "Отправить материалы модели?") : "Открыть материалы чата?",
        message: target
          ? (delivery + (replacement ? " Новый результат заменит предыдущий черновик после успешного разбора. Сохранённые в базе карточки и исходные файлы сохранятся." : "")).trim()
          : "Материалы этого чата заменят предыдущий импорт из переписки. Вручную добавленные источники останутся без отметки. Модель не получит документы до запуска разбора.",
        label: target ? (delivery ? "Отправить и подготовить" : "Подготовить черновик") : "Открыть материалы",
        run: prepare,
      });
    } else prepare();
  };
  const prepareChatDraft = (threadId: string, destination: IntelligenceDestination, question: string, documents: readonly ChatDocument[], messages: readonly string[] = [question]) => {
    importChatMaterials(documents, messages, { threadId, destination });
  };
  const resultSection = (<section id="iw-results" className="surface iw-results"><div className="iw-section-heading"><span className="iw-step">3</span><div><h3>Проверка и распределение</h3><p>Сверьте отмеченные значения и откройте черновик.</p></div></div>
      {sourcePreparation?.origin === "source-contract" && <p className="notice" role="status">Локальный проект по тексту договора. Модель в его подготовке не использовалась; её прежний ответ, если был, оставлен в технических подробностях. Это не подтверждение готовности документа к отправке.</p>}
      {modelContribution?.fields === 0 && <p className="notice warning" role="status" aria-label="Пустой исходный ответ">Исходный ответ не содержал заполненных полей, кроме возможного общего заголовка. Это не успешное извлечение моделью. Последующее локальное дополнение, ручные правки и покрытие текста ниже не меняют этот результат.</p>}
      <ProposalAnalysisProvenance value={modelQuoteProvenance} />
      {(sourcePreparation?.limited || automaticConditions?.limited) && <p className="notice warning" role="status">Разбор источников выполнен не полностью. Проверьте журнал подготовки; такой результат не считается завершённым.</p>}
      {auditItems.length > 0 && !evidenceReady && <div className="iw-audit-progress" role="status"><span className="iw-spinner" aria-hidden="true" />Проверяем значения и обязательные условия по выбранным текстам. Передача результатов ИИ станет доступна после проверки.</div>}
      {auditItems.length > 0 && evidenceReady && evidenceState?.failed && <div className="notice error" role="alert">Локальную проверку фактов не удалось завершить. Результаты сохранены; передача ИИ-карточек пока недоступна.<button type="button" className="secondary" onClick={retryAudit}>Повторить проверку фактов</button></div>}
      {resultStale && items.length > 0 && <div className="notice warning" role="status">Задание, источники или ответ изменены. Ниже остаётся предыдущий разобранный результат со своим снимком источников. Повторите анализ или разбор ответа для новых данных.</div>}
      {items.length ? <div className="iw-cards">{items.map((item, index) => {
        const errors = validateIntelligenceItem(item);
        const sourceNames = item.sourceIds.map((id) => resultSources.find((source) => source.id === id)?.name).filter(Boolean);
        const manual = manualItemIds.includes(item.id);
        const taskCompletion = evidenceReady && evidenceState?.completion ? getItemTaskCompletion(evidenceState.completion, item.id) : undefined;
        const cardFindings = evidenceReport.findings.filter((finding) => finding.itemId === item.id && (!finding.field || item.selectedFields.includes(finding.field)));
        const manuallyReviewed = cardFindings.filter((finding) => finding.severity === "blocking" && (reviewedFindings[item.id] || []).includes(finding.id)).length;
        const coverage = evidenceReport.coverage.filter((check) => check.itemIds.includes(item.id));
        const receipt = proposalReceipt(item);
        return <details className="iw-card" id={`iw-result-${item.id}`} data-destination={item.destination} key={item.id} open={items.length === 1}>
          <summary><span className="iw-card-index">{index + 1}</span><span><strong>{item.destination === "proposals" ? proposalDisplayTitle(item) : item.title || destinationLabels[item.destination]}</strong><small role={receipt ? "status" : undefined} aria-live={receipt ? "polite" : undefined}>{destinationLabels[item.destination]} · полей: {item.selectedFields.length}{receipt ? ` · ${receipt.label}` : item.destination !== "proposals" && openedItems.includes(item.id) ? " · черновик открыт" : ""}</small></span></summary>
          <div className="iw-card-body">
          {!manual && <ResultReview item={item} index={index} findings={cardFindings} coverage={coverage}
            reviewed={reviewedFindings[item.id] || []} onReview={(id, checked) => reviewFinding(item.id, id, checked)}
            onAddCoverage={(check) => addCoverageText(item, check)} onEditField={(field) => focusReviewField(item.id, field)}
            onExcludeField={(field) => {
              const current = itemsRef.current.find((entry) => entry.id === item.id);
              if (current?.selectedFields.includes(field)) editItem(item.id, { selectedFields: current.selectedFields.filter((key) => key !== field) });
            }} />}
          {!manual && taskCompletion && <details className="iw-review-secondary"><summary>Полнота карточки</summary>
            <ItemTaskCompletionSummary report={evidenceState?.completion} item={taskCompletion} />
          </details>}
          {receipt && <p className="help-text iw-document-progress" aria-label="Условия и состояние документа КП">Условия требуют проверки. Сохранение и создание файла не означают готовность к отправке.{receipt.staleExport ? " Файл предыдущей редакции устарел." : ""}</p>}
          {receipt?.operation && <p className={receipt.operation.pending ? "help-text iw-document-operation" : "notice warning iw-document-operation"} role="status" aria-live="polite" aria-label={`Последнее действие с документом КП результата ${index + 1}`}>{receipt.operation.label}{receipt.operation.attempt !== undefined ? ` · попытка ${receipt.operation.attempt}` : ""}.</p>}
          {item.destination === "proposals" && <ProposalContentPreview item={item} />}
          <details className="iw-cited-sources"><summary>Источники карточки ({sourceNames.length})</summary><p className="help-text">Выберите документы, которые относятся к этой карточке.</p>{manuallyReviewed > 0 && <p className="notice warning" role="status" aria-label={`Предупреждение о сбросе подтверждений результата ${index + 1}`}>Изменение источников этой карточки сбросит ручные подтверждения: {manuallyReviewed}. Потребуется повторная сверка.</p>}{resultSources.length ? resultSources.map((source) => <label key={source.id}><input type="checkbox" aria-label={`Источник ${source.name} для результата ${index + 1}`} checked={item.sourceIds.includes(source.id)} onChange={(event) => editItem(item.id, { sourceIds: event.target.checked ? [...new Set([...item.sourceIds, source.id])] : item.sourceIds.filter((id) => id !== source.id) })} />{source.name}</label>) : <p className="help-text">Исходные документы для этой карточки не заданы.</p>}</details>
          {manual && <p className="help-text">Ручная карточка: сведения вводите и проверяете самостоятельно. Автоматические выводы ИИ сюда не подставляются.</p>}
          <SourceFactsDesk item={item} sources={resultSources} inventory={sourceFacts.inventory} pending={sourceFacts.pending} failed={sourceFacts.failed} onRequest={() => setSourceFactsRequested(true)} onRetry={sourceFacts.retry} onApply={(patch) => {
            if (!mounted.current || itemsRef.current.find((entry) => entry.id === item.id) !== item) throw new Error("Карточка изменилась. Повторите действие для текущих значений.");
            editItem(item.id, patch);
            setNotice("Сведения из источника добавлены только в черновик. Исходный ответ не изменён. Повторно проверьте замечания перед передачей.");
          }} />
          <details className="iw-edit-result" open={manual || undefined}><summary>Поля карточки</summary>
          <label>Название результата<input aria-label={`Название результата ${index + 1}`} value={item.title} maxLength={200} onChange={(event) => editItem(item.id, { title: event.target.value })} /></label><div className="iw-field-grid">{fieldDefinitions[item.destination].filter((field) => item.destination !== "proposals" || !["lines", "lineDescriptions"].includes(field.key)).map((field) => {
            const value = item.fields[field.key]; const enabled = item.selectedFields.includes(field.key);
            const setValue = (next: IntelligenceFieldValue) => editItem(item.id, { fields: { ...item.fields, [field.key]: next }, selectedFields: [...new Set([...item.selectedFields, field.key])] });
            const problem = value === undefined ? undefined : intelligenceFieldError(field, value);
            const setInput = (input: string) => { try { setValue(parseFieldInput(field, input)); } catch { setValue(input); } };
            const inputId = `iw-${item.id}-${field.key}`;
            const problemId = `${inputId}-problem`;
            const evidence = evidenceReport.fields.find((entry) => entry.itemId === item.id && entry.field === field.key);
            return <div className={`iw-field ${enabled ? "" : "iw-field-unselected"} ${problem ? "iw-field-invalid" : ""}`} key={field.key}>
              <div className="iw-field-heading"><input type="checkbox" aria-label={`Передать поле ${field.label} результата ${index + 1}`} checked={enabled} onChange={(event) => editItem(item.id, { fields: event.target.checked && value === undefined ? { ...item.fields, [field.key]: field.kind === "list" ? [] : "" } : item.fields, selectedFields: event.target.checked ? [...item.selectedFields, field.key] : item.selectedFields.filter((key) => key !== field.key) })} /><label htmlFor={inputId}>{field.label}</label></div>
              {field.kind === "choice" ? <select id={inputId} aria-invalid={Boolean(problem && enabled)} aria-describedby={problem ? problemId : undefined} value={String(value ?? "")} onChange={(event) => setInput(event.target.value)}><option value="">Не указано</option>{problem && value !== undefined && <option value={String(value)}>Из ответа: {String(value)}</option>}{field.options?.map((option) => <option key={option} value={option}>{option === "external" ? "Внешняя компания" : option === "internal" ? "Внутренняя компания" : option}</option>)}</select>
                : field.kind === "list" ? <textarea id={inputId} aria-invalid={Boolean(problem && enabled)} aria-describedby={problem ? problemId : undefined} maxLength={200000} rows={3} value={fieldInputValue(value)} placeholder="Каждый пункт с новой строки" onChange={(event) => setInput(event.target.value)} />
                  : field.kind === "text" ? <textarea id={inputId} aria-invalid={Boolean(problem && enabled)} aria-describedby={problem ? problemId : undefined} maxLength={20000} rows={2} value={fieldInputValue(value)} onChange={(event) => setInput(event.target.value)} />
                    : field.kind === "number"
                      ? <GroupedNumberInput id={inputId} aria-invalid={Boolean(problem && enabled)} aria-describedby={problem ? problemId : undefined} maxLength={20000} value={fieldInputValue(value)} placeholder="Например: 1 500,50" onValueChange={setInput} />
                      : <input id={inputId} type="text" aria-invalid={Boolean(problem && enabled)} aria-describedby={problem ? problemId : undefined} maxLength={20000} value={fieldInputValue(value)} placeholder={field.kind === "date" ? "ГГГГ-ММ-ДД" : undefined} onChange={(event) => setInput(event.target.value)} />}
              {problem && <p id={problemId} className="iw-field-problem">{problem} {enabled ? "Исправьте значение или снимите отметку передачи этого поля." : "Поле не будет передано."}</p>}
              {item.destination === "staff" && field.key === "certificates" && <StaffCertificateSummary item={item} sources={resultSources} />}
              {item.destination === "proposals" && field.key === "deliveryTerms" && <p className="help-text">Публичные условия: попадут в выгружаемое КП.</p>}
              {item.destination === "proposals" && field.key === "internalNote" && <p className="help-text">Внутренняя заметка: не выгружается в КП.</p>}
              {evidence && <details className={`iw-field-evidence ${evidence.status}`}><summary>{evidence.status === "confirmed" ? "Найдено в источнике" : "Сверить с источником"}</summary><p>{evidence.message}</p><EvidenceQuotes quotes={evidence.evidence} /></details>}
              <ProposalQuotedTextRepair item={item} field={field.key} label={field.label} sources={resultSources} disabled={preparingResponse || Boolean(transferring)} onApply={(patch) => {
                if (!mounted.current || itemsRef.current.find(entry => entry.id === item.id) !== item || evidenceCurrent.current.resultSources !== resultSources) throw new Error("Карточка или источники изменились. Повторите сверку для текущего результата.");
                editItem(item.id, patch);
                setNotice("Поле заменено дословными цитатами только в черновике. Исходный ответ ИИ не изменён; смысл и применимость условий требуют повторной проверки.");
              }} />
              {problem && field.kind === "date" && typeof value === "string" && /\d{1,2}:\d{2}/.test(value) && <><p className="help-text">В ответе есть дата со временем. Укажите дату отдельно; время и часовой пояс можно сохранить в примечаниях.</p><button type="button" className="secondary iw-copy-date" onClick={() => {
                const noteKey = item.destination === "proposals" ? "internalNote" : "notes";
                const oldNote = typeof item.fields[noteKey] === "string" ? item.fields[noteKey] as string : "";
                const entry = `${field.label}: ${value}`;
                const note = oldNote.includes(entry) ? oldNote : [oldNote, entry].filter(Boolean).join("\n");
                if (Array.from(note).length > 20000) { setError("Примечания превышают 20 000 символов. Скопируйте время в отдельный фрагмент вручную."); return; }
                editItem(item.id, { fields: { ...item.fields, [noteKey]: note }, selectedFields: [...new Set([...item.selectedFields, noteKey])] });
              }}>Скопировать значение в примечания</button></>}
              {item.destination === "procurement" && field.key === "nmc" && value === 0 && <p className="help-text">Проверьте НМЦ по источнику: нулевая цена строки спецификации не подтверждает начальную цену закупки. Если НМЦ не указана, снимите отметку этого поля.</p>}
              {item.destination === "procurement" && field.key === "publishedDate" && value !== undefined && <p className="help-text">Дата редакции технического задания не является датой публикации закупки.</p>}
            </div>;
          })}</div>{item.destination === "proposals" && proposalPositions(item, index)}</details>{errors.length > 0 && <p className="iw-validation" role="status">{errors.join(" ")}</p>}<footer className="iw-card-actions">{openActions(item)}
          <button type="button" className="text-danger" onClick={focusBeforeConfirmation(() => setConfirm({ title: "Удалить результат?", message: "Эта подготовленная карточка будет удалена из окна ИИ. Данные в общей базе не изменятся.", run: () => { cancelPending(); itemResultRevisions.current.delete(item.id); proposalTransferOrigins.current.delete(item.id); setItems((previous) => previous.filter((entry) => entry.id !== item.id)); setManualItemIds((previous) => previous.filter((id) => id !== item.id)); setConfirm(null); } }))}>Удалить результат</button></footer></div>
        </details>;
      })}</div> : <div className="iw-empty">Результаты появятся после анализа или разбора вставленного ответа. Также можно подготовить карточку вручную.</div>}
      {evidenceReady && !evidenceState?.failed && <TaskCompletionSummary report={evidenceState?.completion} previous={resultStale || Boolean(emptyWarning)} />}
      {(automaticConditions || sourcePreparation || modelContribution) && <details className="iw-review-secondary"><summary>Как подготовлен результат</summary>{modelContribution && <div aria-label="Вклад исходного ответа"><p className="help-text">До локального дополнения: карточек в ответе — {modelContribution.items}, заполненных полей без общего заголовка — {modelContribution.fields}, записей evidence — {modelContribution.evidence}. Это счётчики ответа, а не проверка достоверности или полноты.</p>{modelContribution.destinations.length > 1 && modelContribution.destinations.map(entry => <p className="help-text" key={entry.destination}>{destinationLabels[entry.destination]}: карточек — {entry.items}, полей — {entry.fields}.</p>)}</div>}<AutomaticConditionsSummary receipt={automaticConditions} items={items} /><SourcePreparationSummary receipt={sourcePreparation} items={items} /></details>}
      <details className="iw-review-secondary"><summary>Добавить вручную</summary><div className="iw-actions"><label>Новая карточка<select id="iw-new-destination" value={manualDestination} onChange={(event) => setManualDestination(event.target.value as IntelligenceDestination)}>{destinations.map((destination) => <option key={destination} value={destination}>{destinationLabels[destination]}</option>)}</select></label><button type="button" className="secondary" disabled={items.length >= 100} onClick={() => { if (itemsRef.current.length >= 100) { setError("В одной задаче допускается не более 100 карточек."); return; } cancelPending(); const created = emptyIntelligenceItem(manualDestination); itemResultRevisions.current.set(created.id, ++baseResultRevision.current); const next = [...itemsRef.current, created]; itemsRef.current = next; setItems(next); setManualItemIds((previous) => [...previous, created.id]); if (!resultSources.length) setResultSources(structuredClone(selectedSources)); }}>Добавить карточку вручную</button></div></details>
    </section>);
  const displayedRequest = pending.current;
  const displayedPreparation = preparationPending.current;
  const stopTask = () => {
    // An old chat action must not cancel a newer task, even in the same thread.
    if (!mounted.current || (displayedRequest ? displayedRequest !== pending.current
      : !displayedPreparation || displayedPreparation !== preparationPending.current)) return;
    cancelPending(true);
    setNotice(chatTask ? "Подготовка черновика остановлена." : "Разбор остановлен. Поздний результат не будет добавлен.");
  };
  const progressPanel = (running || preparingResponse) && <div className="iw-analysis-progress">
    <AnalysisProgress startedAt={analysisStartedAt}>
      {preparingResponse ? "Подготавливаем результат и проверяем исходные материалы…" : analysisProgress}
    </AnalysisProgress>
    {showChat && !chatTask && <button type="button" className="secondary" onClick={openAnalysis}>Открыть разбор</button>}
    <button type="button" className="secondary" onClick={stopTask}>{!showChat && !preparingResponse ? "Остановить запрос" : "Остановить разбор"}</button>
  </div>;
  // Reuse only the approved chat snapshot. A source, profile or task edit
  // invalidates this reference synchronously, including retained callbacks.
  const retry = retryChat.current;
  const retryDraft = () => {
    if (!mounted.current || !retry || retry !== retryChat.current || chatTaskOwner.current !== chatTask
      || retry.root !== accessRef.current.workspaceRoot || !taskToolsAvailable || pending.current || preparationPending.current) return;
    if (networkAccessIsPaused() && sourcesRef.current.some(source => source.selected && source.filePath)) {
      setError("Восстановите связь с общей папкой, чтобы повторить разбор вложений.");
      return;
    }
    void analyze(retry.input);
  };
  const dismissChatTask = () => {
    // Deleting an unrelated chat or resolving an older deletion after a new
    // task started must never clear the active task or a manually added source.
    if (!chatTask || chatTaskOwner.current !== chatTask) return;
    const owns = (entry: { id: string }) => chatTask.sourceIds.includes(entry.id);
    cancelPending();
    setChatTask(undefined);
    updateSources(entries => entries.filter(entry => !entry.fromChat || !owns(entry)));
    if (failedResponseRef.current?.sources.some(owns)) {
      failedResponseRef.current = null;
      setFailedResponse(null);
      setFailedCopyMessage("");
    }
    if (analysisChatSource.current && chatTask.sourceIds.includes(analysisChatSource.current)) {
      analysisChatSource.current = undefined;
      setAnalysisParts([]);
      setResponseDetails(null);
      if (analysisParts.some(part => part.text === rawResponse)) setRawResponse("");
    }
    if (resultSources.some(owns)) {
      const manual = itemsRef.current.filter(item => manualItemIds.includes(item.id));
      itemsRef.current = manual;
      setItems(manual);
      setResultSources([]); setResultDestinations([]); setModelContribution(null);
      setAutomaticConditions(null); setSourcePreparation(null); setSourceFactsRequested(false);
      setModelQuoteProvenance(null); setReviewedFindings({}); setOpenedItems([]); setResultStale(false);
    }
    setEmptyWarning(""); setError(""); setNotice("");
  };
  const chatTaskContent = chatTask && {
    threadId: chatTask.threadId,
    onCancel: stopTask,
    onDismiss: dismissChatTask,
    content: showChat && <section className="iw-chat-task" aria-label="Черновик из чата">
      <header><strong>{destinationLabels[chatTask.destination]}</strong>
        <button type="button" className="secondary" onClick={openAnalysis}>Настройки разбора</button>
      </header>
      {progressPanel || ((error || emptyWarning) ? <p className="iw-chat-error" role="alert">{error || emptyWarning}</p>
        : items.length > 0 && !resultStale ? <>
          {!canTransfer && <div className="notice warning" role="status">
            {network.phase !== "connected" ? "Чтобы открыть карточку, восстановите связь с общей папкой." : "В режиме просмотра можно проверить данные. Для открытия карточки включите режим редактора."}
            {onSettings && <button type="button" className="secondary" onClick={onSettings}>Настройки доступа</button>}
          </div>}
          {resultSection}
        </> : notice ? <p role="status">{notice}</p> : null)}
      {!progressPanel && retry && retry.root === workspaceRoot &&
        <button type="button" className="secondary" disabled={!taskToolsAvailable || extracting} onClick={retryDraft}>Повторить разбор</button>}
    </section>,
  };
  return <div className={`module-stack intelligence-workbench${showChat && !connectionOpen ? " iw-chat-mode" : ""}`} data-active={active} {...localAttributes}>
    {chat && taskToolsAvailable && !chat.docked && <div className="iw-view-switch" role="group" aria-label="Режим работы с ИИ">
      <button type="button" className="secondary" aria-pressed={mode === "chat"} onClick={() => { setMode("chat"); setConnectionOpen(false); }}>Чат</button>
      <button type="button" className="secondary" aria-pressed={mode === "analysis"} onClick={() => { setMode("analysis"); setConnectionOpen(false); }}>Разбор документов</button>
    </div>}
    <section className="iw-connection surface">
      <div className="iw-connection-banner">
        <div className="iw-connection-summary">
          <div className="iw-current-connection"><strong title={modelName || undefined}>{(modelName.startsWith("hf:") ? modelName.split("/")[1]?.replace(/-GGUF$/iu, "") : modelName) || modelName || "Модель не выбрана"}</strong>
            {taskToolsAvailable && <span className="iw-model-connected" role="status">Модель подключена</span>}
            <span className="help-text">{scopes[profile.scope]} · {protocols[profile.protocol]}</span>
          </div>
          <div className="iw-connection-actions">
            {connectionOpen && taskToolsAvailable && !connectionBusy && <button type="button" className="primary" onClick={() => { setConnectionOpen(false); if (!showChat) setFocusSources(true); }}>{showChat ? "Перейти в чат" : "Перейти к задаче"}</button>}
            <button type="button" className="secondary" aria-expanded={connectionOpen} onClick={() => setConnectionOpen(!connectionOpen)}><ToolIcon name="settings" width={16} height={16} />{connectionOpen ? "Свернуть подключение" : "Настроить подключение"}</button>
            <button type="button" className="secondary" hidden={!taskToolsAvailable || showChat} onClick={focusBeforeConfirmation(requestReset)}>Новая задача</button>
          </div>
        </div>
        {connectionBusy ? <div className="iw-progress" role="status">
          <span className="iw-spinner" aria-hidden="true" />
          {connectionPhase === "catalog" ? "Получаю список моделей…" : profile.scope === "local"
            ? "Жду пробный ответ. Первый запуск модели может занять несколько минут."
            : "Жду пробный ответ модели…"}
          <button type="button" className="secondary" onClick={() => cancelConnection("Проверка остановлена. Можно повторить её в любое время.")}>Остановить проверку</button>
        </div> : connectionMessage && (connectionOpen || !taskToolsAvailable)
          ? <p className="iw-connection-message" role="status">{connectionMessage}</p>
          : !taskToolsAvailable && <p className="help-text iw-model-setup">{connectionOpen
            ? "Проверка отправит короткий тестовый запрос без ваших сообщений и файлов."
            : "Настройте подключение и дождитесь пробного ответа модели."}</p>}
      </div>
      {connectionOpen && <div className="iw-connection-editor">
        <div className="iw-profile-row"><label>Сохранённые подключения<select aria-label="Сохранённые подключения" value={profiles.some((entry) => entry.id === profile.id) ? profile.id : ""} onChange={(event) => { const next = profiles.find((entry) => entry.id === event.target.value); if (next) { editProfile(next); setApiKey(""); } }}><option value="">Несохранённое подключение</option>{profiles.map((entry) => <option value={entry.id} key={entry.id}>{entry.name}</option>)}</select></label><button type="button" className="secondary" onClick={() => { editProfile(defaultProfile()); setApiKey(""); }}>Добавить подключение</button></div>
        <div className="iw-profile-row" role="group" aria-label="Подключения Qwen">
          <button type="button" className="secondary" onClick={() => editProfile({ ...defaultProfile(), name: "Qwen через Ollama", model: "qwen3:4b" })}>Qwen через Ollama</button>
          <button type="button" className="secondary" onClick={() => editProfile({ ...defaultProfile(), name: "Qwen в Alibaba Cloud", timeoutSeconds: 120, scope: "external", protocol: "dashscope", endpoint: "", model: "qwen-plus", outputMode: "json" })}>Qwen в Alibaba Cloud</button>
        </div>
        {profile.protocol === "ollama" && /^qwen/iu.test(modelName) && !modelConfirmed && <p className="help-text">Чтобы установить Qwen 3, выполните <code>ollama pull qwen3:4b</code>. Уже установленные модели появятся в списке после проверки подключения.</p>}
        {profile.protocol === "dashscope" && <p className="help-text">Введите базовый адрес и ключ из одной рабочей области Alibaba Cloud Model Studio. Используйте текстовую модель с поддержкой JSON и ответа без потоковой передачи.</p>}
        <div className="iw-form-grid">
          <label>Название<input id="iw-profile-name" value={profile.name} maxLength={100} onChange={(event) => editProfile({ name: event.target.value })} /></label>
          <label>Где работает модель<select aria-label="Где работает модель" value={profile.scope} onChange={(event) => editProfile({ scope: event.target.value as ConnectionProfile["scope"] })}>{Object.entries(scopes).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
          <label>Протокол<select aria-label="Протокол подключения" value={profile.protocol} onChange={(event) => editProfile({ protocol: event.target.value as ConnectionProfile["protocol"], outputMode: event.target.value === "ollama" ? "schema" : "json" })}>{Object.entries(protocols).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
          <label>Адрес сервиса<input id="iw-endpoint" type="url" value={profile.endpoint} maxLength={2048} placeholder={profile.protocol === "dashscope" ? "https://…/compatible-mode/v1" : profile.scope === "local" ? "http://127.0.0.1:11434" : "https://…/v1"} onChange={(event) => editProfile({ endpoint: event.target.value })} /></label>
          <label>Модель<input id="iw-model" ref={modelInputRef} value={profile.model} maxLength={200} placeholder="Проверьте подключение или введите название" onChange={(event) => editProfile({ model: event.target.value })} /></label>
          {models.length > 0 && <label>Доступные модели<select aria-label="Доступные модели" value={modelConfirmed ? modelName : ""} onChange={(event) => {
            const model = models.find((entry) => entry === event.target.value);
            if (model) { editProfile({ model }); void testConnection(model); }
          }}><option value="" disabled>Выберите модель</option>{models.map((model) => <option value={model} key={model}>{model}</option>)}</select></label>}
          <label>Ожидание ответа, секунд<GroupedNumberInput id="iw-timeout" min={5} max={600} value={profile.timeoutSeconds} onValueChange={(numberText) => editProfile({ timeoutSeconds: Number(numberText) })} /></label>
          <label>Формат ответа<select id="iw-output-mode" ref={outputModeRef} value={profile.outputMode || "json"} onChange={(event) => editProfile({ outputMode: event.target.value as ConnectionProfile["outputMode"] })}><option value="schema">По схеме карточек</option><option value="json">Обычный JSON</option></select></label>
          <label className="iw-full">{profile.protocol === "dashscope" ? "Ключ API Alibaba Cloud" : "Ключ доступа, если нужен"}<input id="iw-api-key" type="password" autoComplete="off" value={apiKey} placeholder="Хранится только до закрытия программы" onChange={(event) => { invalidateTask(); cancelConnection(); setVerifiedModel(""); setModels([]); setApiKey(event.target.value); }} /></label>
        </div>
        <details className="iw-review-secondary">
          <summary>О подключении и формате ответа</summary>
          <p className="help-text">Для локального сервиса разрешён HTTP с адресом localhost. Для сети и внешнего сервиса нужен HTTPS. Настройки хранятся на этом компьютере. Ключ доступа действует до закрытия программы.</p>
          <p className="help-text">В режиме «По схеме карточек» сервис получает структуру ответа и допустимые ссылки на документы. В режиме «Обычный JSON» схема остаётся инструкцией в тексте задания, без принудительного ограничения ответа схемой на стороне сервиса. В обоих случаях проверьте результат.</p>
        </details>
        <div className="iw-actions"><button type="button" className="secondary" disabled={connectionBusy} onClick={() => void testConnection()}>{connectionBusy ? "Проверяем…" : "Проверить подключение"}</button><button type="button" className="secondary" onClick={saveProfile}>Сохранить подключение</button>{profiles.some((entry) => entry.id === profile.id) && <button type="button" className="text-danger" onClick={focusBeforeConfirmation(() => setConfirm({ title: "Удалить подключение?", message: `Параметры «${profile.name}» будут удалены только с этого компьютера.`, run: () => { const next = profiles.filter((entry) => entry.id !== profile.id); try { window.localStorage.setItem(profilesKey, JSON.stringify(next)); setProfiles(next); editProfile(next[0] || defaultProfile()); setApiKey(""); setConfirm(null); } catch { setConnectionMessage("Не удалось удалить подключение."); setConfirm(null); } } }))}>Удалить подключение</button>}</div>
      </div>}
    </section>
    {showChat && !connectionOpen && !chatTask && progressPanel}
    {chat && <div className="iw-chat-container" hidden={!showChat || connectionOpen}>
      <IntelligenceChat workspaceRoot={workspaceRoot} profile={profile} apiKey={apiKey} tools={chat.tools}
        attachmentsAllowed={network.phase === "connected"} modelReady={taskToolsAvailable}
        onConfigureModel={() => { setConnectionOpen(true); setModelFocusRequest((value) => value + 1); }} onOpenTool={chat.onOpenTool} onPrepareDraft={prepareChatDraft} onAnalyzeDocuments={importChatMaterials}
        task={chatTaskContent} taskBusy={running || preparingResponse} />
    </div>}
    <div className="iw-task-tools" hidden={!taskToolsAvailable || showChat} inert={!taskToolsAvailable || showChat}>
    {!access.editor && <div className="notice warning" role="status">Можно подготовить и проверить данные. Для открытия карточок в общей базе включите режим редактора.{onSettings && <button type="button" className="secondary" onClick={onSettings}>Настройки доступа</button>}</div>}
    {network.phase !== "connected" && <div className="notice warning" role="status">Связь с общей базой приостановлена. Работа с текстами и подключение к модели доступны; чтение файлов и передача карточек недоступны.</div>}
    {error && error !== (scanWithoutText ? `«${scanWithoutText.name}»: в документе не найден текст. Для скана сначала выполните распознавание в сканере.` : "") && <div className="notice error" role="alert">{error}</div>}{notice && <div className="notice" role="status">{notice}</div>}{emptyWarning && <div className="notice warning" role="status">{emptyWarning}</div>}
    {failedResponse && <section className="notice warning iw-response-recovery" aria-label="Сохранённый неразобранный ответ">
      <strong>Первая сохранённая неуспешная попытка</strong>
      <p>Этот ответ не заменил подготовленные карточки. Следующие попытки не затирают эту копию: она остаётся в памяти окна до новой задачи, её удаления, смены рабочей папки или закрытия программы. Текущий ответ ниже может относиться к другой попытке.</p>
      <p>Формат этой попытки: {failedResponse.format === "schema" ? "по схеме карточек" : failedResponse.format === "json" ? "обычный JSON" : "ручная вставка"}{failedResponse.stage ? ` · этап «${failedResponse.stage}»` : ""}.</p>
      <details><summary>Почему ответ не разобран</summary><p>{failedResponse.message}</p>{failedResponse.issues.length > 0 && <ul>{failedResponse.issues.map((issue, index) => <li key={index}>{sourceReferenceMessage(issue)}</li>)}</ul>}{failedResponse.moreIssues && <p>Показаны первые 12 проблемных ссылок. Полный ответ сохранён без сокращения.</p>}</details>
      <details><summary>Источники этой попытки ({failedResponse.sources.length})</summary><p>Снимок названий и ссылок на момент запроса, без текста документов. Изменения текущих источников его не меняют.</p><ul aria-label="Источники сохранённой попытки">{failedResponse.sources.map((source) => <li key={source.id}><span>{source.name}</span>{source.nameTruncated && <span> · имя сокращено для показа</span>}<code>{source.id}</code></li>)}</ul></details>
      <details open={Boolean(failedResponse.stage) && failedResponse.raw !== rawResponse}><summary>Исходный неразобранный ответ — без изменений</summary><textarea ref={failedCopyField} id="iw-failed-response" aria-label="Исходный неразобранный ответ" rows={6} readOnly value={failedResponse.raw} /></details>
      <div className="iw-actions"><button type="button" className="secondary" disabled={clipboard.pending} onClick={() => void copyFailedResponse()}>Скопировать исходный ответ</button><button type="button" className="secondary" onClick={() => { setConnectionOpen(true); setOutputFocusRequest((value) => value + 1); }}>Настроить ответ по схеме</button><button type="button" className="secondary" onClick={() => { clipboard.reset(); failedResponseRef.current = null; setFailedResponse(null); setFailedCopyMessage(""); }}>Убрать сохранённую копию</button></div>
      {failedCopyMessage && <p role="status">{failedCopyMessage}</p>}
      <p className="help-text">Настройка только открывает выбор формата, не меняет подключение и не отправляет документы. Для повтора проверьте отмеченные сейчас источники и подготовьте результат основной кнопкой задания. Автоматической замены ссылок нет.</p>
    </section>}
    {scanWithoutText && <div className="notice warning iw-ocr-status" role="status" aria-label="Текст не найден"><div><strong>Текст не найден · {scanWithoutText.name}</strong><details><summary>Как работает распознавание</summary><p>Сохраните этот документ в сканере как полный PDF с OCR и верните текст сюда. Материалы задачи останутся; автоматической отправки модели не будет. После распознавания проверьте полноту текста.</p></details></div>{onRecognizeFile && <button type="button" className="secondary" disabled={extracting || network.phase !== "connected"} onClick={() => { if (networkAccessIsPaused() || extractionPending.current !== null) return; const request = { id: crypto.randomUUID(), inputPath: scanWithoutText.inputPath }; pendingOcr.current = { id: request.id, workspaceRoot }; try { onRecognizeFile(request); } catch (reason) { pendingOcr.current = null; setError(errorMessage(reason)); } }}>Распознать этот файл</button>}</div>}
    <div className="iw-workspace-grid">
      <section className="surface iw-sources"><div className="iw-section-heading"><span className="iw-step">1</span><div><h3 ref={sourcesHeading} tabIndex={-1}>Источники</h3><p>В модель отправятся только отмеченные тексты.</p></div></div>
        {manualReviewCount > 0 && <div className="notice warning" role="status" aria-label="Предупреждение о сбросе подтверждений источников">Ручных подтверждений: {manualReviewCount}. Добавление независимого материала сохраняет решения прежнего результата. Изменение выбора, листов или текста источника из его снимка сбросит связанные подтверждения: потребуется повторная сверка; автоматически подтверждения не восстанавливаются.</div>}
        <button type="button" className="secondary iw-add-document" disabled={extracting || network.phase !== "connected"} onClick={() => void addDocument()}><ToolIcon name="folder" />{extracting ? "Извлекаем текст…" : "Добавить PDF, DOC, DOCX или XLSX"}</button>
        {extractionStage && <div className="iw-analysis-progress">
          <AnalysisProgress startedAt={extractionStage.startedAt}>{extractionStage.label}</AnalysisProgress>
          <button type="button" className="secondary" onClick={() => { cancelExtraction(); setNotice("Чтение отменено для этой задачи. Поздний результат не будет добавлен."); }}>Отмена</button>
        </div>}
        <details className="iw-text-entry"><summary>Добавить текст или заметку</summary><div className="iw-text-source"><label>Название источника<input id="iw-source-name" value={sourceName} maxLength={200} placeholder="Например: Техническое задание" onChange={(event) => setSourceName(event.target.value)} /></label><label>Текст<textarea id="iw-source-text" rows={4} maxLength={maxTextBytes} value={sourceText} placeholder="Вставьте текст документа, письма или заметки" onChange={(event) => { if (bytes(event.target.value) > maxTextBytes) setError("Текст одного источника не должен превышать 2 МБ."); else setSourceText(event.target.value); }} /></label><button type="button" className="secondary" disabled={!sourceText.trim() || sources.length >= maxSources} onClick={addTextSource}>Добавить текст</button></div></details>
        {sources.length ? <ul className="iw-source-list">{sources.map((source) => <li key={source.id}>
          <div className="iw-source-line"><label><input type="checkbox" checked={source.selected} aria-label={`Отправить источник ${source.name}`} onChange={(event) => { invalidateTask(source.id); updateSources((previous) => previous.map((entry) => entry.id === source.id ? { ...entry, selected: event.target.checked } : entry)); }} /><strong>{source.name}</strong></label><button type="button" className="icon-button" aria-label={`Удалить источник ${source.name}`} title="Удалить источник" onClick={focusBeforeConfirmation(() => setConfirm({ title: "Удалить источник?", message: `Текст «${source.name}» будет убран из текущей задачи. Подготовленные ранее карточки сохранят свои ссылки на исходный снимок.`, run: () => { invalidateTask(source.id); updateSources((previous) => previous.filter((entry) => entry.id !== source.id)); setConfirm(null); } }))}>×</button></div>
          <small>{formatRussianCount(source.text.length, ["символ", "символа", "символов"])}{source.fragments?.length ? ` · ${formatRussianCount(source.fragments.length, ["фрагмент", "фрагмента", "фрагментов"])}` : ""}</small>
          {source.sheets?.length ? <details className="iw-sheets" open><summary>Листы документа ({source.sheets.filter((sheet) => sheet.included).length} выбрано)</summary><p className="help-text">По умолчанию используются только видимые листы. Скрытые листы могут содержать историю другой закупки; выбирайте их явно. При изменении выбора файл перечитывается целиком.</p>{source.sheets.map((sheet) => <label key={sheet.id}><input type="checkbox" aria-label={`Лист ${sheet.name} источника ${source.name}`} checked={sheet.included} disabled={extracting || network.phase !== "connected" || !source.filePath} onChange={(event) => void selectSheet(source.id, sheet.id, event.target.checked)} />{sheet.name}{sheet.state !== "visible" ? " · скрытый" : ""}</label>)}</details> : null}
          {!source.text.trim() && <p className="iw-source-warning">Нет выбранного непустого текста. Выберите листы: пустой источник в модель не отправляется.</p>}
          <details><summary>Просмотреть текст</summary><textarea aria-label={`Текст источника ${source.name}`} maxLength={maxTextBytes} rows={5} value={source.text} onChange={(event) => editSourceText(source.id, event.target.value)} /></details>{source.warnings.length > 0 && <details className="iw-source-warning"><summary>Есть ограничения {source.warnings.some((warning) => /OCR|распознав/iu.test(warning)) ? "OCR и извлечения" : "извлечения"} · проверьте полноту текста ({source.warnings.length})</summary>{source.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</details>}
        </li>)}</ul> : <div className="iw-empty">Добавьте документы или текст. Общая база автоматически в модель не передаётся.</div>}
      </section>
      <section className="surface iw-task"><div className="iw-section-heading"><span className="iw-step">2</span><div><h3>Задача</h3><p>Выберите, какой результат нужен по выбранным материалам.</p></div></div>
        <TaskGoalPicker selected={taskDestinations} onChange={selectTaskGoals} />
        <details className="iw-request-options"><summary>Уточнить задание</summary>
        <label>Что нужно сделать<textarea id="iw-instruction" rows={3} maxLength={20000} value={instruction} onChange={(event) => { if (event.target.value.length > 20000) { setError("Задание не должно превышать 20 000 символов."); return; } invalidateTask(); setInstruction(event.target.value); }} /></label>
        </details>
        <details className="iw-request-options iw-analysis-options"><summary>Технические параметры разбора</summary>
        {method === "whole-proposal" ? <p className="help-text iw-batch-disclosure" role="note">Каждая исходная единица учитывается в общем плане. Модель извлекает отдельные факты и затем возвращает уточнённые факты с условиями и связями. Рабочий КП открывается после полного прохода, максимум 128 запросов; частичный результат не подставляется. Проверка ИИ может ошибаться.</p> : quoteRouteAvailable ? <p className="help-text iw-batch-disclosure" role="note">Для КП по полному договору модель выбирает целые цитаты последовательными пакетами, с ближайшим контекстом. Документ не отправляется целиком одним большим запросом. Число пакетов появится после проверки объёма; результат устанавливается только после всех пакетов. Такой отбор не гарантирует полноту и может занять время.</p> : <><label className="iw-analysis-mode">Разбор<select id="iw-analysis-mode" value={analysisMode} onChange={(event) => { invalidateTask(); setAnalysisMode(event.target.value as AnalysisMode); }}><option value="combined">Одним запросом</option><option value="by-destination">Отдельно по направлениям</option></select></label>
        {analysisMode === "by-destination" && <p className="help-text iw-batch-disclosure" role="note">Будет {taskDestinations.length} последовательных запросов. Одни и те же выбранные материалы отправятся модели {taskDestinations.length} раз. Это дольше и может увеличить стоимость; точность и полнота не гарантируются. Карточки появятся только после завершения всех этапов.</p>}</>}
        </details>
        <div className="iw-send-summary"><span>{method === "source-contract" ? "Для локальной подготовки" : "К отправке"}: {formatRussianCount(selectedSources.length, ["источник", "источника", "источников"])} · {formatRussianCount(sourceCharacters, ["символ", "символа", "символов"])}</span>{method !== "source-contract" && (profile.scope !== "local" ? <div className="iw-disclosure" role="note"><strong>При подготовке с ИИ тексты будут переданы {profile.scope === "external" ? "внешнему сервису" : "сервису в локальной сети"}:</strong><code>{profile.endpoint || "Адрес не указан"}</code></div> : <details><summary>Параметры запроса ИИ</summary><code>{profile.endpoint || "Адрес не указан"}</code><span>Формат: {profile.outputMode === "schema" ? "по схеме карточек" : "обычный JSON"}</span></details>)}</div>
        {taskDestinations.includes("procurement") && <p className="help-text">В карточках закупок сертификаты и документы заявки автоматически дополнят результат из выбранных источников с сохранением чисел и оговорок. Неоднозначная принадлежность к карточке или лоту останется на проверке.</p>}
        <fieldset className="iw-destinations" disabled={running || preparingResponse || extracting}><legend>Способ подготовки — выберите до запуска</legend>
          <label><input type="radio" name="iw-preparation-method" aria-label="Подготовка с ИИ" checked={method === "model"} onChange={() => setPreparationMethod("model")} />С помощью ИИ — {profile.model || "модель не выбрана"}</label>
          {taskDestinations.length === 1 && taskDestinations[0] === "proposals" && <label><input type="radio" name="iw-preparation-method" aria-label="Полный КП по исходным фактам" checked={method === "whole-proposal"} disabled={!wholeProposalAvailable} onChange={() => setPreparationMethod("whole-proposal")} />ИИ: полный КП по исходным фактам</label>}
          {localMethodAvailable && <label><input type="radio" name="iw-preparation-method" aria-label="Локальная подготовка по полному договору" checked={method === "source-contract"} onChange={() => setPreparationMethod("source-contract")} />Локально по полному договору — без модели</label>}
        </fieldset>
        {taskDestinations.includes("proposals") && !wholeProposalAvailable && <p className="help-text">Для полного КП добавьте полностью извлечённые материалы. Страницы без текста сначала обработайте в сканере с OCR.</p>}
        {(method === "model" || method === "whole-proposal") && modelIssue && <div className="notice warning">{modelName ? modelIssue : "Для способа «С помощью ИИ» сначала выберите модель. Подготовка не запущена."}<button type="button" className="secondary" onClick={() => { setConnectionOpen(true); setModelFocusRequest((value) => value + 1); }}>Настроить модель для ИИ</button></div>}
        {method === "source-contract" && <p className="help-text">Это отдельный локальный способ для единственного полного договора. Используется весь его состав; уточнение задания и ответ модели не применяются. Цена и спорные условия останутся на проверке. Прежний ответ модели не изменится.</p>}
        <div className="iw-actions"><button type="button" className="primary" disabled={running || preparingResponse || extracting || !selectedSources.length || !taskDestinations.length || !method || method !== "source-contract" && (Boolean(modelIssue) || connectionBusy)} onClick={focusBeforeConfirmation(requestPreparation)}>{!taskDestinations.length ? "Выберите результат" : !method ? "Выберите способ подготовки" : method === "source-contract" ? "Подготовить по договору без модели" : method === "whole-proposal" ? "Подготовить полный черновик КП" : taskDestinations.length === 1 ? preparationLabels[taskDestinations[0]] : "Подготовить результаты"}</button></div>
        {!showChat && progressPanel}
        {wholeProposal && <section className="notice" aria-label="Рабочее КП по исходным фактам"><h4>Рабочее КП по исходным фактам</h4><p>Подготовленные факты открыты в обычном рабочем редакторе. Сохранение выполняется в нём. {wholeProposal.root !== workspaceRoot || wholeProposal.epoch !== epoch.current ? "Показан предыдущий снимок задачи." : ""}</p><button type="button" className="secondary" onClick={() => setWholeProposalOpen(value => !value)}>{wholeProposalOpen ? "Свернуть редактор черновика" : "Открыть редактор черновика"}</button></section>}
        {wholeRunFailure && <details className="notice warning" aria-label="Незавершённый полный черновик"><summary>Неуспешный полный проход №{wholeRunFailure.runId} · полученные ответы ({wholeRunFailure.error.capturedParts.length})</summary><p>Сохранена диагностика первого незавершённого прохода. Новая попытка её не заменяет. {wholeRunFailure.error.message} Ответы сохранены без изменения; они не являются готовым КП. Завершение работы провайдера отдельно не подтверждено.</p>{wholeRunFailure.error.coverage && <p>Запросов начато: {wholeRunFailure.error.coverage.requestsAttempted}. Блоков не обработано: {wholeRunFailure.error.coverage.frames.filter(frame => frame.state === "NOT_PROCESSED").length} из {wholeRunFailure.error.coverage.frames.length}. Прохождение проверки структуры не подтверждает точность содержания.</p>}{wholeRunFailure.error.capturedParts.map(part => <details key={part.requestId}><summary>{part.blockId} · {part.kind === "extraction" ? "извлечение" : "проверка"}</summary><pre>{part.raw}</pre></details>)}<button type="button" className="secondary" onClick={() => { wholeRunFailureRef.current = null; setWholeRunFailure(null); }}>Убрать сохранённую диагностику</button></details>}
        {items.some((item) => item.destination === "proposals") && <section ref={preparedResultRef} tabIndex={-1} className="notice iw-prepared-proposals" aria-label="Подготовленные КП — следующий шаг"><h4>Проект подготовлен — проверьте и откройте</h4><p>{sourcePreparation?.origin === "source-contract" ? "Локальный проект по договору, без модели." : "Это подготовленный черновик, не подтверждение успешного извлечения ИИ или готовности к отправке."}{resultStale ? " Показан предыдущий результат; материалы или задание изменены." : ""} Цена, полнота и спорные условия требуют проверки в редакторе.</p>{items.filter((item) => item.destination === "proposals").map((item) => <div key={item.id} data-prepared-item-id={item.id}><strong>{proposalDisplayTitle(item)}</strong><div className="iw-actions">{openActions(item)}<a href={`#iw-result-${item.id}`}>Посмотреть замечания и состав</a></div></div>)}</section>}
        {items.length > 0 && !running && !preparingResponse && <a className="iw-result-link" href="#iw-results">К результату</a>}
        {(analysisMode === "by-destination" || analysisParts.some(part => part.batchId)) && analysisParts.length > 0 && !(wholeRunFailure?.runId === wholeRunSequence.current && analysisParts.some(part => part.batchId?.startsWith("whole:"))) && <details className="iw-analysis-parts" open={analysisPartsOpen} onToggle={event => setAnalysisPartsOpen(event.currentTarget.open)}><summary>{analysisParts.some(part => part.batchId?.startsWith("whole:")) ? "Ответы полного черновика" : analysisParts.some(part => part.batchId) ? "Исходные ответы выбора цитат" : "Ответы по этапам"} ({analysisParts.length})</summary>{analysisPartsOpen && <><p className="help-text">Диагностика отдельных запросов. Частичный результат не заменяет карточки. {analysisParts.some(part => part.batchId?.startsWith("whole:")) ? "Исходные и проверочные факты по всем единицам. Диагностика не заменяет рабочий КП и не подставляет сведения из источника в ответы." : analysisParts.some(part => part.batchId) ? "Это отдельная схема выбора цитат: ответы не преобразуются в выдуманный ответ items и не переписывают поле ручной вставки ниже." : "Поле готового ответа ниже содержит только полностью завершённый результат."}</p>{analysisParts.map((part, index) => <details key={part.batchId || index}><summary>{index + 1}. {part.destinations.map((destination) => destinationLabels[destination]).join(" · ")} · {part.model}</summary><pre>{part.text}</pre></details>)}</>}</details>}
        {responseDetails && <details className="iw-response-technical">
          <summary>Последний ответ · технические подробности</summary>
          <div className="iw-response-metrics"><strong>Последний ответ: {responseDetails.model}</strong>
            {responseDetails.metrics && <>
              <span>Время: {(responseDetails.metrics.elapsedMilliseconds / 1000).toLocaleString("ru", { maximumFractionDigits: 2 })} с</span>
              {responseDetails.metrics.inputTokens !== undefined && <span>На входе: {responseDetails.metrics.inputTokens.toLocaleString("ru")} токенов</span>}
              {responseDetails.metrics.outputTokens !== undefined && <span>На выходе: {responseDetails.metrics.outputTokens.toLocaleString("ru")} токенов</span>}
              {responseDetails.metrics.totalTokens !== undefined && <span>Всего: {responseDetails.metrics.totalTokens.toLocaleString("ru")} токенов</span>}
              {responseDetails.metrics.loadMilliseconds !== undefined && <span>Загрузка модели: {(responseDetails.metrics.loadMilliseconds / 1000).toLocaleString("ru", { maximumFractionDigits: 2 })} с</span>}
            </>}
            {responseDetails.diagnostics && <>
              <span>Протокол: {responseDetails.diagnostics.protocol} · формат: {responseDetails.diagnostics.outputMode}</span>
              <span>Причина завершения сервиса: {responseDetails.diagnostics.completionReason || "не сообщена"}. Завершение генерации не подтверждает полезность ответа.</span>
              <span>Текст запроса: {responseDetails.diagnostics.promptBytes.toLocaleString("ru")} байт · JSON-схема: {responseDetails.diagnostics.schemaBytes === null ? "не отправлялась" : `${responseDetails.diagnostics.schemaBytes.toLocaleString("ru")} байт`} · тело запроса: {responseDetails.diagnostics.requestBodyBytes.toLocaleString("ru")} байт</span>
              <span>Temperature в запросе: {responseDetails.diagnostics.sentTemperature === null ? "не задавалась" : responseDetails.diagnostics.sentTemperature}. Размер контекста и лимит ответа приложение не задаёт; фактические значения сервиса здесь неизвестны.</span>
            </>}
          </div>
        </details>}
        <details className="iw-raw-response" open={Boolean(emptyWarning) || rawResponseOpen} onToggle={(event) => setRawResponseOpen(event.currentTarget.open)}><summary>{method === "whole-proposal" ? "Ручной JSON items — отдельный прежний формат" : "Ответ модели / вставить готовый ответ"}</summary><p className="help-text">{method === "whole-proposal" ? "Это не формат полного черновика по семи областям. Его ответы доступны отдельно по блокам; ручной items не используется для их восстановления. Для прежнего ручного разбора выберите другой способ подготовки." : "Можно использовать ответ другой модели. Нужен JSON с массивом items. Формат и названия полей включены в текст запроса."}</p><textarea id="iw-response" rows={8} maxLength={maxTextBytes} value={rawResponse} placeholder={'{"items": [{"destination": "procurement", "title": "Закупка", "fields": {"name": "…"}}]}'} onChange={(event) => { if (bytes(event.target.value) > maxTextBytes) { setError("Ответ не должен превышать 2 МБ."); return; } cancelPending(); setRawResponse(event.target.value); setResultStale(true); setEmptyWarning(""); setResponseDetails(null); }} /><div className="iw-actions"><button type="button" className="secondary" disabled={method === "whole-proposal" || preparingResponse || !rawResponse.trim() || !taskDestinations.length} onClick={focusBeforeConfirmation(requestParse)}>Разобрать ответ</button><button type="button" className="secondary" disabled={clipboard.pending || method === "whole-proposal" || !taskDestinations.length} onClick={() => void copyPrompt()}>Скопировать запрос для другой модели</button></div>
          {manualPrompt && <div>
            <p className="notice error" role="alert">{manualCopyHint} Запрос содержит тексты документов.</p>
            <textarea id="iw-manual-prompt" aria-label="Запрос для ручного копирования" rows={6} readOnly autoFocus
              value={manualPrompt} onFocus={(event) => event.currentTarget.select()} />
            <button type="button" className="secondary" onClick={() => setManualPrompt("")}>Скрыть запрос</button>
          </div>}
        </details>
      </section>
    </div>
    {wholeProposal && <section hidden={!wholeProposalOpen} aria-label="Работа с полным КП"><ProposalWorkingHost key={wholeProposal.id}
      seed={{ ...wholeProposal.seed, sessionKey: wholeProposal.id }} root={workspaceRoot} taskKey={`facts:${wholeProposal.id}`}
      stale={running || wholeProposal.root !== workspaceRoot || wholeProposal.epoch !== epoch.current} onClose={() => setWholeProposalOpen(false)} /></section>}
    {!showChat && resultSection}
    <p className="help-text iw-session-note">Материалы этой задачи сохраняются при переходе между инструментами, но остаются только в памяти до закрытия программы или смены рабочей папки.</p>
    </div>
    {confirm && <div {...localAttributes}><ConfirmDialog title={confirm.title} message={confirm.message} confirmLabel={confirm.label || "Удалить"} onConfirm={() => {
      if (!mounted.current || confirmOwner.current !== confirm) return;
      confirmOwner.current = null;
      confirm.run();
    }} onClose={() => { confirmOwner.current = null; setConfirm(null); }} /></div>}
  </div>;
}
