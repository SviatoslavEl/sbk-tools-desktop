import { confirmAction } from "../../lib/confirmAction";
import { printablePdfs, ScannerPrintButton } from "./ScannerPrintButton";
import { ScannerArtwork, ScannerSymbol } from "./ScannerArtwork";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { invoke as tauriInvoke, networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { matchesWorkspaceShortcut } from "../../lib/workspaceShortcuts";
import { trackedOperation } from "../../lib/activity";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Dialog } from "../../components/Dialog";
import { droppedDocumentPaths } from "./fileDrop";
import { scannerSourceExtensions, scannerSourceFormats, scannerSourceStem, scannerSourceType } from "./scannerSource";
import { facsimileWidthFromMm, imageDimensions, suggestedFacsimileWidthMm } from "./facsimileSize";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useRecords } from "../../hooks/useRecords";
import { chooseDirectory, chooseOpenPath, chooseOpenPaths, chooseSavePath } from "../../lib/files";
import { copyAttachment, getWorkspaceInfo } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { parseFacsimilePages, type FacsimilePageSelection } from "./facsimilePages";
import { buildOutputPageBlocks, buildOutputPageOrder, type OutputBlockDefinition, type OutputPageMode } from "./outputPages";
import {
  applyGeometryToPages,
  buildFacsimilePlacement,
  buildFacsimilePlacements,
  facsimileAppliesTo,
  facsimileGeometry,
  facsimileInkStyle,
  facsimileOverlayStyle,
  facsimilePreviewGeometry,
  positionFacsimileInRegion,
  selectedFacsimilePages,
  suppressLabelActivation,
  updateFacsimileGeometry,
  type EditableFacsimile,
  type FacsimileGeometry,
} from "./facsimilePreview";
import { buildPageWindow } from "./pageNavigation";
import { ScannerPreviewSession, SOURCE_CHANGED_MESSAGE, type PreviewPreparation, type PreviewResult, type WorkerPreview, type PreparedPreviews } from "./scannerPreviewSession";
import { readPreviewImage, releasePreviewImage } from "./scannerPreviewImages";
import { captureFacsimilePresetForPage, normalizeFacsimilePreset, type FacsimilePresetSettings } from "./facsimilePresets";
import { readCurrentPreview, resumableSplitPlan, runSplitPlan, ScannerSingleFlight, subscribeScannerProgress, type SplitPlan } from "./scannerAsyncOperations";
import { compressionProfile, type CompressionMode } from "./compression";
import { MAX_PREVIEW_ZOOM, MIN_PREVIEW_ZOOM, previewZoomLabel } from "./previewViewport";
import { usePreviewViewport } from "./usePreviewViewport";
import { usePreviewPanelHeight } from "./usePreviewPanelHeight";
import { ScannerPageControls } from "./ScannerPageControls";
import { ScannerConverter } from "./ScannerConverter";
import { PdfAnonymizationDialog } from "./PdfAnonymizationDialog";
import { ScannerPreparationStatus } from "./ScannerPreparationStatus";
import { AnnotationColorPicker } from "./AnnotationColorPicker";
import { PreviewDebounce } from "./previewDebounce";
import { ScannerEditHistory, scannerSettingsKey, SCANNER_DRAFT_KEY, encodeScannerDraft, decodeScannerDraft, validScannerDraftSettings, plannedBatchNames, scannerRetryLabel, type ScannerLocalDraft, type ScannerRetryOperation } from "./scannerEditHistory";
import { annotationColor, DEFAULT_ANNOTATION_COLORS, isColoredAnnotationKind, updateAnnotationColor } from "./annotationColors";
import { ScannerSizeSummary, positiveFileBytes, totalScannerOutputBytes, type ScannerResultSize } from "./ScannerSizeSummary";
import { FacsimileFitSummary } from "./FacsimileFitSummary";
import { belongsToScannerResult, useScannerOperationUi, type ScannerPicker, type ScannerProgress, type ScannerWorkspaceMode } from "./scannerOperationState";
import { IntelligenceOcrBridge, isIntelligenceOcrSha256, type IntelligenceOcrRequest, type IntelligenceOcrReturn } from "./intelligenceOcrBridge";
import {
  facsimileHeight,
  drawnRect,
  moveRect,
  normalizeFacsimile,
  normalizeRect,
  pointerDelta,
  resizeRect,
  rotatePageRect,
  rotationFromPointer,
  type NormalizedRect,
  type ResizeHandle,
} from "./interactiveGeometry";
import { preparePreviewWorker, rememberPreviewUse } from "./previewWarmup";
import "./scanner.css";

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (command === "scanner_run" && ["process", "merge"].includes(String(args?.operation))) return trackedOperation(args?.operation === "merge" ? "Объединение документов" : "Обработка документа сканером", () => tauriInvoke<T>(command, args));
  return tauriInvoke<T>(command, args);
}

const presets = [
  ["Оригинал", "Минимальная обработка"], ["Офисный скан", "Естественный офисный вид"],
  ["Чёткий ч/б", "Максимальная читаемость"], ["Мягкий ч/б", "Спокойные серые тона"],
  ["Цветной скан", "Цвет и лёгкая текстура"], ["Архивный", "Пожелтевшая бумага"],
  ["Контрастный", "Выраженный текст"], ["Экономичный", "Меньший итоговый файл"],
] as const;

interface FacsimileState extends EditableFacsimile {
  id: string;
  applyTo: "current" | "all" | "range";
  pageRange: string;
  pageGeometries: Record<number, FacsimileGeometry>;
  lockedSelection?: FacsimilePageSelection;
  imageAspect: number;
}

interface ScannerRecord { kind: "facsimile-template" | "processing-journal"; relativePath?: string; fileName?: string; facsimilePreset?: FacsimilePresetSettings; inputType?: string; pageCount?: number; preset?: string; ocr?: boolean; status?: string; durationMs?: number; outputSha256?: string; appliedOperations?: string[]; }
interface RedactionState { id: string; page: number; x: number; y: number; width: number; height: number; color: "black" | "white"; }
interface AnnotationState { id: string; kind: "marker" | "stroke" | "blur" | "print_blur"; page: number; x: number; y: number; width: number; height: number; color: string; intensity: number; shape: "rectangle" | "ellipse"; }
interface MergePageItem { id: string; path: string; pageIndex: number; }

type OverlaySelection = { kind: "redaction" | "annotation"; id: string } | null;
type DrawingTool = "redaction" | AnnotationState["kind"];
type DragState =
  | { target: "redaction" | "annotation"; id: string; mode: "move" | ResizeHandle; start: { x: number; y: number }; initial: NormalizedRect }
  | { target: "region"; mode: "move" | ResizeHandle; start: { x: number; y: number }; initial: NormalizedRect }
  | { target: "facsimile"; mode: "move" | "resize" | "rotate"; start: { x: number; y: number }; initial: FacsimileGeometry; center?: { x: number; y: number } }
  | { target: "draw"; tool: DrawingTool; id: string; start: { x: number; y: number } };

type OutputSaveMode = OutputPageMode | "blocks";
interface ScannerEditSnapshot {
  preset: string; pageOrder: number[]; pageRotations: Record<number, number>;
  outputPageMode: OutputSaveMode; outputPageRange: string; outputBlocks: OutputBlockDefinition[];
  facsimile: FacsimileState | null; savedFacsimiles: FacsimileState[]; editingFacsimileId: string;
  activeFacsimilePage: number | null;
  redactions: RedactionState[]; annotations: AnnotationState[];
  dpi: number; quality: number; compressionMode: CompressionMode; ocrEnabled: boolean; ocrLanguages: string; pdfaEnabled: boolean;
}
interface BatchOutcome { inputPath: string; outputPath: string; status: "planned" | "working" | "done" | "error"; error?: string }

const drawingToolLabels: Record<AnnotationState["kind"], string> = {
  marker: "Маркер",
  stroke: "Штрих",
  blur: "Размытие",
  print_blur: "Размытие для печати",
};

const drawingIntensityLabels: Record<AnnotationState["kind"], string> = {
  marker: "Непрозрачность",
  stroke: "Непрозрачность",
  blur: "Сила размытия",
  print_blur: "Сила размытия",
};

function DrawingToolIcon({ kind }: { kind: AnnotationState["kind"] }) {
  if (kind === "marker") return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 15 15 5l4 4L9 19H5v-4Z" /><path d="M4 21h16" /></svg>;
  if (kind === "stroke") return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 18 16-12" /><path d="M5 20h14" /></svg>;
  if (kind === "blur") return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="6" width="16" height="12" rx="2" /><path d="M7 9h10M7 12h10M7 15h10" /></svg>;
  return <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" /><path d="M8 9h8M7 12h10M8 15h8" /></svg>;
}

const initialFacsimile = (path: string, url: string, fileName: string, width = 0.22): FacsimileState => ({
  id: crypto.randomUUID(), imagePath: path, imageUrl: url, fileName, x: 0.62, y: 0.72, width, rotation: 0, opacity: 1,
  removeLightBackground: true, applyTo: "current", pageRange: "", pageGeometries: {},
  placementMode: "manual", region: [0.1, 0.1, 0.8, 0.8], randomSeed: 42, randomRotationDegrees: 0, imageAspect: 3,
});

const resizeLabels: Record<ResizeHandle, string> = { nw: "Изменить размер сверху слева", ne: "Изменить размер сверху справа", sw: "Изменить размер снизу слева", se: "Изменить размер снизу справа" };

function ResizeHandles({ onStart }: { onStart: (handle: ResizeHandle, event: PointerEvent<HTMLButtonElement>) => void }) {
  return <>{(["nw", "ne", "sw", "se"] as const).map((handle) => <button key={handle} className={`geometry-handle ${handle}`} type="button" aria-label={resizeLabels[handle]} onPointerDown={(event) => onStart(handle, event)} />)}</>;
}

function InfoHint({ label, children }: { label: string; children: string }) {
  return <button className="scanner-info" type="button" aria-label={`${label}. ${children}`} onPointerDown={(event) => event.stopPropagation()} onClick={suppressLabelActivation}>i<span className="scanner-info-text" role="tooltip">{children}</span></button>;
}

type ScannerResultAction = "pdf" | "folder" | "reveal";
interface ScannerResultActionError { path: string; action: ScannerResultAction; message: string }

export async function openScannerResult(path: string, action: ScannerResultAction): Promise<ScannerResultActionError | null> {
  try {
    await invoke<void>("open_scanner_output", { path, reveal: action === "reveal" });
    return null;
  } catch (reason) {
    return { path, action, message: String(reason) };
  }
}

export function ScannerResultActionNotice({ failure, onDismiss }: { failure: ScannerResultActionError; onDismiss: () => void }) {
  return <div className="scanner-result-action-error" role="alert">
    <div><strong>{failure.action === "pdf" ? "Не удалось открыть готовый PDF" : "Не удалось открыть папку с результатом"}</strong><p>Результат был сохранён. Повторно обрабатывать документ не нужно. Проверьте доступ к указанному пути или откройте его вручную.</p><span className="scanner-result-path">{failure.path}</span><details><summary>Подробности ошибки открытия</summary><p>{failure.message}</p></details></div>
    <button className="secondary small" type="button" onClick={onDismiss}>Закрыть сообщение</button>
  </div>;
}

export function Scanner({ active = true, intelligenceOcrRequest, onIntelligenceOcrReady, onDismissOcrRequest }: {
  active?: boolean;
  intelligenceOcrRequest?: IntelligenceOcrRequest;
  onIntelligenceOcrReady?: (result: IntelligenceOcrReturn) => void | Promise<void>;
  onDismissOcrRequest?: (id: string) => void;
}) {
  const network = useNetworkAccess();
  const intelligenceOcrBridge = useRef(new IntelligenceOcrBridge());
  const intelligenceOcrRequestRef = useRef(intelligenceOcrRequest);
  intelligenceOcrRequestRef.current = intelligenceOcrRequest;
  const [ocrLoadConfirmation, setOcrLoadConfirmation] = useState<IntelligenceOcrRequest | null>(null);
  const [intelligenceOcrOpening, setIntelligenceOcrOpening] = useState(false);
  const [intelligenceOcrReturning, setIntelligenceOcrReturning] = useState(false);
  const intelligenceOcrBusy = useRef(false);
  const [intelligenceOcrError, setIntelligenceOcrError] = useState("");
  const [, refreshIntelligenceOcr] = useState(0);
  const intelligenceOcrMounted = useRef(true);
  useEffect(() => {
    intelligenceOcrMounted.current = true;
    return () => { intelligenceOcrMounted.current = false; intelligenceOcrBridge.current.invalidate(); };
  }, []);
  useEffect(() => {
    intelligenceOcrBridge.current.invalidate();
    setOcrLoadConfirmation(null); setIntelligenceOcrError(""); refreshIntelligenceOcr((value) => value + 1);
  }, [intelligenceOcrRequest?.id, intelligenceOcrRequest?.inputPath]);
  useEffect(() => {
    if (network.phase !== "connected") { intelligenceOcrBridge.current.invalidate(); refreshIntelligenceOcr((value) => value + 1); }
  }, [network.phase]);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [pendingDroppedPaths, setPendingDroppedPaths] = useState<string[]>([]);
  const dropHandler = useRef<(paths: string[]) => void>(() => undefined);
  useEffect(() => {
    if (!active || !("__TAURI_INTERNALS__" in window)) return;
    let stopped = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (stopped) return;
      setFileDragActive(payload.type === "enter" || payload.type === "over");
      if (payload.type === "drop") dropHandler.current(payload.paths);
    }).then((stop) => { if (stopped) stop(); else unlisten = stop; }).catch((reason) => { if (!stopped) setError(`Перетаскивание файлов недоступно: ${String(reason)}. Используйте кнопку выбора файла.`, workspaceModeRef.current); });
    return () => { stopped = true; unlisten?.(); };
  }, [active]);
  const workspaceAccess = useWorkspaceAccess();
  const templates = useRecords<ScannerRecord>("scanner");
  const [inputPath, setInputPath] = useState("");
  useEffect(() => {
    if (active && !inputPath && network.phase === "connected") preparePreviewWorker();
  }, [active, inputPath, network.phase]);
  const recordedPreviewUse = useRef(false);
  const [documentName, setDocumentName] = useState("");
  const [preset, setPreset] = useState("Офисный скан");
  const [pageIndex, setPageIndex] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [pageOrder, setPageOrder] = useState<number[]>([]);
  const [outputPageMode, setOutputPageMode] = useState<OutputSaveMode>("all");
  const [outputPageRange, setOutputPageRange] = useState("");
  const [outputBlocks, setOutputBlocks] = useState<OutputBlockDefinition[]>([]);
  const [pageRotations, setPageRotations] = useState<Record<number, number>>({});
  const [previewUrl, setPreviewUrl] = useState("");
  const [loadedPreviewUrl, setLoadedPreviewUrl] = useState("");
  const [readyPreviewKey, setReadyPreviewKey] = useState("");
  const [originalUrl, setOriginalUrl] = useState("");
  const [showOriginal, setShowOriginal] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const previewPanel = usePreviewPanelHeight(active, fullscreen);
  const [batchPaths, setBatchPaths] = useState<string[]>([]);
  const [batchPlan, setBatchPlan] = useState<BatchOutcome[]>([]);
  const [splitOutcomes, setSplitOutcomes] = useState<BatchOutcome[]>([]);
  const splitPlan = useRef<SplitPlan | null>(null);
  const documentSaveGate = useRef(new ScannerSingleFlight());
  const filePickerGate = useRef(new ScannerSingleFlight());
  const [batchDirectory, setBatchDirectory] = useState("");
  const [batchPlanning, setBatchPlanning] = useState(false);
  const batchCancelled = useRef(false);
  const [retryOperation, setRetryOperation] = useState<ScannerRetryOperation>("preview");
  const [finalPreview, setFinalPreview] = useState<{ url: string; key: string; page: number } | null>(null);
  const [finalPreviewing, setFinalPreviewing] = useState(false);
  const finalPreviewJob = useRef("");
  const finalPreviewVisit = useRef({ active, epoch: 0 });
  if (finalPreviewVisit.current.active !== active) finalPreviewVisit.current = { active, epoch: finalPreviewVisit.current.epoch + 1 };
  const [mergePaths, setMergePaths] = useState<string[]>([]);
  const [mergePageOrder, setMergePageOrder] = useState<MergePageItem[]>([]);
  const [mergeInspecting, setMergeInspecting] = useState(false);
  const mergeFingerprints = useRef(new Map<string, string>());
  const mergeSaveGate = useRef(new ScannerSingleFlight());
  const [mergeSaving, setMergeSaving] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<ScannerWorkspaceMode>("document");
  const [converterBusy, setConverterBusy] = useState(false);
  const converterDrop = useRef<(paths: string[]) => void>(() => undefined);
  const workspaceModeRef = useRef(workspaceMode);
  workspaceModeRef.current = workspaceMode;
  const [selectedMergePageId, setSelectedMergePageId] = useState("");
  const [mergePreviewUrl, setMergePreviewUrl] = useState("");
  const [mergePreviewAspect, setMergePreviewAspect] = useState(0.707);
  const [mergePreviewing, setMergePreviewing] = useState(false);
  const [previewAspect, setPreviewAspect] = useState(0.707);
  const [previewing, setPreviewing] = useState(false);
  const [ocrEnabled, setOcrEnabled] = useState(false);
  const [ocrLanguages, setOcrLanguages] = useState("rus+eng");
  const [pdfaEnabled, setPdfaEnabled] = useState(false);
  const [dpi, setDpi] = useState(200);
  const [quality, setQuality] = useState(84);
  const [compressionMode, setCompressionMode] = useState<CompressionMode>("balanced");
  const [facsimile, setFacsimile] = useState<FacsimileState | null>(null);
  const [facsimilePresetName, setFacsimilePresetName] = useState("");
  const templateGate = useRef(new ScannerSingleFlight());
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateError, setTemplateError] = useState("");
  const [templateNotice, setTemplateNotice] = useState("");
  const [savedFacsimiles, setSavedFacsimiles] = useState<FacsimileState[]>([]);
  const [editingFacsimileId, setEditingFacsimileId] = useState("");
  const { progress, setProgress, error, failedPicker, setError, resultPath, setResultPath, resultKind, setResultKind, warnings, setWarnings } = useScannerOperationUi(workspaceMode);
  const [activeJob, setActiveJob] = useState("");
  const [resultActionError, setResultActionError] = useState<(ScannerResultActionError & { mode: ScannerWorkspaceMode }) | null>(null);
  const resultActionGeneration = useRef(0);
  useEffect(() => {
    resultActionGeneration.current += 1;
    setResultActionError(null);
    return () => { resultActionGeneration.current += 1; };
  }, [workspaceMode, resultPath, resultKind]);
  const [estimatedOutputBytes, setEstimatedOutputBytes] = useState(0);
  const [originalBytes, setOriginalBytes] = useState(0);
  const [savedResultSize, setSavedResultSize] = useState<ScannerResultSize | null>(null);
  const [pageSizeMm, setPageSizeMm] = useState<[number, number] | null>(null);
  const [ocrConfidence, setOcrConfidence] = useState<number | null>(null);
  const [ocrText, setOcrText] = useState("");
  const [lowConfidenceWords, setLowConfidenceWords] = useState<Array<{ page: number; text: string; confidence: number }>>([]);
  const [redactions, setRedactions] = useState<RedactionState[]>([]);
  const [anonymizationOpen, setAnonymizationOpen] = useState(false);
  const isPdfSource = /\.pdf$/iu.test(inputPath);
  const anonymizing = isPdfSource && redactions.length > 0;
  const [annotations, setAnnotations] = useState<AnnotationState[]>([]);
  const [drawingColors, setDrawingColors] = useState({ ...DEFAULT_ANNOTATION_COLORS });
  const [selectedOverlay, setSelectedOverlay] = useState<OverlaySelection>(null);
  const [drawingTool, setDrawingTool] = useState<DrawingTool | null>(null);
  const effectsPanel = useRef<HTMLDetailsElement | null>(null);
  const currentPreviewKey = `${inputPath}\n${pageIndex}\n${pageRotations[pageIndex] || 0}\n${preset}\n${dpi}\n${quality}\n${compressionMode}`;
  const displayedPreviewUrl = showOriginal && originalUrl ? originalUrl : previewUrl;
  const documentReady = !!inputPath && pageCount > 0 && !!previewUrl && !previewing
    && readyPreviewKey === currentPreviewKey && loadedPreviewUrl === displayedPreviewUrl && !activeJob && !finalPreviewing && !templateBusy;
  const dragState = useRef<DragState | null>(null);
  const activeFacsimilePage = facsimile?.applyTo === "current" && !facsimile.lockedSelection ? pageIndex : null;
  const editSnapshot = useMemo<ScannerEditSnapshot>(() => ({ preset, pageOrder, pageRotations, outputPageMode, outputPageRange, outputBlocks, facsimile, savedFacsimiles, editingFacsimileId, activeFacsimilePage, redactions, annotations, dpi, quality, compressionMode, ocrEnabled, ocrLanguages, pdfaEnabled }), [preset, pageOrder, pageRotations, outputPageMode, outputPageRange, outputBlocks, facsimile, savedFacsimiles, editingFacsimileId, activeFacsimilePage, redactions, annotations, dpi, quality, compressionMode, ocrEnabled, ocrLanguages, pdfaEnabled]);
  const editHistory = useRef(new ScannerEditHistory<ScannerEditSnapshot>());
  const historyDocument = useRef("");
  const [, refreshHistory] = useState(0);
  const dirty = !!inputPath && historyDocument.current === inputPath && editHistory.current.dirty(editSnapshot);
  const [draftEnabled, setDraftEnabled] = useState(false);
  const [draftNotice, setDraftNotice] = useState("");
  const draftRecoveryGate = useRef(new ScannerSingleFlight());
  const draftRecoveryEpoch = useRef(0);
  const [draftRecovering, setDraftRecovering] = useState(false);
  const [recoverableDraft, setRecoverableDraft] = useState<ScannerLocalDraft<ScannerEditSnapshot> | null>(() => {
    try { return typeof sessionStorage === "undefined" ? null : decodeScannerDraft(sessionStorage.getItem(SCANNER_DRAFT_KEY)); } catch { return null; }
  });
  useEffect(() => {
    if (!inputPath || !pageCount) return;
    if (historyDocument.current !== inputPath) {
      historyDocument.current = inputPath; editHistory.current.reset(editSnapshot); refreshHistory((value) => value + 1); return;
    }
    const timer = window.setTimeout(() => { if (!dragState.current) { editHistory.current.record(editSnapshot); refreshHistory((value) => value + 1); } }, 350);
    return () => window.clearTimeout(timer);
  }, [editSnapshot, inputPath, pageCount]);
  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty]);
  useEffect(() => {
    if (!draftEnabled || !inputPath || !pageCount) return;
    let cancelled = false;
    const timer = window.setTimeout(() => { void (async () => {
      if (!await previewSession.current!.verifySource()) throw new Error("Исходный документ изменился, черновик не обновлён.");
      return invoke<string>("scanner_source_revision", { path: inputPath });
    })().then((revision) => {
      if (cancelled) return;
      sessionStorage.setItem(SCANNER_DRAFT_KEY, encodeScannerDraft({ version: 1, inputPath, revision, savedAt: Date.now(), settings: editSnapshot }));
      setDraftNotice("Черновик настроек сохранён в этом окне на 24 часа. Файлы и изображения не копируются.");
    }).catch((reason) => { if (!cancelled) setDraftNotice(`Черновик не сохранён: ${String(reason)}`); }); }, 600);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [draftEnabled, inputPath, pageCount, editSnapshot]);
  const viewport = usePreviewViewport({ active: active && workspaceMode === "document", documentKey: inputPath, aspect: previewAspect, drawing: !!drawingTool, isEditingPage: () => !!dragState.current });
  const { pageElement, stageElement, zoom: previewZoom } = viewport;
  const latestPreviewJob = useRef("");
  const previewDebounce = useRef<PreviewDebounce | null>(null);
  if (!previewDebounce.current) previewDebounce.current = new PreviewDebounce();
  useEffect(() => () => previewDebounce.current?.cancel(), []);
  const latestMergePreviewJob = useRef("");
  const activeJobRef = useRef("");
  const activeJobModeRef = useRef<ScannerWorkspaceMode>("document");
  const [preparation, setPreparation] = useState<PreviewPreparation>({ state: "idle", prepared: 0, total: 0 });
  const previewSession = useRef<ScannerPreviewSession | null>(null);
  if (!previewSession.current) previewSession.current = new ScannerPreviewSession({
    run: (jobId, operation, config) => invoke<WorkerPreview | PreparedPreviews>("scanner_run", { jobId, operation, config }),
    cancel: (jobId) => invoke("scanner_cancel", { jobId }),
    read: readPreviewImage,
    release: releasePreviewImage,
    remove: (path) => invoke("delete_runtime_file", { path }),
    revision: (path) => invoke<string>("scanner_source_revision", { path }),
  }, setPreparation);
  useEffect(() => () => previewSession.current?.clear(), []);
  const intelligenceOcrSettingsKey = scannerSettingsKey(editSnapshot);
  const initialIntelligenceOcrSettings = useRef(intelligenceOcrSettingsKey);
  const intelligenceOcrAutoAttempt = useRef("");
  const intelligenceOcrPreviousSettings = useRef(intelligenceOcrSettingsKey);
  if (intelligenceOcrPreviousSettings.current !== intelligenceOcrSettingsKey) {
    intelligenceOcrBridge.current.clearResult();
    intelligenceOcrPreviousSettings.current = intelligenceOcrSettingsKey;
  }
  const intelligenceOcrUi = useRef({ inputPath, workspaceMode, resultKind, resultPath, settingsKey: intelligenceOcrSettingsKey, ocrEnabled });
  intelligenceOcrUi.current = { inputPath, workspaceMode, resultKind, resultPath, settingsKey: intelligenceOcrSettingsKey, ocrEnabled };
  const currentIntelligenceOcrSource = () => ({ inputPath: intelligenceOcrUi.current.inputPath, sourceGeneration: previewSession.current!.sourceGeneration, sourceFingerprint: previewSession.current!.sourceFingerprint });
  const intelligenceOcrBound = intelligenceOcrBridge.current.isBound(intelligenceOcrRequest, currentIntelligenceOcrSource());
  const intelligenceOcrCandidate = intelligenceOcrBridge.current.candidate(intelligenceOcrRequest, currentIntelligenceOcrSource(), intelligenceOcrUi.current);
  useEffect(() => { previewSession.current?.confirmDisplayed(previewUrl); }, [previewUrl]);
  useEffect(() => {
    if (preparation.state === "changed") {
      intelligenceOcrBridge.current.invalidate();
      setReadyPreviewKey(""); setPreviewUrl(""); setOriginalUrl(""); setLoadedPreviewUrl("");
      setError(SOURCE_CHANGED_MESSAGE, "document");
    }
  }, [preparation.state]);
  const lastFacsimileWidth = useRef(0.22);
  const lastFacsimileWidthMm = useRef<number | null>(null);
  useEffect(() => {
    if (!active) {
      setFullscreen(false); setFileDragActive(false); dragState.current = null;
    }
    if (!active || workspaceMode !== "document") {
      const jobId = finalPreviewJob.current;
      finalPreviewJob.current = "";
      if (jobId) void invoke("scanner_cancel", { jobId }).catch(() => undefined);
      setFinalPreview(null); setFinalPreviewing(false);
    }
  }, [active, workspaceMode]);
  useEffect(() => () => {
    const jobId = finalPreviewJob.current;
    finalPreviewJob.current = "";
    if (jobId) void invoke("scanner_cancel", { jobId }).catch(() => undefined);
  }, []);
  const journal = templates.records.filter((record) => record.payload.kind === "processing-journal").slice(0, 10);

  useEffect(() => subscribeScannerProgress("__TAURI_INTERNALS__" in window, () =>
    listen<{ jobId: string; event: { type: string } & ScannerProgress }>("scanner-progress", ({ payload }) => {
      if (payload.jobId === activeJobRef.current && payload.event.type === "progress") setProgress(payload.event, activeJobModeRef.current);
    }), (reason) => setError(`Не удалось подключить индикатор обработки: ${String(reason)}`, workspaceModeRef.current)), []);

  const facsimileSelection = useMemo(() => {
    if (!facsimile) return { selection: null, error: "" };
    if (facsimile.lockedSelection) return { selection: facsimile.lockedSelection, error: "" };
    try {
      return { selection: parseFacsimilePages(facsimile.applyTo, facsimile.pageRange, pageIndex, pageCount), error: "" };
    } catch (reason) {
      return { selection: null, error: reason instanceof Error ? reason.message : "Некорректный диапазон страниц." };
    }
  }, [facsimile, pageIndex, pageCount]);

  const currentFacsimileGeometry = facsimile ? facsimileGeometry(facsimile, pageIndex) : null;
  const workerFacsimile = facsimile && currentFacsimileGeometry && facsimileSelection.selection
    ? buildFacsimilePlacement({ ...facsimile, ...currentFacsimileGeometry }, facsimileSelection.selection)
    : null;
  const outputPageSelection = useMemo(() => {
    if (!inputPath || !pageCount) return { order: pageOrder, error: "" };
    if (outputPageMode === "blocks") return { order: [] as number[], error: "" };
    try {
      return { order: buildOutputPageOrder(pageOrder, outputPageMode, outputPageRange, pageCount), error: "" };
    } catch (reason) {
      return { order: [] as number[], error: reason instanceof Error ? reason.message : "Некорректный диапазон итогового PDF." };
    }
  }, [inputPath, outputPageMode, outputPageRange, pageCount, pageOrder]);
  const outputBlockSelection = useMemo(() => {
    if (outputPageMode !== "blocks" || !inputPath || !pageCount) return { blocks: [], error: "" };
    try {
      return { blocks: buildOutputPageBlocks(pageOrder, outputBlocks, pageCount), error: "" };
    } catch (reason) {
      return { blocks: [], error: reason instanceof Error ? reason.message : "Некорректные блоки страниц." };
    }
  }, [inputPath, outputPageMode, outputBlocks, pageCount, pageOrder]);
  const compressionTargetRatio = compressionProfile(compressionMode).targetRatio;
  const pageWindow = useMemo(() => buildPageWindow(pageOrder, pageIndex), [pageOrder, pageIndex]);

  const applyPreview = (result: PreviewResult) => {
    setPageCount(result.pageCount);
    setPageOrder((current) => current.length && current.every((index) => index < result.pageCount)
      ? current
      : Array.from({ length: result.pageCount }, (_, index) => index));
    setEstimatedOutputBytes(result.estimatedOutputBytes);
    setOriginalBytes(result.originalBytes);
    setPageSizeMm(result.pageSizePoints
      ? result.pageSizePoints.map((value) => value * 25.4 / 72) as [number, number]
      : null);
    setPreviewUrl(result.previewUrl);
    setOriginalUrl(result.originalUrl);
    setWarnings(result.warnings, "document");
  };

  const makePreview = async (path = inputPath, selectedPreset = preset, selectedPage = pageIndex, rotations = pageRotations, restored?: ScannerEditSnapshot) => {
    previewDebounce.current!.cancel();
    if (!path) return null;
    const settings = {
      inputPath: path,
      preset: selectedPreset,
      pageIndex: selectedPage,
      dpi: restored?.dpi ?? dpi,
      quality: restored?.quality ?? quality,
      pageRotations: rotations,
      compressionMode: restored?.compressionMode ?? compressionMode,
      compressionTargetRatio: restored ? compressionProfile(restored.compressionMode).targetRatio : compressionTargetRatio,
    };
    const readyKey = restored ? `${path}\n${selectedPage}\n${rotations[selectedPage] || 0}\n${selectedPreset}\n${restored.dpi}\n${restored.quality}\n${restored.compressionMode}` : `${path}\n${selectedPage}\n${rotations[selectedPage] || 0}\n${selectedPreset}\n${dpi}\n${quality}\n${compressionMode}`;
    if (!previewSession.current!.isCached(settings)) { setPreviewing(true); setReadyPreviewKey(""); }
    setError("", "document");
    dragState.current = null;
    const jobId = crypto.randomUUID();
    latestPreviewJob.current = jobId;
    try {
      const result = await previewSession.current!.request(settings, jobId);
      if (!result || latestPreviewJob.current !== jobId) return null;
      applyPreview(result);
      if (!recordedPreviewUse.current) {
        rememberPreviewUse();
        recordedPreviewUse.current = true;
      }
      setReadyPreviewKey(readyKey);
      return result;
    } catch (reason) { if (latestPreviewJob.current === jobId) { setRetryOperation("preview"); setError(String(reason), "document"); } return null; }
    finally { if (latestPreviewJob.current === jobId) setPreviewing(false); }
  };

  const restoreEdits = (snapshot: ScannerEditSnapshot, path = inputPath) => {
    setPreset(snapshot.preset); setPageOrder(snapshot.pageOrder); setPageRotations(snapshot.pageRotations);
    setOutputPageMode(snapshot.outputPageMode); setOutputPageRange(snapshot.outputPageRange); setOutputBlocks(snapshot.outputBlocks);
    setFacsimile(snapshot.facsimile); setSavedFacsimiles(snapshot.savedFacsimiles); setEditingFacsimileId(snapshot.editingFacsimileId);
    setRedactions(snapshot.redactions); setAnnotations(snapshot.annotations); setDpi(snapshot.dpi); setQuality(snapshot.quality);
    setCompressionMode(snapshot.compressionMode); setOcrEnabled(snapshot.ocrEnabled); setOcrLanguages(snapshot.ocrLanguages); setPdfaEnabled(snapshot.pdfaEnabled);
    setSelectedOverlay(null); setDrawingTool(null); setFinalPreview(null);
    const candidate = snapshot.activeFacsimilePage ?? pageIndex;
    const selected = snapshot.pageOrder.includes(candidate) ? candidate : snapshot.pageOrder[0] ?? 0;
    setPageIndex(selected); void makePreview(path, snapshot.preset, selected, snapshot.pageRotations, snapshot);
  };
  const undoEdits = (redo = false) => {
    if (workspaceModeRef.current !== "document" || activeJobRef.current || previewing) return;
    const snapshot = editHistory.current.navigate(editSnapshot, redo);
    if (snapshot) restoreEdits(snapshot);
    refreshHistory((value) => value + 1);
  };
  const discardDraft = () => { draftRecoveryEpoch.current += 1; try { sessionStorage.removeItem(SCANNER_DRAFT_KEY); } catch { /* no persistent storage available */ } setRecoverableDraft(null); setDraftEnabled(false); setDraftNotice(""); };
  const recoverDraft = async () => {
    if (!recoverableDraft || activeJobRef.current) return;
    const recoveryEpoch = draftRecoveryEpoch.current;
    let generation = previewSession.current!.sourceGeneration;
    const current = () => intelligenceOcrMounted.current && draftRecoveryEpoch.current === recoveryEpoch && previewSession.current!.sourceGeneration === generation && !activeJobRef.current;
    await draftRecoveryGate.current.run(async () => {
    setDraftRecovering(true);
    try {
      const draft = recoverableDraft;
      if (!validScannerDraftSettings(draft.settings)) throw new Error("Черновик повреждён или несовместим. Документ не заменён; удалите черновик и откройте файл заново.");
      const revision = await invoke<string>("scanner_source_revision", { path: draft.inputPath });
      if (!current()) return;
      if (revision !== draft.revision) throw new Error("Исходный документ изменён. Настройки не применены — откройте документ заново.");
      const images = new Map<string, string>(); let imageBytes = 0;
      const loadFacsimile = async (item: FacsimileState) => {
        let imageUrl = images.get(item.imagePath);
        if (!imageUrl) {
          imageUrl = await invoke<string>("read_binary_file", { path: item.imagePath, maxBytes: 12 * 1024 * 1024 });
          if (!current()) return null;
          imageBytes += imageUrl.length * 2;
          if (imageBytes > 48 * 1024 * 1024) throw new Error("Факсимиле черновика превышают предел памяти 48 МБ. Откройте документ и добавьте нужные изображения заново.");
          images.set(item.imagePath, imageUrl);
        }
        return { ...item, imageUrl };
      };
      const restoredFacsimiles: FacsimileState[] = [];
      for (const item of draft.settings.savedFacsimiles) {
        const restored = await loadFacsimile(item);
        if (!restored || !current()) return;
        restoredFacsimiles.push(restored);
      }
      const restoredActive = draft.settings.facsimile ? await loadFacsimile(draft.settings.facsimile) : null;
      if (!current()) return;
      const snapshot = { ...draft.settings, facsimile: restoredActive, savedFacsimiles: restoredFacsimiles };
      const opening = openDocumentPath(draft.inputPath, true);
      // This explicit open starts the recovery's own source epoch. A later
      // replacement still retires it while its initial preview is pending.
      generation = previewSession.current!.sourceGeneration;
      const loaded = await opening;
      if (!current()) return;
      if (!loaded) { setDraftNotice("Не удалось загрузить документ. Черновик сохранён; исправьте ошибку и повторите восстановление."); return; }
      // Initial opening can re-render once while the file picker's metadata
      // settles. Recovery must still bind edits to the draft's exact revision,
      // not merely to whichever original finished opening most recently.
      const openedRevision = await invoke<string>("scanner_source_revision", { path: draft.inputPath });
      if (!current()) return;
      if (openedRevision !== draft.revision) throw new Error("Исходный документ изменён. Настройки не применены — откройте документ заново.");
      if (!await previewSession.current!.verifySource() || !current()) return;
      historyDocument.current = draft.inputPath;
      // Baseline remains the freshly opened original; restoration is undoable.
      editHistory.current.reset({ ...editSnapshot, pageOrder: Array.from({ length: loaded.pageCount }, (_, index) => index), pageRotations: {}, outputPageMode: "all", outputPageRange: "", outputBlocks: [], facsimile: null, savedFacsimiles: [], editingFacsimileId: "", activeFacsimilePage: null, redactions: [], annotations: [] });
      editHistory.current.record(snapshot); restoreEdits(snapshot, draft.inputPath);
      setRecoverableDraft(null); setDraftEnabled(true); setDraftNotice("Черновик восстановлен. Проверьте итоговый просмотр перед сохранением.");
    } catch (reason) { if (current()) setDraftNotice(String(reason)); }
    finally { if (intelligenceOcrMounted.current) setDraftRecovering(false); }
    });
  };

  useEffect(() => {
    const session = previewSession.current!;
    if (!active || workspaceMode !== "document" || !documentReady || activeJob) {
      session.pause();
      setPreparation({ state: "idle", prepared: 0, total: 0 });
      return;
    }
    session.schedule({ inputPath, preset, pageIndex, dpi, quality, compressionMode, compressionTargetRatio, pageRotations }, pageOrder);
    return () => session.pause();
  }, [active, workspaceMode, documentReady, activeJob, inputPath, preset, pageIndex, dpi, quality, compressionMode, compressionTargetRatio, pageRotations, pageOrder]);

  useEffect(() => {
    if (!inputPath) return;
    return previewDebounce.current!.schedule(() => { void makePreview(inputPath, preset, pageIndex, pageRotations); });
    // Page changes invoke makePreview directly; this effect is only for output-size controls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compressionMode, dpi, quality]);

  const pickFiles = async <T,>(picker: ScannerPicker, choose: () => Promise<T>) => {
    if (activeJobRef.current || mergeInspecting || intelligenceOcrBusy.current) return;
    const generation = previewSession.current?.sourceGeneration;
    const current = () => intelligenceOcrMounted.current && !networkAccessIsPaused()
      && workspaceModeRef.current === workspaceMode && !activeJobRef.current
      && generation === previewSession.current?.sourceGeneration;
    return filePickerGate.current.run(async () => {
      try {
        const selected = await choose();
        if (!current()) return;
        if (failedPicker) setError("", workspaceMode);
        return selected;
      } catch (reason) {
        if (current()) setError(`Проверьте доступ и повторите выбор. ${String(reason)}`, workspaceMode, picker);
      }
    });
  };
  // A native dialog can outlive the source, the current edits or this visit.
  const watchDocument = () => {
    const source = previewSession.current;
    const generation = source?.sourceGeneration;
    const visit = finalPreviewVisit.current.epoch;
    return () => intelligenceOcrMounted.current && !networkAccessIsPaused()
      && !activeJobRef.current && !intelligenceOcrBusy.current
      && previewSession.current === source && source?.sourceGeneration === generation
      && finalPreviewVisit.current.epoch === visit && workspaceModeRef.current === workspaceMode
      && intelligenceOcrUi.current.inputPath === inputPath
      && intelligenceOcrUi.current.settingsKey === intelligenceOcrSettingsKey;
  };
  const chooseDocument = async () => {
    if (intelligenceOcrBusy.current) { setError("Дождитесь завершения загрузки документа для OCR, затем замените файл."); return; }
    if (activeJobRef.current || mergeInspecting) { setError("Дождитесь завершения текущей обработки, затем замените файл."); return; }
    const path = await pickFiles("document", () => chooseOpenPath(`Выберите ${scannerSourceFormats}`, scannerSourceExtensions));
    if (!path) return;
    await openDocumentPath(path);
  };
  const openDocumentPath = async (path: string, preserveRecoveryDraft = false, replacementConfirmed = false) => {
    if (intelligenceOcrBusy.current && !replacementConfirmed) { setError("Дождитесь завершения загрузки документа для OCR, затем замените файл."); return; }
    if (activeJobRef.current || mergeInspecting) { setError("Дождитесь завершения текущей обработки, затем замените файл."); return; }
    const stillCurrent = watchDocument();
    if (dirty && !replacementConfirmed && !(await confirmAction("В документе есть несохранённые изменения. Открыть другой файл и сбросить их? Исходный файл не изменится."))) return false;
    if (dirty && !replacementConfirmed && !stillCurrent()) return false;
    intelligenceOcrBridge.current.invalidate();
    historyDocument.current = ""; setFinalPreview(null);
    splitPlan.current = null; setSplitOutcomes([]); setTemplateError(""); setTemplateNotice("");
    if (!preserveRecoveryDraft) discardDraft(); else setDraftEnabled(false);
    if (finalPreviewJob.current) void invoke("scanner_cancel", { jobId: finalPreviewJob.current }).catch(() => undefined);
    finalPreviewJob.current = ""; setFinalPreviewing(false);
    previewDebounce.current!.cancel();
    setWorkspaceMode("document");
    previewSession.current!.clear();
    setPreparation({ state: "idle", prepared: 0, total: 0 });
    setPageCount(0); setPreviewUrl(""); setOriginalUrl(""); setLoadedPreviewUrl(""); setReadyPreviewKey(""); setPageSizeMm(null); setDrawingTool(null);
    setInputPath(path); setDocumentName(path.split(/[\\/]/).pop() || path); setPageIndex(0); setPageOrder([]); setOutputPageMode("all"); setOutputPageRange(""); setOutputBlocks([]); setPageRotations({}); setResultPath("", "document"); setResultKind("", "document"); setProgress(null, "document"); setWarnings([], "document"); setFacsimile(null); setSavedFacsimiles([]); setEditingFacsimileId(""); setRedactions([]); setAnnotations([]); setSelectedOverlay(null); setOriginalBytes(0); setEstimatedOutputBytes(0); setSavedResultSize(null); setOcrConfidence(null); setOcrText(""); setLowConfidenceWords([]); viewport.resetView();
    return await makePreview(path, preset, 0, {});
  };
  const clearDocument = async () => {
    if (activeJobRef.current || mergeInspecting) return;
    const stillCurrent = watchDocument();
    if (dirty && !(await confirmAction("Сбросить несохранённые изменения документа? Исходный файл не изменится."))) return;
    if (dirty && !stillCurrent()) return;
    intelligenceOcrBridge.current.invalidate();
    historyDocument.current = ""; setFinalPreview(null); discardDraft();
    splitPlan.current = null; setTemplateError(""); setTemplateNotice("");
    if (finalPreviewJob.current) void invoke("scanner_cancel", { jobId: finalPreviewJob.current }).catch(() => undefined);
    finalPreviewJob.current = ""; setFinalPreviewing(false);
    previewDebounce.current!.cancel();
    latestPreviewJob.current = "";
    previewSession.current!.clear();
    setInputPath(""); setDocumentName(""); setPreviewUrl(""); setOriginalUrl(""); setLoadedPreviewUrl(""); setReadyPreviewKey(""); setPreviewing(false); setPageCount(0); setPageOrder([]);
    setResultPath(""); setResultKind(""); setWarnings([]); setProgress(null); setFacsimile(null); setSavedFacsimiles([]); setEditingFacsimileId("");
    setAnnotations([]); setRedactions([]); setSplitOutcomes([]);
    editHistory.current.reset({ ...editSnapshot, pageOrder: [], facsimile: null, savedFacsimiles: [], editingFacsimileId: "", activeFacsimilePage: null, annotations: [], redactions: [] });
    setPreparation({ state: "idle", prepared: 0, total: 0 });
  };
  const loadIntelligenceOcr = async (request: IntelligenceOcrRequest) => {
    if (intelligenceOcrBusy.current || activeJobRef.current || mergeInspecting || documentSaveGate.current.busy || mergeSaveGate.current.busy) return;
    if (request.id !== intelligenceOcrRequestRef.current?.id || request.inputPath !== intelligenceOcrRequestRef.current.inputPath) return;
    if (networkAccessIsPaused()) { setIntelligenceOcrError("Доступ к файлам приостановлен. Возобновите связь с рабочей папкой перед OCR."); return; }
    intelligenceOcrBusy.current = true; setIntelligenceOcrOpening(true); setIntelligenceOcrError("");
    try {
      const current = () => intelligenceOcrMounted.current && !networkAccessIsPaused() && request.id === intelligenceOcrRequestRef.current?.id;
      // A reference saved in chat might point at a newer file at the same path.
      // Verify its digest before replacing any existing scanner work.
      let checkedRevision: string | undefined;
      if (request.fromChat && request.expectedSha256) {
        checkedRevision = await invoke<string>("scanner_source_revision", { path: request.inputPath });
        if (!current()) return;
        const extracted = await invoke<{ sha256: string }>("scanner_run", { jobId: crypto.randomUUID(), operation: "extract",
          config: { protocolVersion: 2, inputPath: request.inputPath } });
        if (!current()) return;
        if (extracted.sha256?.toLowerCase() !== request.expectedSha256.toLowerCase()
            || checkedRevision !== await invoke<string>("scanner_source_revision", { path: request.inputPath })) {
          throw new Error("Вложение изменилось. В чате выберите нужную версию файла на компьютере.");
        }
        if (!current()) return;
      }
      const loaded = await openDocumentPath(request.inputPath, false, true);
      if (checkedRevision && current() && checkedRevision !== await invoke<string>("scanner_source_revision", { path: request.inputPath })) {
        throw new Error("Документ изменился при открытии. Повторите выбор файла.");
      }
      if (!intelligenceOcrMounted.current || networkAccessIsPaused() || request.id !== intelligenceOcrRequestRef.current?.id || request.inputPath !== intelligenceOcrRequestRef.current.inputPath) return;
      if (!loaded || !intelligenceOcrBridge.current.bind(request, { inputPath: request.inputPath, sourceGeneration: previewSession.current!.sourceGeneration, sourceFingerprint: loaded.sourceFingerprint })) {
        setIntelligenceOcrError("Не удалось подтвердить версию документа. Повторите загрузку из запроса ИИ."); return;
      }
      setOcrEnabled(true); setOcrLoadConfirmation(null);
    } catch (reason) { if (intelligenceOcrMounted.current && request.id === intelligenceOcrRequestRef.current?.id) setIntelligenceOcrError(`Не удалось загрузить файл для OCR: ${String(reason)}`); }
    finally { intelligenceOcrBusy.current = false; if (intelligenceOcrMounted.current) { setIntelligenceOcrOpening(false); refreshIntelligenceOcr((value) => value + 1); } }
  };
  const hasWorkingFiles = Boolean(inputPath || batchPaths.length || mergePaths.length);
  useEffect(() => {
    if (!active || !intelligenceOcrRequest || network.phase !== "connected" || intelligenceOcrBusy.current || activeJob || mergeInspecting || finalPreviewing || batchPlanning || converterBusy) return;
    const requestKey = `${intelligenceOcrRequest.id}\n${intelligenceOcrRequest.inputPath}`;
    if (intelligenceOcrAutoAttempt.current === requestKey) return;
    let cancelled = false;
    // Retire StrictMode's first effect before starting file I/O. A cancelled
    // render must not consume the one automatic attempt for the active request.
    void Promise.resolve().then(() => {
      if (cancelled || !intelligenceOcrMounted.current || intelligenceOcrBusy.current || networkAccessIsPaused() || intelligenceOcrRequest.id !== intelligenceOcrRequestRef.current?.id || intelligenceOcrRequest.inputPath !== intelligenceOcrRequestRef.current.inputPath) return;
      intelligenceOcrAutoAttempt.current = requestKey;
      // The preceding AI action already requests OCR. Only an empty scanner
      // with unchanged settings can fulfill it without replacement UI.
      if (!hasWorkingFiles && !recoverableDraft && intelligenceOcrSettingsKey === initialIntelligenceOcrSettings.current) void loadIntelligenceOcr(intelligenceOcrRequest);
    });
    return () => { cancelled = true; };
    // A protected or failed request is retried only by an explicit user action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, intelligenceOcrRequest?.id, intelligenceOcrRequest?.inputPath, network.phase, activeJob, mergeInspecting, finalPreviewing, batchPlanning, converterBusy]);
  const returnIntelligenceOcr = async () => {
    if (intelligenceOcrBusy.current || activeJobRef.current || !onIntelligenceOcrReady || networkAccessIsPaused()) return;
    const candidate = intelligenceOcrBridge.current.candidate(intelligenceOcrRequestRef.current, currentIntelligenceOcrSource(), intelligenceOcrUi.current);
    if (!candidate || candidate.id !== intelligenceOcrCandidate?.id || candidate.outputPath !== intelligenceOcrCandidate.outputPath || candidate.outputRevision !== intelligenceOcrCandidate.outputRevision || candidate.sha256 !== intelligenceOcrCandidate.sha256) return;
    intelligenceOcrBusy.current = true; setIntelligenceOcrReturning(true); setIntelligenceOcrError("");
    try {
      if (!await previewSession.current!.verifySource()) throw new Error("Исходный документ изменился. Повторите OCR актуального файла.");
      if (await invoke<string>("scanner_source_revision", { path: candidate.outputPath }) !== candidate.outputRevision) throw new Error("Сохранённый PDF изменился или был заменён. Сохраните новый результат OCR.");
      if (!intelligenceOcrMounted.current || networkAccessIsPaused()) return;
      const current = intelligenceOcrBridge.current.candidate(intelligenceOcrRequestRef.current, currentIntelligenceOcrSource(), intelligenceOcrUi.current);
      if (!current || current.id !== candidate.id || current.outputPath !== candidate.outputPath || current.sha256 !== candidate.sha256 || activeJobRef.current) return;
      try {
        await onIntelligenceOcrReady({ id: current.id, outputPath: current.outputPath, sha256: current.sha256 });
      } catch (reason) {
        if (intelligenceOcrMounted.current && candidate.id === intelligenceOcrRequestRef.current?.id) {
          setIntelligenceOcrError(`Результат не передан. ${reason instanceof Error ? reason.message : String(reason)}`);
        }
        return;
      }
      intelligenceOcrBridge.current.consume(intelligenceOcrRequestRef.current, currentIntelligenceOcrSource(), intelligenceOcrUi.current);
    } catch (reason) { if (intelligenceOcrMounted.current && candidate.id === intelligenceOcrRequestRef.current?.id) { intelligenceOcrBridge.current.clearResult(); setIntelligenceOcrError(`Результат не передан в ИИ. ${String(reason)}`); } }
    finally { intelligenceOcrBusy.current = false; if (intelligenceOcrMounted.current) { setIntelligenceOcrReturning(false); refreshIntelligenceOcr((value) => value + 1); } }
  };
  const chooseBatch = async () => {
    const paths = await pickFiles("batch", () => chooseOpenPaths("Выберите файлы для пакета", scannerSourceExtensions));
    if (paths?.length) { setWorkspaceMode("document"); setBatchPaths([...new Set(paths)]); setBatchPlan([]); setError("", "document"); setResultPath("", "document"); setResultKind("", "document"); setProgress(null, "document"); }
  };
  const previewMergePage = async (page: MergePageItem) => {
    if (latestMergePreviewJob.current) void invoke("scanner_cancel", { jobId: latestMergePreviewJob.current }).catch(() => undefined);
    const jobId = crypto.randomUUID();
    latestMergePreviewJob.current = jobId;
    setSelectedMergePageId(page.id);
    setMergePreviewing(true);
    setError("", "merge");
    try {
      const response = await invoke<{ outputPath: string; originalPath?: string }>("scanner_run", {
        jobId,
        operation: "preview",
        config: { protocolVersion: 2, inputPath: page.path, expectedSourceFingerprint: mergeFingerprints.current.get(page.path), preset: "Оригинал", pageIndex: page.pageIndex, seed: 42, settings: { dpi: 110, jpeg_quality: 64 }, pageRotations: {}, redactions: [], annotations: [] },
      });
      const url = await readCurrentPreview(response,
        (path) => invoke<string>("read_binary_file", { path, maxBytes: 24 * 1024 * 1024 }),
        (path) => invoke("delete_runtime_file", { path }), () => latestMergePreviewJob.current === jobId);
      if (url !== undefined && latestMergePreviewJob.current === jobId) setMergePreviewUrl(url);
    } catch (reason) {
      if (latestMergePreviewJob.current === jobId) setError(`Не удалось показать выбранный лист: ${String(reason)}`, "merge");
    } finally {
      if (latestMergePreviewJob.current === jobId) setMergePreviewing(false);
    }
  };
  const chooseMerge = async () => {
    if (activeJobRef.current || mergeInspecting || mergeSaveGate.current.busy) return;
    const paths = await pickFiles("merge", () => chooseOpenPaths("Выберите файлы в порядке объединения", scannerSourceExtensions));
    if (paths?.length) await addMergePaths(paths);
  };
  const addMergePaths = async (paths: string[]) => {
    if (activeJobRef.current || mergeInspecting || mergeSaveGate.current.busy) return;
    setWorkspaceMode("merge");
    const newPaths = [...new Set(paths)].filter((path) => !mergePaths.includes(path));
    if (!newPaths.length) return;
    setMergeInspecting(true); setError("", "merge"); setResultPath("", "merge"); setResultKind("", "merge"); setWarnings([], "merge");
    const inspected: MergePageItem[] = [];
    const fingerprints = new Map<string, string>();
    try {
      for (const [fileIndex, path] of newPaths.entries()) {
        const jobId = crypto.randomUUID();
        setActiveJob(jobId); activeJobRef.current = jobId; activeJobModeRef.current = "merge";
        setProgress({ stage: `Определяем страницы: ${path.split(/[\\/]/).pop()}`, currentPage: fileIndex + 1, totalPages: newPaths.length, percent: Math.round(fileIndex / newPaths.length * 100) }, "merge");
        const response = await invoke<{ outputPath: string; originalPath?: string; pageCount: number; sourceFingerprint?: string }>("scanner_run", {
          jobId, operation: "preview", config: { protocolVersion: 2, inputPath: path, preset: "Оригинал", pageIndex: 0, seed: 42, settings: { dpi: 96, jpeg_quality: 50 }, pageRotations: {}, redactions: [], annotations: [] },
        });
        void invoke("delete_runtime_file", { path: response.outputPath }).catch(() => undefined);
        if (response.originalPath) void invoke("delete_runtime_file", { path: response.originalPath }).catch(() => undefined);
        if (!Number.isInteger(response.pageCount) || response.pageCount < 1) throw new Error(`Не удалось определить страницы файла ${path.split(/[\\/]/).pop()}.`);
        if (!response.sourceFingerprint) throw new Error("Не удалось зафиксировать версию исходного файла. Обновите компонент сканера и добавьте файл повторно.");
        fingerprints.set(path, response.sourceFingerprint);
        for (let page = 0; page < response.pageCount; page += 1) inspected.push({ id: crypto.randomUUID(), path, pageIndex: page });
      }
      setMergePaths((current) => [...current, ...newPaths]);
      setMergePageOrder((current) => [...current, ...inspected]);
      fingerprints.forEach((fingerprint, path) => mergeFingerprints.current.set(path, fingerprint));
      if (!selectedMergePageId && inspected[0]) void previewMergePage(inspected[0]);
      setProgress({ stage: "Страницы готовы к объединению", currentPage: inspected.length, totalPages: inspected.length, percent: 100 }, "merge");
    } catch (reason) {
      setError(`Не удалось добавить документы к объединению: ${String(reason)}`, "merge");
      setProgress(null, "merge");
    } finally {
      setActiveJob(""); activeJobRef.current = ""; setMergeInspecting(false);
    }
  };
  const removeMergePath = (path: string) => {
    if (activeJobRef.current || mergeInspecting || mergeSaveGate.current.busy) return;
    mergeFingerprints.current.delete(path);
    const selectedWasRemoved = mergePageOrder.some((entry) => entry.id === selectedMergePageId && entry.path === path);
    const remaining = mergePageOrder.filter((entry) => entry.path !== path);
    setMergePaths((current) => current.filter((entry) => entry !== path));
    setMergePageOrder(remaining);
    setResultPath("", "merge"); setResultKind("", "merge"); setProgress(null, "merge");
    if (selectedWasRemoved) {
      if (latestMergePreviewJob.current) void invoke("scanner_cancel", { jobId: latestMergePreviewJob.current }).catch(() => undefined);
      latestMergePreviewJob.current = ""; setMergePreviewing(false);
      setSelectedMergePageId(remaining[0]?.id || "");
      setMergePreviewUrl("");
      if (remaining[0]) void previewMergePage(remaining[0]);
    }
  };
  const clearMerge = () => {
    if (activeJobRef.current || mergeInspecting || mergeSaveGate.current.busy) return;
    if (latestMergePreviewJob.current) void invoke("scanner_cancel", { jobId: latestMergePreviewJob.current }).catch(() => undefined);
    latestMergePreviewJob.current = "";
    mergeFingerprints.current.clear();
    setMergePaths([]);
    setMergePageOrder([]);
    setSelectedMergePageId("");
    setMergePreviewUrl("");
    setResultPath("", "merge");
    setResultKind("", "merge");
    setProgress(null, "merge");
    setError("", "merge");
    setWarnings([], "merge");
  };
  const moveMergePage = (index: number, target: number) => setMergePageOrder((current) => {
    if (target < 0 || target >= current.length || index === target) return current;
    const next = [...current];
    const [entry] = next.splice(index, 1);
    next.splice(target, 0, entry);
    return next;
  });

  const prepareBatch = async () => {
    if (!batchPaths.length || activeJobRef.current || batchPlanning || filePickerGate.current.busy) return;
    setBatchPlanning(true);
    try {
      const directory = await pickFiles("directory", () => chooseDirectory("Выберите папку для обработанных PDF")); if (!directory) return;
      const paths = await invoke<string[]>("scanner_plan_outputs", { directory, names: plannedBatchNames(batchPaths) });
      setBatchDirectory(directory); setBatchPlan(batchPaths.map((inputPath, index) => ({ inputPath, outputPath: paths[index], status: "planned" })));
      setError("", "document");
    } catch (reason) { setRetryOperation("batch"); setError(String(reason), "document"); }
    finally { setBatchPlanning(false); }
  };
  const processBatch = async () => {
    intelligenceOcrBridge.current.clearResult();
    if (!batchPlan.length || activeJobRef.current) return;
    setWorkspaceMode("document"); batchCancelled.current = false; setRetryOperation("batch");
    const startedAt = Date.now(); setError("", "document"); setWarnings([], "document"); setResultPath("", "document"); setResultKind("", "document");
    const outcomes = batchPlan.map((entry) => ({ ...entry }));
    try {
      for (const [index, entry] of outcomes.entries()) {
        if (entry.status === "done" || batchCancelled.current) continue;
        const jobId = crypto.randomUUID(); setActiveJob(jobId); activeJobRef.current = jobId; activeJobModeRef.current = "document";
        entry.status = "working"; entry.error = undefined; setBatchPlan(outcomes.map((item) => ({ ...item })));
        setProgress({ stage: `Файл ${index + 1} из ${outcomes.length}`, currentPage: 0, totalPages: 0, percent: Math.round(index / outcomes.length * 100) }, "document");
        try {
          await invoke("scanner_run", { jobId, operation: "process", config: { protocolVersion: 2, inputPath: entry.inputPath, outputPath: entry.outputPath, outputPolicy: "no-clobber", preset, ocrEnabled, ocrLanguages, pdfaEnabled, seed: 42, settings: { dpi, jpeg_quality: quality }, compressionTargetRatio, pageOrder: [], redactions: [], annotations: [] } });
          entry.status = "done";
        } catch (reason) { entry.status = "error"; entry.error = String(reason); }
        setBatchPlan(outcomes.map((item) => ({ ...item })));
      }
      const complete = outcomes.filter((entry) => entry.status === "done").length;
      setProgress({ stage: complete === outcomes.length ? "Пакет готов" : `Готово ${complete} из ${outcomes.length}. Проверьте список файлов.`, currentPage: complete, totalPages: outcomes.length, percent: Math.round(complete / outcomes.length * 100) }, "document");
      if (complete) { setResultPath(batchDirectory, "document"); setResultKind("batch", "document"); }
      if (complete !== outcomes.length) setError("Некоторые файлы не сохранены. Готовые результаты не изменены; повтор обрабатывает только неготовые строки.", "document");
      if (workspaceAccess.editor) await templates.save(`Пакет ${new Date().toLocaleString("ru-RU")}`, { kind: "processing-journal", inputType: "BATCH", pageCount: complete, preset, ocr: ocrEnabled, status: complete === outcomes.length ? "completed" : "partial", durationMs: Date.now() - startedAt }).catch(() => undefined);
    } finally { setActiveJob(""); activeJobRef.current = ""; }
  };

  const processMerge = async () => {
    intelligenceOcrBridge.current.clearResult();
    if (mergePaths.length < 2 || !mergePageOrder.length || activeJobRef.current || mergeInspecting) return;
    await mergeSaveGate.current.run(async () => {
    setMergeSaving(true);
    try {
    const outputPath = await chooseSavePath("Сохранить объединённый PDF", "объединённый-документ.pdf", ["pdf"]);
    if (!outputPath) return;
    const jobId = crypto.randomUUID();
    const startedAt = Date.now();
    setActiveJob(jobId); activeJobRef.current = jobId; activeJobModeRef.current = "merge"; setError("", "merge"); setWarnings([], "merge"); setResultPath("", "merge"); setResultKind("", "merge");
    setProgress({ stage: "Подготавливаем объединение", currentPage: 0, totalPages: mergePaths.length, percent: 0 }, "merge");
    try {
      const response = await invoke<{ outputPath: string; warnings?: string[]; outputBytes?: number; originalBytes?: number; savingsPercent?: number; pageCount?: number; outputSha256?: string }>("scanner_run", {
        jobId,
        operation: "merge",
        config: {
          protocolVersion: 2,
          inputPath: mergePaths[0],
          inputPaths: mergePaths,
          expectedSourceFingerprints: mergePaths.map((path) => mergeFingerprints.current.get(path)),
          outputPath,
          preset,
          ocrEnabled,
          ocrLanguages,
          pdfaEnabled,
          seed: 42,
          settings: { dpi, jpeg_quality: quality },
          compressionTargetRatio,
          mergePageOrder: mergePageOrder.map((entry) => ({ sourceIndex: mergePaths.indexOf(entry.path), pageIndex: entry.pageIndex })),
        },
      });
      setWarnings(response.warnings || [], "merge");
      setResultPath(response.outputPath, "merge");
      setResultKind("single", "merge");
      setProgress({ stage: "Документы объединены", currentPage: mergePageOrder.length, totalPages: mergePageOrder.length, percent: 100 }, "merge");
      if (workspaceAccess.editor) await templates.save(`Объединение ${new Date().toLocaleString("ru-RU")}`, {
        kind: "processing-journal", inputType: "MERGE", pageCount: response.pageCount,
        preset, ocr: ocrEnabled, status: "completed", durationMs: Date.now() - startedAt,
        outputSha256: response.outputSha256, appliedOperations: [`Файлов: ${mergePaths.length}`, `Страниц: ${mergePageOrder.length}`, `Пресет: ${preset}`],
      }).catch(() => undefined);
    } catch (reason) {
      setError(String(reason), "merge"); setProgress(null, "merge");
      if (workspaceAccess.editor) await templates.save(`Ошибка объединения ${new Date().toLocaleString("ru-RU")}`, {
        kind: "processing-journal", inputType: "MERGE", pageCount: mergePaths.length,
        preset, ocr: ocrEnabled, status: "failed", durationMs: Date.now() - startedAt,
      }).catch(() => undefined);
    } finally {
      setActiveJob(""); activeJobRef.current = "";
    }
    } catch (reason) { setError(`Не удалось начать объединение: ${String(reason)}`, "merge"); }
    finally { setMergeSaving(false); }
    });
  };

  const pendingFacsimileFocus = useRef("");
  const activeStamp = useRef<HTMLDivElement | null>(null);
  const revealFacsimile = (stamp: FacsimileState) => {
    pendingFacsimileFocus.current = stamp.id;
    setShowOriginal(false);
    setFacsimile(stamp);
  };

  const chooseFacsimile = async () => {
    if (!documentReady) return;
    const generation = previewSession.current!.sourceGeneration;
    const current = () => intelligenceOcrMounted.current && previewSession.current!.sourceGeneration === generation;
    await templateGate.current.run(async () => {
    setTemplateBusy(true); setTemplateError(""); setTemplateNotice("");
    try {
    const path = await chooseOpenPath("Выберите факсимиле", ["png", "jpg", "jpeg"]);
    if (!path || !current()) return;
    const imageUrl = await invoke<string>("read_binary_file", { path, maxBytes: 12 * 1024 * 1024 });
    if (!current()) return;
    const [imageWidth, imageHeight] = await imageDimensions(imageUrl);
    if (!current()) return;
    const imageAspect = imageWidth / Math.max(1, imageHeight);
    const width = facsimileWidthFromMm(lastFacsimileWidthMm.current ?? suggestedFacsimileWidthMm(imageAspect), pageSizeMm?.[0] || 210);
    const base = initialFacsimile(path, imageUrl, path.split(/[\\/]/).pop() || "Факсимиле", width);
    revealFacsimile({ ...base, imageAspect, ...normalizeFacsimile(base, previewAspect, imageAspect) });
    } catch (reason) { if (current()) setTemplateError(`Факсимиле не загружено. ${String(reason)}`); }
    finally { if (intelligenceOcrMounted.current) setTemplateBusy(false); }
    });
  };

  const useTemplate = async (template: ScannerRecord) => {
    const { relativePath, fileName } = template;
    if (!relativePath || !fileName) return;
    const generation = previewSession.current!.sourceGeneration;
    await templateGate.current.run(async () => {
    setTemplateBusy(true); setTemplateError(""); setTemplateNotice("");
    try {
    const workspace = await getWorkspaceInfo();
    if (!intelligenceOcrMounted.current || previewSession.current!.sourceGeneration !== generation) return;
    const separator = workspace.root.includes("\\") ? "\\" : "/";
    const path = `${workspace.root}${separator}${relativePath.replace(/\//g, separator)}`;
    const imageUrl = await invoke<string>("read_binary_file", { path, maxBytes: 12 * 1024 * 1024 });
    if (!intelligenceOcrMounted.current || previewSession.current!.sourceGeneration !== generation) return;
    const [width, height] = await imageDimensions(imageUrl);
    if (!intelligenceOcrMounted.current || previewSession.current!.sourceGeneration !== generation) return;
    const base = initialFacsimile(path, imageUrl, fileName, lastFacsimileWidth.current);
    const settings = normalizeFacsimilePreset(template.facsimilePreset, lastFacsimileWidth.current);
    lastFacsimileWidth.current = settings.width;
    revealFacsimile({ ...base, ...settings, imageAspect: width / Math.max(1, height), pageGeometries: {}, lockedSelection: undefined });
    setTemplateNotice("Пресет загружен. Проверьте положение на документе.");
    } catch (reason) { if (intelligenceOcrMounted.current && previewSession.current!.sourceGeneration === generation) setTemplateError(`Пресет не загружен. Проверьте доступ к файлу и выберите пресет повторно. ${String(reason)}`); }
    finally { if (intelligenceOcrMounted.current) setTemplateBusy(false); }
    });
  };

  const saveFacsimileTemplate = async () => {
    if (!workspaceAccess.editor) { setError("Шаблоны в общей базе доступны только редактору."); return; }
    if (!facsimile) return;
    const generation = previewSession.current!.sourceGeneration;
    const presetSettings = captureFacsimilePresetForPage({ ...facsimile, placementMode: facsimile.placementMode || "manual", region: facsimile.region || [0.1, 0.1, 0.8, 0.8], randomRotationDegrees: facsimile.randomRotationDegrees || 0 }, pageIndex);
    await templateGate.current.run(async () => {
    setTemplateBusy(true); setTemplateError(""); setTemplateNotice("");
    try {
    const id = crypto.randomUUID();
    const attachment = await copyAttachment(facsimile.imagePath, "scanner", id);
    const title = facsimilePresetName.trim() || facsimile.fileName.replace(/\.(png|jpe?g)$/i, "") || "Факсимиле";
    await templates.save(title, {
      kind: "facsimile-template",
      relativePath: attachment.relativePath,
      fileName: attachment.fileName,
      facsimilePreset: presetSettings,
    }, id);
    if (previewSession.current!.sourceGeneration === generation) { setFacsimilePresetName(""); setTemplateNotice(`Пресет «${title}» сохранён.`); }
    } catch (reason) { if (previewSession.current!.sourceGeneration === generation) setTemplateError(`Пресет не сохранён. Настройки оставлены; проверьте доступ редактора и повторите сохранение. ${String(reason)}`); }
    finally { setTemplateBusy(false); }
    });
  };

  const updateCurrentFacsimileGeometry = (update: Partial<FacsimileGeometry>) => {
    setFacsimile((current) => current ? updateFacsimileGeometry(current, pageIndex, update) : current);
  };

  const updateSharedFacsimileAppearance = (update: Partial<Pick<FacsimileGeometry, "width" | "opacity" | "removeLightBackground">>) => {
    setFacsimile((current) => {
      if (!current) return current;
      const pageGeometries = Object.fromEntries(Object.entries(current.pageGeometries).map(([page, geometry]) => [page, { ...geometry, ...update }]));
      const next = { ...current, ...update, pageGeometries };
      if (update.width != null) {
        lastFacsimileWidth.current = update.width;
        lastFacsimileWidthMm.current = update.width * (pageSizeMm?.[0] || 210);
      }
      return next;
    });
  };

  const commitFacsimile = async (addAnother: boolean) => {
    if (!documentReady || !facsimile || !facsimileSelection.selection) return;
    const stillCurrent = watchDocument();
    if (!editingFacsimileId && facsimile.applyTo === "all" && pageCount > 1 && !(await confirmAction(`Зафиксировать факсимиле на всех ${pageCount} страницах?`))) return;
    if (!stillCurrent()) return;
    lastFacsimileWidth.current = facsimile.width;
    lastFacsimileWidthMm.current = facsimile.width * (pageSizeMm?.[0] || 210);
    const committed = { ...facsimile, lockedSelection: facsimileSelection.selection };
    setSavedFacsimiles((current) => editingFacsimileId
      ? current.map((entry) => entry.id === editingFacsimileId ? committed : entry)
      : [...current, committed]);
    const wasEditing = Boolean(editingFacsimileId);
    setFacsimile(null);
    setEditingFacsimileId("");
    if (addAnother && !wasEditing) await chooseFacsimile();
  };

  const editSavedFacsimile = async (saved: FacsimileState) => {
    if (!documentReady) return;
    if (editingFacsimileId === saved.id && facsimile) {
      // Re-selecting a row must not replace its uncommitted geometry with the saved one.
      setShowOriginal(false);
      if (activeStamp.current) {
        activeStamp.current.focus({ preventScroll: true });
        activeStamp.current.scrollIntoView({ block: "nearest", inline: "nearest" });
      } else {
        pendingFacsimileFocus.current = facsimile.id;
        const first = facsimileSelection.selection?.pages[0];
        if (first != null && pageIndex !== first) {
          setPageIndex(first);
          void makePreview(inputPath, preset, first);
        }
      }
      return;
    }
    if (facsimile) {
      const current = watchDocument();
      if (!(await confirmAction("У текущего факсимиле есть несохранённые настройки. Отменить их и перейти к другому факсимиле?")) || !current()) return;
    }
    revealFacsimile(structuredClone(saved));
    setEditingFacsimileId(saved.id);
    const firstPage = saved.lockedSelection?.pages[0];
    if (firstPage != null && firstPage !== pageIndex) {
      setPageIndex(firstPage);
      void makePreview(inputPath, preset, firstPage);
    }
  };

  const removeActiveFacsimile = () => {
    if (editingFacsimileId) setSavedFacsimiles((current) => current.filter((entry) => entry.id !== editingFacsimileId));
    setFacsimile(null);
    setEditingFacsimileId("");
  };

  const placeAllFacsimilesOnEveryPage = () => {
    setSavedFacsimiles((current) => current.map((entry) => {
      const geometry = facsimileGeometry(entry, pageIndex);
      return {
        ...entry,
        ...geometry,
        applyTo: "all",
        pageRange: "",
        lockedSelection: { application: "all", pages: [] },
        pageGeometries: {},
      };
    }));
  };

  const makeFinalPreview = async () => {
    if (!active || !documentReady || activeJobRef.current || finalPreviewing) return;
    const sourceSession = previewSession.current!;
    if (facsimile && !facsimileSelection.selection) { setError(facsimileSelection.error); return; }
    const key = scannerSettingsKey(editSnapshot);
    const jobId = crypto.randomUUID(); finalPreviewJob.current = jobId;
    const visitEpoch = finalPreviewVisit.current.epoch;
    const current = () => intelligenceOcrMounted.current && finalPreviewVisit.current.active
      && workspaceModeRef.current === "document" && finalPreviewVisit.current.epoch === visitEpoch && finalPreviewJob.current === jobId;
    setFinalPreviewing(true); setRetryOperation("final-preview"); setError(""); sourceSession.pause();
    try {
      if (!await sourceSession.verifySource() || !current()) return;
      const order = outputPageMode === "blocks" ? outputBlockSelection.blocks.find((block) => block.order.includes(pageIndex))?.order : outputPageSelection.order;
      if (!order?.includes(pageIndex)) throw new Error("Эта страница не включена в результат. Выберите страницу итогового PDF.");
      const placements = savedFacsimiles.filter((entry) => entry.id !== editingFacsimileId).flatMap((entry) => buildFacsimilePlacements(entry, entry.lockedSelection || { application: "current", pages: [pageIndex] }, pageCount));
      if (facsimile && facsimileSelection.selection) placements.push(...buildFacsimilePlacements(facsimile, facsimileSelection.selection, pageCount));
      const response = await invoke<{ outputPath: string; originalPath?: string }>("scanner_run", { jobId, operation: "preview", config: {
        protocolVersion: 2, finalPreview: true, expectedSourceFingerprint: sourceSession.sourceFingerprint, inputPath, preset, pageIndex, seed: 42,
        settings: { dpi, jpeg_quality: quality }, compressionTargetRatio, pageOrder: order, pageRotations, facsimiles: placements,
        redactions: redactions.map((entry) => ({ ...entry, pages: [entry.page] })), annotations: annotations.map((entry) => ({ ...entry, pages: [entry.page], color: annotationColor(entry.kind, entry.color) })),
      } });
      try {
        if (!current()) return;
        const url = await invoke<string>("read_binary_file", { path: response.outputPath, maxBytes: 24 * 1024 * 1024 });
        if (!current()) return;
        if (await sourceSession.verifySource() && current()) setFinalPreview({ url, key, page: pageIndex });
      } finally {
        void invoke("delete_runtime_file", { path: response.outputPath }).catch(() => undefined);
        if (response.originalPath) void invoke("delete_runtime_file", { path: response.originalPath }).catch(() => undefined);
      }
    } catch (reason) { if (current()) setError(String(reason), "document"); }
    finally { if (finalPreviewJob.current === jobId) setFinalPreviewing(false); }
  };

  const processDocument = async () => {
    if (!documentReady || activeJob) { setError("Дождитесь загрузки актуального предпросмотра документа."); return; }
    if (!inputPath) return;
    if (anonymizing) {
      if (!previewSession.current?.sourceFingerprint) { setError(SOURCE_CHANGED_MESSAGE); return; }
      setDrawingTool(null);
      setAnonymizationOpen(true);
      return;
    }
    await documentSaveGate.current.run(async () => {
    try {
    setRetryOperation("save");
    const sourceSession = previewSession.current!;
    const sourceGeneration = sourceSession.sourceGeneration;
    const expectedSourceFingerprint = sourceSession.sourceFingerprint;
    const intelligenceOcrTicket = intelligenceOcrBridge.current.startSave(intelligenceOcrRequestRef.current, { inputPath, sourceGeneration, sourceFingerprint: expectedSourceFingerprint });
    const splitKey = scannerSettingsKey({ inputPath, expectedSourceFingerprint, settings: editSnapshot });
    const continuation = outputPageMode === "blocks" ? resumableSplitPlan(splitPlan.current, splitKey) : null;
    const saveStillCurrent = watchDocument();
    if (facsimile && !facsimileSelection.selection) { setError(facsimileSelection.error); return; }
    if (outputPageSelection.error) { setError(outputPageSelection.error); return; }
    if (outputBlockSelection.error) { setError(outputBlockSelection.error); return; }
    if (facsimile?.applyTo === "all" && pageCount > 1 && !(await confirmAction(`Добавить факсимиле на все ${pageCount} страниц?`))) return;
    if (!saveStillCurrent()) return;
    const base = scannerSourceStem(documentName);
    const outputDirectory = outputPageMode === "blocks" ? continuation?.directory || await chooseDirectory("Выберите папку для блоков PDF") : null;
    if (outputPageMode === "blocks" && !outputDirectory) return;
    const outputPath = outputPageMode === "blocks" ? "" : await chooseSavePath("Сохранить обработанный PDF", `${base} — обработано.pdf`, ["pdf"]);
    if (outputPageMode !== "blocks" && !outputPath) return;
    if (!saveStillCurrent()) { setError("Документ сменился или началась другая обработка во время выбора пути. Повторите сохранение текущего документа."); return; }
    previewDebounce.current!.cancel();
    sourceSession.pause();
    try {
      if (!await sourceSession.verifySource() || !saveStillCurrent()) return;
    } catch (reason) { if (saveStillCurrent()) { setReadyPreviewKey(""); setError(String(reason), "document"); } return; }
    // Expanding per-page facsimile overrides can touch all 5,000 pages. Do it
    // once when saving, never during pointer movement or ordinary React renders.
    const workerFacsimiles = facsimile && facsimileSelection.selection
      ? buildFacsimilePlacements(facsimile, facsimileSelection.selection, pageCount)
      : [];
    const savedWorkerFacsimiles = savedFacsimiles
      .filter((entry) => entry.id !== editingFacsimileId)
      .flatMap((entry) => buildFacsimilePlacements(entry, entry.lockedSelection || { application: "current", pages: [pageIndex] }, pageCount));
    const processingConfig = (selectedOutputPath: string, selectedPageOrder: number[]) => ({ protocolVersion: 2, expectedSourceFingerprint, inputPath, outputPath: selectedOutputPath, preset, ocrEnabled, ocrLanguages, pdfaEnabled, seed: 42, settings: { dpi, jpeg_quality: quality }, compressionTargetRatio, facsimiles: [...savedWorkerFacsimiles, ...workerFacsimiles], pageOrder: selectedPageOrder, pageRotations, redactions: redactions.map((entry) => ({ pages: [entry.page], x: entry.x, y: entry.y, width: entry.width, height: entry.height, color: entry.color })), annotations: annotations.map((entry) => ({ kind: entry.kind, pages: [entry.page], x: entry.x, y: entry.y, width: entry.width, height: entry.height, color: annotationColor(entry.kind, entry.color), intensity: entry.intensity, shape: entry.shape })) });

    if (outputPageMode === "blocks" && outputDirectory) {
      const totalPages = outputBlockSelection.blocks.reduce((sum, block) => sum + block.order.length, 0);
      const startedAt = Date.now(); let completedPages = continuation?.outcomes.filter((entry) => entry.status === "done").reduce((sum, entry) => sum + entry.pages.length, 0) || 0;
      let ownedJob = "";
      try {
        let plan = continuation;
        if (!plan) {
          const plannedPaths = await invoke<string[]>("scanner_plan_outputs", { directory: outputDirectory, names: outputBlockSelection.blocks.map((block) => `${base} — ${block.fileName}.pdf`) });
          if (!saveStillCurrent()) return;
          if (!(await confirmAction(`Создать ${plannedPaths.length} новых PDF без замены существующих?\n${plannedPaths.slice(0, 20).map((path) => path.split(/[\\/]/).pop()).join("\n")}${plannedPaths.length > 20 ? "\n…" : ""}`))) return;
          if (!saveStillCurrent()) return;
          plan = { key: splitKey, directory: outputDirectory, outcomes: plannedPaths.map((path, index) => ({ inputPath, outputPath: path, pages: outputBlockSelection.blocks[index].order, status: "planned" })) };
          splitPlan.current = plan;
        }
        batchCancelled.current = false;
        setError(""); setResultPath(""); setResultKind(""); setWarnings([]);
        setSplitOutcomes(plan.outcomes.map((entry) => ({ ...entry })));
        await runSplitPlan(plan, async (entry, index) => {
          const block = outputBlockSelection.blocks[index];
          const jobId = crypto.randomUUID(); ownedJob = jobId; setActiveJob(jobId); activeJobRef.current = jobId; activeJobModeRef.current = "document";
          setProgress({ stage: `Блок ${index + 1} из ${outputBlockSelection.blocks.length}: ${block.name}`, currentPage: completedPages, totalPages, percent: Math.round(completedPages / totalPages * 100) });
          const response = await invoke<{ outputPath: string; warnings?: string[]; outputBytes?: number }>("scanner_run", { jobId, operation: "process", config: { ...processingConfig(entry.outputPath, entry.pages), outputPolicy: "no-clobber" } });
          completedPages += block.order.length;
          return response;
        }, setSplitOutcomes, () => batchCancelled.current);
        setResultPath(outputDirectory); setResultKind("split"); setWarnings([...new Set(plan.outcomes.flatMap((entry) => entry.warnings || []))]);
        editHistory.current.markSaved(editSnapshot); refreshHistory((value) => value + 1);
        setSavedResultSize({ inputPath, resultPath: outputDirectory, kind: "split", originalBytes, outputBytes: totalScannerOutputBytes(plan.outcomes.map((entry) => entry.outputBytes)), fileCount: plan.outcomes.length });
        setProgress({ stage: "Все блоки готовы", currentPage: totalPages, totalPages, percent: 100 });
        if (workspaceAccess.editor) await templates.save(`Разделение ${new Date().toLocaleString("ru-RU")}`, { kind: "processing-journal", inputType: scannerSourceType(inputPath), pageCount: totalPages, preset, ocr: ocrEnabled, status: "completed", durationMs: Date.now() - startedAt, appliedOperations: [`Файлов: ${outputBlockSelection.blocks.length}`, ...outputBlockSelection.blocks.map((block) => `${block.name}: ${block.order.length} стр.`)] }).catch(() => undefined);
      } catch (reason) {
        setError(String(reason)); setProgress(null);
        if (splitPlan.current?.key === splitKey && splitPlan.current.outcomes.some((entry) => entry.status === "done")) { setResultPath(outputDirectory); setResultKind("split"); setSavedResultSize(null); }
        if (workspaceAccess.editor) await templates.save(`Ошибка разделения ${new Date().toLocaleString("ru-RU")}`, { kind: "processing-journal", inputType: scannerSourceType(inputPath), pageCount: completedPages, preset, ocr: ocrEnabled, status: "failed", durationMs: Date.now() - startedAt }).catch(() => undefined);
      } finally {
        if (ownedJob && activeJobRef.current === ownedJob) {
          setActiveJob(""); activeJobRef.current = "";
        }
      }
      return;
    }

    if (!outputPath) return;
    const finalPageOrder = outputPageSelection.order;
    const jobId = crypto.randomUUID(); setActiveJob(jobId); activeJobRef.current = jobId; activeJobModeRef.current = "document"; setProgress({ stage: "Подготовка", currentPage: 0, totalPages: finalPageOrder.length, percent: 0 }); setError(""); setResultPath(""); setResultKind(""); setWarnings([]);
    const startedAt = Date.now();
    try {
      const response = await invoke<{ outputPath: string; outputSha256?: string; warnings?: string[]; ocrConfidence?: number | null; ocrText?: string; lowConfidenceWords?: Array<{ page: number; text: string; confidence: number }>; outputBytes?: number; originalBytes?: number; savingsPercent?: number }>("scanner_run", { jobId, operation: "process", config: processingConfig(outputPath, finalPageOrder) });
      setResultPath(response.outputPath || outputPath); setResultKind("single"); setWarnings(response.warnings || []); setOcrConfidence(response.ocrConfidence ?? null); setOcrText(response.ocrText || ""); setLowConfidenceWords(response.lowConfidenceWords || []);
      editHistory.current.markSaved(editSnapshot); refreshHistory((value) => value + 1);
      setSavedResultSize({ inputPath, resultPath: response.outputPath || outputPath, kind: "single", originalBytes: positiveFileBytes(response.originalBytes) ?? originalBytes, outputBytes: positiveFileBytes(response.outputBytes), fileCount: 1 });
      setProgress({ stage: "Готово", currentPage: finalPageOrder.length, totalPages: finalPageOrder.length, percent: 100 });
      if (intelligenceOcrTicket && ocrEnabled && intelligenceOcrRequestRef.current?.id === intelligenceOcrTicket.id) {
        const outputSha256 = response.outputSha256;
        if (!response.ocrText?.trim()) setIntelligenceOcrError("PDF сохранён, но OCR не вернул текст. Проверьте языки и качество распознавания перед возвратом в ИИ.");
        else if (!isIntelligenceOcrSha256(outputSha256)) setIntelligenceOcrError("PDF сохранён, но обработчик не вернул корректный SHA-256 результата. Возврат в ИИ недоступен: повторите сохранение PDF с OCR.");
        else if (outputPageMode === "all" && finalPageOrder.length === pageCount && finalPageOrder.every((page, index) => page === index)) {
          try {
            const outputRevision = await invoke<string>("scanner_source_revision", { path: response.outputPath || outputPath });
            if (intelligenceOcrMounted.current && !networkAccessIsPaused()) intelligenceOcrBridge.current.completeSave(intelligenceOcrTicket, intelligenceOcrRequestRef.current, currentIntelligenceOcrSource(), {
              workspaceMode: "document", kind: "single", outputPageMode, pageCount, pageOrder: finalPageOrder,
              ocrEnabled, settingsKey: scannerSettingsKey(editSnapshot), outputPath: response.outputPath || outputPath, outputSha256, outputRevision, ocrText: response.ocrText,
            });
          } catch (reason) { if (intelligenceOcrMounted.current && intelligenceOcrTicket.id === intelligenceOcrRequestRef.current?.id) setIntelligenceOcrError(`PDF сохранён, но его версию не удалось проверить для возврата в ИИ. ${String(reason)}`); }
        }
      }
      const logicalFacsimileCount = savedFacsimiles.length + (facsimile && !editingFacsimileId ? 1 : 0);
      const appliedOperations = [`Пресет: ${preset}`, `${dpi} dpi`, `Качество ${quality}%`, `Сжатие: ${compressionMode}`, ...(ocrEnabled ? [`OCR ${ocrLanguages}`] : []), ...(pdfaEnabled ? ["PDF/A-2b"] : []), ...(savedWorkerFacsimiles.length || workerFacsimiles.length ? [`Факсимиле: ${logicalFacsimileCount}`] : []), ...(redactions.length ? [`Скрытие областей: ${redactions.length}`] : []), ...(annotations.length ? [`Инструменты: ${annotations.length}`] : []), ...(pageOrder.some((value, index) => value !== index) ? ["Изменён порядок страниц"] : []), ...(finalPageOrder.length !== pageOrder.length ? ["Выбран диапазон итоговых страниц"] : []), ...(Object.values(pageRotations).some(Boolean) ? ["Поворот страниц"] : [])];
      if (workspaceAccess.editor) await templates.save(`Обработка ${new Date().toLocaleString("ru-RU")}`, { kind: "processing-journal", inputType: scannerSourceType(inputPath), pageCount: finalPageOrder.length, preset, ocr: ocrEnabled, status: "completed", durationMs: Date.now() - startedAt, outputSha256: response.outputSha256, appliedOperations }).catch(() => undefined);
    } catch (reason) { setError(String(reason)); setProgress(null); if (workspaceAccess.editor) await templates.save(`Ошибка ${new Date().toLocaleString("ru-RU")}`, { kind: "processing-journal", inputType: scannerSourceType(inputPath), pageCount: finalPageOrder.length, preset, ocr: ocrEnabled, status: "failed", durationMs: Date.now() - startedAt }).catch(() => undefined); }
    finally { setActiveJob(""); activeJobRef.current = ""; }
    } catch (reason) { setError(`Не удалось начать сохранение: ${String(reason)}`); }
    });
  };

  const cancel = async () => { batchCancelled.current = true; if (activeJob) await invoke("scanner_cancel", { jobId: activeJob }); };

  const runResultAction = async (path: string, action: ScannerResultAction) => {
    const generation = ++resultActionGeneration.current;
    setResultActionError(null);
    const failure = await openScannerResult(path, action);
    if (resultActionGeneration.current === generation) setResultActionError(failure ? { ...failure, mode: workspaceMode } : null);
  };

  const openGeneratedPath = (path: string, label: "PDF" | "папку") => runResultAction(path, label === "PDF" ? "pdf" : "folder");
  const revealGeneratedFile = (path: string) => runResultAction(path, "reveal");

  const addDrawingOverlay = (origin: NormalizedRect) => {
    if (!documentReady || !drawingTool || showOriginal) return "";
    const id = crypto.randomUUID();
    if (drawingTool === "redaction") {
      setRedactions((items) => [...items, { id, page: pageIndex, ...origin, color: "black" }]);
      setSelectedOverlay({ kind: "redaction", id });
    } else {
      const defaults = {
        marker: { color: annotationColor("marker", drawingColors.marker), intensity: .6, shape: "rectangle" as const },
        stroke: { color: annotationColor("stroke", drawingColors.stroke), intensity: .7, shape: "rectangle" as const },
        blur: { color: "#ffffff", intensity: .6, shape: "rectangle" as const },
        print_blur: { color: "#ffffff", intensity: .8, shape: "ellipse" as const },
      }[drawingTool];
      setAnnotations((items) => [...items, { id, kind: drawingTool, page: pageIndex, ...origin, ...defaults }]);
      setSelectedOverlay({ kind: "annotation", id });
    }
    return id;
  };

  const startDrawingOnPage = (event: PointerEvent<HTMLDivElement>) => {
    if (!documentReady || !drawingTool || showOriginal || !pageElement.current) return;
    event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
    const bounds = pageElement.current.getBoundingClientRect();
    const origin = normalizeRect({ x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height, width: .015, height: .015 }, .015);
    const id = addDrawingOverlay(origin);
    if (!id) return;
    dragState.current = { target: "draw", tool: drawingTool, id, start: { x: event.clientX, y: event.clientY } };
  };

  const drawFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!documentReady || !drawingTool || showOriginal || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    const ellipse = drawingTool === "print_blur";
    addDrawingOverlay(normalizeRect({ x: .4, y: .4, width: .2, height: ellipse ? .2 : .08 }, .015));
    setDrawingTool(null);
  };

  const startRectDrag = (target: "redaction" | "annotation", id: string, mode: "move" | ResizeHandle, event: PointerEvent<HTMLElement>) => {
    if (!documentReady) return;
    const source = target === "redaction" ? redactions.find((item) => item.id === id) : annotations.find((item) => item.id === id);
    if (!source) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    setSelectedOverlay({ kind: target, id });
    dragState.current = { target, id, mode, start: { x: event.clientX, y: event.clientY }, initial: normalizeRect(source) };
  };

  const startRegionDrag = (mode: "move" | ResizeHandle, event: PointerEvent<HTMLElement>) => {
    if (!documentReady) return;
    if (!facsimile?.region) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    const [x, y, width, height] = facsimile.region;
    dragState.current = { target: "region", mode, start: { x: event.clientX, y: event.clientY }, initial: normalizeRect({ x, y, width, height }, .05) };
  };

  const startFacsimileDrag = (mode: "move" | "resize" | "rotate", event: PointerEvent<HTMLElement>) => {
    if (!documentReady) return;
    if (!facsimile || !currentFacsimileGeometry || !pageElement.current) return;
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    const bounds = pageElement.current.getBoundingClientRect();
    // preventDefault disables the usual mouse focus, including for the handles.
    activeStamp.current?.focus({ preventScroll: true });
    const positioned = workerFacsimile ? positionFacsimileInRegion(workerFacsimile, pageIndex) : null;
    const displayed = positioned || currentFacsimileGeometry;
    const initial = { ...currentFacsimileGeometry, x: displayed.x, y: displayed.y };
    const visual = positioned ? facsimilePreviewGeometry(positioned, { pageAspect: previewAspect, imageAspect: facsimile.imageAspect })
      : { ...initial, height: facsimileHeight(initial.width, previewAspect, facsimile.imageAspect) };
    if (facsimile.placementMode === "random-region") setFacsimile((current) => current ? { ...current, placementMode: "region" } : current);
    dragState.current = {
      target: "facsimile", mode, start: { x: event.clientX, y: event.clientY }, initial,
      center: { x: bounds.left + (visual.x + visual.width / 2) * bounds.width, y: bounds.top + (visual.y + visual.height / 2) * bounds.height },
    };
  };

  const moveInteractive = (event: PointerEvent<HTMLDivElement>) => {
    if (!documentReady) return;
    const action = dragState.current;
    if (!action || !pageElement.current) return;
    const bounds = pageElement.current.getBoundingClientRect();
    const delta = pointerDelta(action.start, { x: event.clientX, y: event.clientY }, bounds);
    if (action.target === "draw") {
      const next = drawnRect(action.start, { x: event.clientX, y: event.clientY }, bounds, action.tool === "print_blur", .015);
      if (action.tool === "redaction") setRedactions((items) => items.map((item) => item.id === action.id ? { ...item, ...next } : item));
      else setAnnotations((items) => items.map((item) => item.id === action.id ? { ...item, ...next } : item));
      return;
    }
    if (action.target === "redaction" || action.target === "annotation") {
      const next = action.mode === "move" ? moveRect(action.initial, delta.x, delta.y) : resizeRect(action.initial, action.mode, delta.x, delta.y, .015);
      if (action.target === "redaction") setRedactions((items) => items.map((item) => item.id === action.id ? { ...item, ...next } : item));
      else setAnnotations((items) => items.map((item) => item.id === action.id ? { ...item, ...next } : item));
      return;
    }
    if (action.target === "region") {
      const next = action.mode === "move" ? moveRect(action.initial, delta.x, delta.y) : resizeRect(action.initial, action.mode, delta.x, delta.y, .05);
      setFacsimile((current) => current ? { ...current, region: [next.x, next.y, next.width, next.height] } : current);
      return;
    }
    if (!facsimile || action.target !== "facsimile") return;
    if (action.mode === "rotate" && action.center) {
      updateCurrentFacsimileGeometry({ rotation: rotationFromPointer(action.center, action.start, { x: event.clientX, y: event.clientY }, action.initial.rotation) });
      return;
    }
    const candidate = normalizeFacsimile({
      x: action.initial.x + (action.mode === "move" ? delta.x : 0),
      y: action.initial.y + (action.mode === "move" ? delta.y : 0),
      width: action.initial.width + (action.mode === "resize" ? delta.x : 0),
      rotation: action.initial.rotation,
    }, previewAspect, facsimile.imageAspect);
    if (action.mode === "resize") {
      updateCurrentFacsimileGeometry({ x: candidate.x, y: candidate.y });
      updateSharedFacsimileAppearance({ width: candidate.width });
    } else updateCurrentFacsimileGeometry(candidate);
  };

  const stopInteractive = () => { if (dragState.current?.target === "draw") setDrawingTool(null); dragState.current = null; editHistory.current.record(editSnapshot); refreshHistory((value) => value + 1); };

  const updateAnnotationIntensity = (id: string, percent: number) => setAnnotations((items) => items.map((item) => item.id === id ? { ...item, intensity: Math.max(.05, Math.min(1, percent / 100 || .05)) } : item));
  const nudge = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!documentReady) return;
    if (!facsimile || !currentFacsimileGeometry) return;
    const step = event.shiftKey ? 0.01 : 0.002;
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (!delta) return;
    event.preventDefault();
    updateCurrentFacsimileGeometry(normalizeFacsimile({ ...currentFacsimileGeometry, x: currentFacsimileGeometry.x + delta[0], y: currentFacsimileGeometry.y + delta[1] }, previewAspect, facsimile.imageAspect));
  };
  const nudgeOverlay = (target: "redaction" | "annotation", id: string, event: KeyboardEvent<HTMLDivElement>) => {
    if (!documentReady) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (target === "redaction") setRedactions((items) => items.filter((item) => item.id !== id));
      else setAnnotations((items) => items.filter((item) => item.id !== id));
      setSelectedOverlay(null);
      return;
    }
    const step = event.shiftKey ? .01 : .002;
    const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (!delta) return;
    event.preventDefault();
    if (target === "redaction") setRedactions((items) => items.map((item) => item.id === id ? { ...item, ...moveRect(item, delta[0], delta[1]) } : item));
    else setAnnotations((items) => items.map((item) => item.id === id ? { ...item, ...moveRect(item, delta[0], delta[1]) } : item));
  };
  const moveCurrentPage = (direction: -1 | 1) => setPageOrder((current) => {
    const position = current.indexOf(pageIndex); const target = position + direction;
    if (position < 0 || target < 0 || target >= current.length) return current;
    const next = [...current]; [next[position], next[target]] = [next[target], next[position]]; return next;
  });
  const deleteCurrentPage = () => setPageOrder((current) => {
    if (current.length <= 1) { setError("В итоговом документе должна остаться хотя бы одна страница."); return current; }
    const position = current.indexOf(pageIndex); const next = current.filter((index) => index !== pageIndex); const selected = next[Math.min(Math.max(0, position), next.length - 1)];
    setPageIndex(selected); void makePreview(inputPath, preset, selected); return next;
  });
  const changeOutputPageMode = (mode: OutputSaveMode) => {
    setOutputPageMode(mode);
    if (mode === "blocks" && outputBlocks.length === 0) {
      setOutputBlocks([{ id: crypto.randomUUID(), name: "Блок 1", pageRange: pageOrder.length > 1 ? `1-${pageOrder.length}` : "1" }]);
    }
  };
  const addOutputBlock = () => setOutputBlocks((current) => [...current, { id: crypto.randomUUID(), name: `Блок ${current.length + 1}`, pageRange: "" }]);
  const updateOutputBlock = (id: string, update: Partial<OutputBlockDefinition>) => setOutputBlocks((current) => current.map((block) => block.id === id ? { ...block, ...update } : block));
  const rotateCurrentPage = (degrees: -90 | 90) => {
    const next = ((pageRotations[pageIndex] || 0) + degrees + 360) % 360;
    const rotations = { ...pageRotations, [pageIndex]: next };
    setPageRotations(rotations);
    if (redactions.length) setRedactions((items) => items.map((entry) =>
      entry.page === pageIndex ? { ...entry, ...rotatePageRect(entry, degrees) } : entry));
    void makePreview(inputPath, preset, pageIndex, rotations);
  };
  const resetPageOrder = () => {
    if (redactions.length) setRedactions((items) => items.map((entry) => ({
      ...entry, ...rotatePageRect(entry, -(pageRotations[entry.page] || 0)),
    })));
    setPageOrder(Array.from({ length: pageCount }, (_, index) => index));
    setPageRotations({});
    void makePreview(inputPath, preset, pageIndex, {});
  };
  const toggleRedaction = () => {
    if (drawingTool === "redaction") { setDrawingTool(null); return; }
    if (preset !== "Оригинал") {
      setPreset("Оригинал");
      void makePreview(inputPath, "Оригинал", pageIndex);
    }
    setDrawingTool("redaction");
  };

  const visibleOnCurrentPage = facsimile && facsimileSelection.selection
    && (facsimileSelection.selection.application === "all" || facsimileSelection.selection.pages.includes(pageIndex));
  useEffect(() => {
    if (!active || !documentReady || !visibleOnCurrentPage || !facsimile?.id || showOriginal
        || pendingFacsimileFocus.current !== facsimile.id || !activeStamp.current || !stageElement.current) return;
    // Scroll the sheet only once on insertion, never while dragging or zooming.
    const frame = requestAnimationFrame(() => {
      const stage = stageElement.current;
      const mark = activeStamp.current;
      if (!stage || !mark || pendingFacsimileFocus.current !== facsimile.id) return;
      pendingFacsimileFocus.current = "";
      // Restore arrow-key editing after the file chooser or the saved mark disappears.
      // Never steal focus from an input, a dialog, or another tool.
      const focused = document.activeElement;
      if (focused === document.body || (focused && (focused.contains(mark) || stage.closest(".scanner-layout")?.contains(focused))
          && !focused.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))) {
        mark.focus({ preventScroll: true });
      }
      const bounds = stage.getBoundingClientRect();
      const ink = mark.getBoundingClientRect();
      if (ink.top < bounds.top + 10 || ink.bottom > bounds.bottom - 10) {
        stage.scrollTop += (ink.top + ink.bottom - bounds.top - bounds.bottom) / 2;
      }
      if (ink.left < bounds.left + 10 || ink.right > bounds.right - 10) {
        stage.scrollLeft += (ink.left + ink.right - bounds.left - bounds.right) / 2;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [active, documentReady, visibleOnCurrentPage, facsimile?.id, showOriginal, stageElement]);
  const visibleSavedFacsimiles = savedFacsimiles
    .filter((entry) => entry.id !== editingFacsimileId)
    .map((entry) => {
      const selection = entry.lockedSelection || { application: "current" as const, pages: [pageIndex] };
      const geometry = facsimileGeometry(entry, pageIndex);
      return { saved: entry, placement: buildFacsimilePlacement({ ...entry, ...geometry }, selection) };
    })
    .filter(({ placement }) => facsimileAppliesTo(placement, pageIndex));
  const selectedMergePage = mergePageOrder.find((entry) => entry.id === selectedMergePageId) || mergePageOrder[0];
  const pickerRetry = failedPicker && {
    document: { label: "Повторить выбор файла", run: chooseDocument },
    batch: { label: "Повторить выбор файлов", run: chooseBatch },
    directory: { label: "Повторить выбор папки", run: prepareBatch },
    merge: { label: "Повторить выбор файлов", run: chooseMerge },
  }[failedPicker];
  const pickerError = pickerRetry && error && <div className="scanner-error" role="alert">
    <strong>Не удалось открыть окно выбора</strong><span>{error}</span>
    <div><button className="secondary" type="button" disabled={!!activeJob || mergeInspecting || batchPlanning || finalPreviewing}
      onClick={() => void pickerRetry.run()}>{pickerRetry.label}</button></div>
  </div>;
  dropHandler.current = (paths) => {
    if (anonymizationOpen) return;
    if (workspaceMode === "convert") { converterDrop.current(paths); return; }
    if (intelligenceOcrBusy.current || activeJob || mergeInspecting) { setError("Дождитесь завершения текущей обработки, затем перетащите файлы ещё раз."); return; }
    try {
      const documents = droppedDocumentPaths(paths);
      if (workspaceMode === "merge") void addMergePaths(documents);
      else if (documents.length === 1) void openDocumentPath(documents[0]);
      else setPendingDroppedPaths(documents);
    } catch (reason) { setError(String(reason)); }
  };
  return <div className={`scanner-layout ${hasWorkingFiles && workspaceMode !== "convert" ? "" : "scanner-empty-layout"}`} onKeyDown={(event) => {
    if (workspaceMode !== "document" || anonymizationOpen) return;
    if (!matchesWorkspaceShortcut(event, "KeyZ")) return;
    event.preventDefault(); undoEdits(event.shiftKey);
  }}>
    {ocrLoadConfirmation && <Dialog title="Загрузить документ из окна ИИ для OCR?" onClose={() => { if (!intelligenceOcrBusy.current) setOcrLoadConfirmation(null); }} closeDisabled={intelligenceOcrOpening} width="560px"><div className="dialog-body"><p><strong>{ocrLoadConfirmation.inputPath.split(/[\\/]/).pop()}</strong></p><p>Текущий документ и его несохранённые настройки в сканере будут заменены. Уже сохранённые PDF и исходные файлы не изменятся. Список объединения останется доступен.</p><p>Будет включён поиск текста OCR. Проверьте язык и все страницы, затем сохраните новый полный PDF. Возврат в ИИ выполняется отдельной кнопкой.</p>{intelligenceOcrError && <p className="notice error" role="alert">{intelligenceOcrError}</p>}</div><footer className="dialog-actions"><button className="secondary" type="button" disabled={intelligenceOcrOpening} onClick={() => setOcrLoadConfirmation(null)}>Отмена</button><button className="primary" type="button" disabled={intelligenceOcrOpening} onClick={() => void loadIntelligenceOcr(ocrLoadConfirmation)}>{intelligenceOcrOpening ? "Загружаем документ…" : "Загрузить и включить OCR"}</button></footer></Dialog>}
    {active && finalPreview && <Dialog title={`Итоговый просмотр · страница ${finalPreview.page + 1}`} width="min(1100px, 94vw)" onClose={() => setFinalPreview(null)}><div className="dialog-body scanner-final-preview"><p>{finalPreview.key === scannerSettingsKey(editSnapshot) ? "Изображение рассчитано обработчиком итогового PDF с текущими эффектами, факсимиле и JPEG-сжатием. Для экрана уменьшено до 1400 пикселей. OCR-слой и метаданные здесь не проверяются." : "Настройки изменились. Закройте просмотр и рассчитайте его заново."}{outputPageMode === "blocks" ? " При нескольких блоках показан первый блок, содержащий эту страницу; бюджет сжатия других блоков может отличаться." : ""}</p><img src={finalPreview.url} alt={`Итоговый вид страницы ${finalPreview.page + 1}`} /></div><footer className="dialog-actions"><button className="primary" type="button" onClick={() => setFinalPreview(null)}>Вернуться к редактированию</button></footer></Dialog>}
    {fileDragActive && <div className="scanner-file-drop-overlay" role="status"><strong>Отпустите файл здесь</strong><span>{workspaceMode === "convert" ? "Файлы добавятся в конвертер" : workspaceMode === "merge" ? "Документы добавятся к объединению" : "Один документ откроется в сканере; для нескольких можно выбрать объединение или пакетную обработку"}</span></div>}
    {pendingDroppedPaths.length > 1 && <Dialog title="Добавить перетащенные документы" onClose={() => setPendingDroppedPaths([])} width="560px"><div className="dialog-body"><p>Файлов: {pendingDroppedPaths.length}. Объединить страницы в один PDF или обработать каждый документ отдельно?</p></div><footer className="dialog-actions"><button className="secondary" type="button" onClick={() => { setBatchPaths(pendingDroppedPaths); setBatchPlan([]); setPendingDroppedPaths([]); setError(""); }}>Обработать отдельно</button><button className="primary" type="button" onClick={() => { const paths = pendingDroppedPaths; setPendingDroppedPaths([]); void addMergePaths(paths); }}>Объединить</button></footer></Dialog>}
    {hasWorkingFiles && workspaceMode !== "convert" && <section className="surface scanner-controls" inert={!!activeJob || finalPreviewing || intelligenceOcrOpening}><div className="surface-title"><h2>Настройки</h2></div><div className="surface-body scanner-control-stack">
      <button className="secondary full-width" type="button" disabled={!!activeJob || mergeInspecting || intelligenceOcrOpening} onClick={() => void chooseDocument()}>{inputPath ? "Заменить файл" : "Выбрать документ или фото"}</button>
      <button className="secondary full-width" type="button" disabled={!!activeJob || batchPlanning} onClick={() => void chooseBatch()}>Пакетная обработка</button>{batchPaths.length > 0 && <div className="notice success"><span>Выбрано файлов: {batchPaths.length}</span><button className="primary small" type="button" disabled={!!activeJob || batchPlanning} onClick={() => void prepareBatch()}>{batchPlanning ? "Проверяем имена…" : "Выбрать папку и проверить имена"}</button></div>}{documentName && <p className="selected-file">▧ {documentName}</p>}
      {batchPlan.length > 0 && <details open className="scanner-output-plan"><summary>Результаты пакета · готово {batchPlan.filter((entry) => entry.status === "done").length} из {batchPlan.length}</summary><p>Существующие файлы не заменяются. Совпадающие имена получают номер. Окончательная проверка выполняется при сохранении.</p><ol>{batchPlan.map((entry, index) => <li key={`${entry.inputPath}-${index}`}><span>{entry.inputPath.split(/[\\/]/).pop()} → <strong>{entry.outputPath.split(/[\\/]/).pop()}</strong></span><small>{({ planned: "Ожидает", working: "Обрабатывается…", done: "Готово", error: "Не сохранён" })[entry.status]}{entry.error ? `: ${entry.error}` : ""}</small></li>)}</ol><button className="primary small" type="button" disabled={!!activeJob || batchPlan.every((entry) => entry.status === "done")} onClick={() => void processBatch()}>Сохранить неготовые файлы</button></details>}
      {recoverableDraft && <div className="notice warning"><span>Есть локальный черновик настроек: {recoverableDraft.inputPath.split(/[\\/]/).pop()}</span><button type="button" className="secondary small" disabled={draftRecovering} onClick={() => void recoverDraft()}>{draftRecovering ? "Восстанавливаем черновик…" : "Восстановить черновик"}</button><button type="button" className="link-button" onClick={discardDraft}>Удалить черновик</button></div>}
      {inputPath && <label className="checkbox-row"><input type="checkbox" checked={draftEnabled} onChange={(event) => { if (event.target.checked) setDraftEnabled(true); else discardDraft(); }} /> Черновик настроек в этом окне</label>}
      {draftNotice && <p className="help-text" role="status">{draftNotice} При закрытии окна черновик удаляется. При перезагрузке окна его можно восстановить.</p>}
      <div><h3>Пресет</h3><div className="preset-grid">{presets.map(([name, description]) => <button key={name} className={preset === name ? "selected" : ""} type="button" disabled={(anonymizing || drawingTool === "redaction") && name !== "Оригинал"} onClick={() => { setPreset(name); void makePreview(inputPath, name, pageIndex); }}><strong>{name}</strong><small>{description}</small></button>)}</div></div>
      <div className="control-divider" />
      <fieldset disabled={!documentReady} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <div className="inline-heading"><h3>Факсимиле</h3>{facsimile && <button className="link-button danger" type="button" onClick={removeActiveFacsimile}>Удалить</button>}</div>
        {!facsimile ? <>
          <button className="secondary full-width" type="button" onClick={() => void chooseFacsimile()}>Добавить факсимиле</button>
          {templates.records.filter((record) => record.payload.kind === "facsimile-template").length > 0 && <select aria-label="Шаблон факсимиле" value="" disabled={templateBusy} onChange={(event) => { const template = templates.records.find((record) => record.id === event.target.value); if (template) void useTemplate(template.payload); }}><option value="">Выбрать сохранённый шаблон</option>{templates.records.filter((record) => record.payload.kind === "facsimile-template").map((record) => <option key={record.id} value={record.id}>{record.title}</option>)}</select>}
        </> : <div className="facsimile-controls">
          <strong>{editingFacsimileId ? "Редактирование: " : ""}{facsimile.fileName}</strong>
          <label>Применить<select value={facsimile.applyTo} onChange={(event) => { const applyTo = event.target.value as FacsimileState["applyTo"]; setFacsimile({ ...facsimile, applyTo, placementMode: applyTo === "current" ? "manual" : facsimile.placementMode, lockedSelection: undefined }); }}><option value="current">к текущей странице</option><option value="range">к диапазону</option><option value="all">ко всем страницам</option></select></label>
          {facsimile.applyTo === "range" && <label>Страницы<input aria-invalid={!!facsimileSelection.error} value={facsimile.pageRange} placeholder="1-3, 5" onChange={(event) => setFacsimile({ ...facsimile, pageRange: event.target.value, lockedSelection: undefined })} />{facsimileSelection.error && <small className="field-error">{facsimileSelection.error}</small>}</label>}
          {facsimile.applyTo !== "current" && <><label>Размещение<select value={facsimile.placementMode || "manual"} onChange={(event) => setFacsimile({ ...facsimile, placementMode: event.target.value as NonNullable<FacsimileState["placementMode"]> })}><option value="manual">Одинаковое положение</option><option value="region">В выбранной области</option><option value="random-region">Случайно внутри области</option></select></label>{facsimile.placementMode !== "manual" && facsimile.region && <p className="help-text">Область перемещается и растягивается прямо на документе. Координаты вводить не нужно.</p>}<label className="checkbox-row"><input type="checkbox" checked={(facsimile.randomRotationDegrees || 0) > 0} onChange={(event) => setFacsimile({ ...facsimile, randomRotationDegrees: event.target.checked ? 8 : 0 })} /> Случайный поворот на разных страницах</label>{(facsimile.randomRotationDegrees || 0) > 0 && <label>Разброс поворота <input type="range" min="1" max="30" value={facsimile.randomRotationDegrees || 8} onChange={(event) => setFacsimile({ ...facsimile, randomRotationDegrees: event.target.valueAsNumber })} /> ±{Math.round(facsimile.randomRotationDegrees || 8)}°</label>}</>}
          {visibleOnCurrentPage && currentFacsimileGeometry && <>
            <div className="facsimile-size-presets" role="group" aria-label="Примерить размер факсимиле">
              <span>Примерить размер</span>
              {[40, 60].map((mm) => <button className="secondary small" type="button" key={mm} disabled={!pageSizeMm} onClick={() => updateSharedFacsimileAppearance({ width: facsimileWidthFromMm(mm, pageSizeMm![0]) })}>{mm === 40 ? "Печать · 40 мм" : "Подпись · 60 мм"}</button>)}
            </div>
            <p className="help-text">Ширина изображения на бумаге; для круглой печати — диаметр. Это ориентиры, не обязательный стандарт. Пропорции сохраняются. Белые поля внутри картинки входят в размер.</p>
            <label>Заданный размер на выбранных страницах <input type="range" min="8" max="60" value={currentFacsimileGeometry.width * 100} onChange={(event) => updateSharedFacsimileAppearance({ width: normalizeFacsimile({ ...currentFacsimileGeometry, width: Number(event.target.value) / 100 }, previewAspect, facsimile.imageAspect).width })} /> {Math.round(currentFacsimileGeometry.width * 100)}%{pageSizeMm ? ` · ${(pageSizeMm[0] * currentFacsimileGeometry.width).toFixed(1)} мм` : ""}</label>
            {workerFacsimile && !fullscreen && <FacsimileFitSummary placement={workerFacsimile} pageIndex={pageIndex} pageSizeMm={pageSizeMm} imageAspect={facsimile.imageAspect} />}
            <label>Поворот <input type="range" min="-180" max="180" value={currentFacsimileGeometry.rotation} onChange={(event) => updateCurrentFacsimileGeometry(normalizeFacsimile({ ...currentFacsimileGeometry, rotation: Number(event.target.value) }, previewAspect, facsimile.imageAspect))} /> {currentFacsimileGeometry.rotation}°</label>
            <label>Непрозрачность на всех выбранных страницах <input type="range" min="10" max="100" value={currentFacsimileGeometry.opacity * 100} onChange={(event) => updateSharedFacsimileAppearance({ opacity: Number(event.target.value) / 100 })} /> {Math.round(currentFacsimileGeometry.opacity * 100)}%</label>
            <label className="checkbox-row"><input type="checkbox" checked={currentFacsimileGeometry.removeLightBackground} onChange={(event) => updateSharedFacsimileAppearance({ removeLightBackground: event.target.checked })} /> Удалить светлый фон на всех размещениях</label>
            <p className="help-text">{currentFacsimileGeometry.removeLightBackground
              ? "Цвет оттиска смешивается с бумагой. Текст и линии под ним остаются видны."
              : "Изображение накладывается вместе с фоном и может закрыть текст."}</p>
          </>}
          {!visibleOnCurrentPage && facsimileSelection.selection && <p className="help-text">Открытая страница не входит в выбранный диапазон факсимиле. Перейдите на одну из выбранных страниц для изменения её положения.</p>}
          {facsimileSelection.selection && facsimile.applyTo !== "current" && <><p className="help-text">Положение и угол можно настроить отдельно; размер, непрозрачность и удаление фона общие для выбранных страниц.</p><button className="secondary small" type="button" onClick={() => setFacsimile((current) => current && facsimileSelection.selection ? applyGeometryToPages(current, pageIndex, selectedFacsimilePages(facsimileSelection.selection, pageCount)) : current)}>Скопировать положение на выбранные страницы</button></>}
          <label>Название пресета<input value={facsimilePresetName} placeholder={facsimile.fileName.replace(/\.(png|jpe?g)$/i, "")} onChange={(event) => setFacsimilePresetName(event.target.value)} /></label>
          <button className="secondary small" type="button" disabled={templateBusy || !workspaceAccess.editor} onClick={() => void saveFacsimileTemplate()}>Сохранить готовый пресет</button>
          <button className="primary small" type="button" disabled={!facsimileSelection.selection} onClick={() => void commitFacsimile(false)}>{editingFacsimileId ? "Сохранить изменения" : "Зафиксировать"}</button>
        </div>}
      </fieldset>
      {templateBusy && <p role="status">Работаем с факсимиле…</p>}
      {templateError && <p className="notice error" role="alert">{templateError}</p>}
      {templateNotice && <p className="notice success" role="status">{templateNotice}</p>}
      {savedFacsimiles.length > 0 && <div className="notice success"><span>Зафиксировано факсимиле: {savedFacsimiles.length}</span><div className="facsimile-saved-list">{savedFacsimiles.map((saved, index) => <div className="facsimile-saved-row" key={saved.id}><span>{index + 1}. {saved.fileName}</span><div className="button-row"><button className="link-button" type="button" disabled={!documentReady} onClick={() => void editSavedFacsimile(saved)}>Изменить</button><button className="link-button danger" type="button" disabled={!documentReady} onClick={() => { setSavedFacsimiles((current) => current.filter((entry) => entry.id !== saved.id)); if (editingFacsimileId === saved.id) { setFacsimile(null); setEditingFacsimileId(""); } }}>Удалить</button></div></div>)}</div>{savedFacsimiles.length > 1 && <button className="secondary small" type="button" disabled={!documentReady} onClick={placeAllFacsimilesOnEveryPage}>Объединить и разместить все на каждой странице</button>}<button className="link-button danger" type="button" disabled={!documentReady} onClick={() => { setSavedFacsimiles([]); setFacsimile(null); setEditingFacsimileId(""); }}>Удалить все</button></div>}
      {facsimile && workerFacsimile && !editingFacsimileId && <button className="secondary full-width" type="button" disabled={!documentReady} onClick={() => void commitFacsimile(true)}>Зафиксировать и добавить ещё</button>}
      <div className="control-divider" />
      <label className="checkbox-row"><input type="checkbox" checked={ocrEnabled} onChange={(event) => setOcrEnabled(event.target.checked)} /> Поисковый OCR <InfoHint label="Поисковый OCR">Добавляет в PDF невидимый текстовый слой: по документу можно искать и копировать распознанный текст. Работает локально, но увеличивает время обработки.</InfoHint></label>
      {ocrEnabled && <label>Языки OCR<select value={ocrLanguages} onChange={(event) => setOcrLanguages(event.target.value)}><option value="rus+eng">Русский + английский</option><option value="rus">Русский</option><option value="eng">Английский</option></select></label>}
      <label className="checkbox-row"><input type="checkbox" checked={pdfaEnabled} onChange={(event) => setPdfaEnabled(event.target.checked)} /> Архивный PDF/A-2b <InfoHint label="PDF/A-2b">Создаёт вариант PDF для долговременного хранения со встроенным цветовым профилем и метаданными. Может увеличить размер файла; это не электронная подпись.</InfoHint></label>
      <div className="compression-controls"><h3>Сжатие PDF</h3><label>Режим<select value={compressionMode} onChange={(event) => { const mode = event.target.value as CompressionMode; const profile = compressionProfile(mode); setCompressionMode(mode); if (profile.dpi) setDpi(profile.dpi); if (profile.quality) setQuality(profile.quality); }}><option value="none">Без целевого ограничения</option><option value="balanced">Бережное · цель около 70%</option><option value="strong">Сильное · цель около 50%</option><option value="maximum">Экстремальное · цель около 12%</option></select></label><p className="help-text">Оценка считается один раз по всему файлу и не меняется при переходе между страницами. Экстремальный режим использует 96 dpi и сильное JPEG-сжатие; мелкий текст следует проверить.</p></div>
      <details><summary>Точная настройка</summary><label>Разрешение<select value={dpi} onChange={(event) => setDpi(Number(event.target.value))}><option value="96">96 dpi</option><option value="120">120 dpi</option><option value="150">150 dpi</option><option value="200">200 dpi</option><option value="300">300 dpi</option></select></label><label>Качество PDF<input type="range" min="32" max="100" value={quality} onChange={(event) => setQuality(Number(event.target.value))} /> {quality}%</label><button className="secondary small" type="button" onClick={() => { setDpi(200); setQuality(84); }}>Вернуть значения пресета</button></details>
      <details><summary>Журнал обработки · {journal.length}</summary>{journal.length === 0 ? <p className="help-text">Записей пока нет.</p> : <div className="journal-list">{journal.map((record) => <div key={record.id}><strong>{record.payload.status === "completed" ? "✓" : "!"} {record.title}</strong><span>{record.payload.inputType} · {record.payload.pageCount || 0} стр. · {record.payload.durationMs ? `${(record.payload.durationMs / 1000).toFixed(1)} с` : "—"}</span>{record.payload.appliedOperations?.length ? <small>{record.payload.appliedOperations.join(" · ")}</small> : null}{record.payload.outputSha256 ? <small title={record.payload.outputSha256}>SHA-256: {record.payload.outputSha256.slice(0, 16)}…</small> : null}</div>)}</div>}</details>
    </div></section>}
    <section ref={previewPanel} className={`surface preview-panel ${fullscreen ? "fullscreen-preview" : ""}`}><div className="surface-title scanner-workspace-header"><div className="scanner-workspace-tabs" role="tablist" aria-label="Режим сканера"><button className={workspaceMode === "document" ? "active" : ""} role="tab" aria-selected={workspaceMode === "document"} type="button" disabled={converterBusy} onClick={() => setWorkspaceMode("document")}><ScannerSymbol mode="document" />Обработка документа</button>
      <button className={workspaceMode === "merge" ? "active" : ""} role="tab" aria-selected={workspaceMode === "merge"} type="button" disabled={converterBusy} onClick={() => setWorkspaceMode("merge")}><ScannerSymbol mode="merge" />Объединение файлов</button>
      <button id="scanner-converter-tab" className={workspaceMode === "convert" ? "active" : ""} role="tab" aria-selected={workspaceMode === "convert"} aria-controls="scanner-converter" type="button" disabled={!!activeJob || mergeInspecting || intelligenceOcrOpening || finalPreviewing || batchPlanning} onClick={() => { setFullscreen(false); setWorkspaceMode("convert"); }}><ScannerSymbol mode="convert" />Конвертер файлов</button>
    </div>{workspaceMode === "document" ? inputPath && <div className="button-row">{originalUrl && <button className="secondary small" type="button" onClick={() => setShowOriginal((value) => !value)}>{showOriginal ? "Показать обработку" : "Показать оригинал"}</button>}<button className="secondary small" type="button" disabled={previewZoom <= MIN_PREVIEW_ZOOM} aria-label="Уменьшить масштаб" onClick={() => viewport.setZoom(Number((previewZoom - .25).toFixed(3)))}>−</button><button className="secondary small zoom-value" type="button" title="Сбросить масштаб и положение листа" onClick={viewport.resetView}>{previewZoomLabel(previewZoom)}</button><button className="secondary small" type="button" disabled={previewZoom >= MAX_PREVIEW_ZOOM} aria-label="Увеличить масштаб" onClick={() => viewport.setZoom(Number((previewZoom + .25).toFixed(3)))}>+</button><button className="secondary small" type="button" disabled={!documentReady} aria-pressed={viewport.fittingPage} onClick={viewport.fitPage}>Страница целиком</button><button className="secondary small" type="button" onClick={() => setFullscreen((value) => !value)}>{fullscreen ? "Закрыть полный экран" : "На весь экран"}</button><span>{documentName} · {pageCount ? `Страница ${pageIndex + 1} из ${pageCount}` : error ? "Не удалось загрузить" : "Загружаем документ…"}{pageCount && !documentReady ? error ? " · Предпросмотр недоступен" : " · Обновляем предпросмотр…" : ""}</span></div> : workspaceMode === "merge" && mergePageOrder.length > 0 && <span>{mergePaths.length} файлов · {mergePageOrder.length} страниц</span>}</div>
      {intelligenceOcrRequest && <div className="notice scanner-ocr-request" aria-label="Распознавание документа для ИИ"><strong>{intelligenceOcrOpening ? "Загружаем файл для OCR…" : intelligenceOcrBound ? `OCR ${ocrEnabled ? "включён" : "выключен"} · документ из ИИ` : "Ожидает распознавания"}</strong>{!intelligenceOcrBound && !intelligenceOcrOpening && <><span>{intelligenceOcrRequest.inputPath.split(/[\\/]/).pop()}</span><button className="secondary small" type="button" disabled={!!activeJob || mergeInspecting || network.phase !== "connected"} onClick={() => { setIntelligenceOcrError(""); setOcrLoadConfirmation({ ...intelligenceOcrRequest }); }}>Загрузить для OCR</button></>}{intelligenceOcrBound && <details><summary>Как вернуть результат в ИИ</summary><p>Сохраните полный PDF с OCR без диапазона и перестановки страниц, затем верните текст отдельной кнопкой. Проверьте полноту распознавания; автоматической отправки модели нет.</p></details>}{onDismissOcrRequest && <button className="secondary small" type="button" disabled={intelligenceOcrOpening || intelligenceOcrReturning || !!activeJob} onClick={() => onDismissOcrRequest(intelligenceOcrRequest.id)}>{intelligenceOcrRequest.fromChat ? "Отвязать от чата" : "Отвязать от разбора"}</button>}{intelligenceOcrError && !ocrLoadConfirmation && <p className="notice error" role="alert">{intelligenceOcrError}</p>}</div>}
      {workspaceMode !== "convert" && !hasWorkingFiles && recoverableDraft && <div className="notice warning"><span>Есть локальный черновик: {recoverableDraft.inputPath.split(/[\\/]/).pop()}</span><button type="button" className="secondary small" disabled={draftRecovering} onClick={() => void recoverDraft()}>{draftRecovering ? "Восстанавливаем черновик…" : "Восстановить черновик"}</button><button type="button" className="link-button" onClick={discardDraft}>Удалить черновик</button></div>}
      <ScannerConverter active={active && workspaceMode === "convert"} blocked={network.phase !== "connected"} busy={converterBusy} onBusyChange={setConverterBusy} dropHandler={converterDrop} />
      {workspaceMode === "convert" ? null : workspaceMode === "merge" ? <><div className="scanner-preview-scroll">
        {mergeSaving && <p role="status">Объединение выполняется. Дождитесь результата перед изменением порядка файлов.</p>}
        {mergePaths.length > 0 && <div className="merge-main-toolbar"><div><strong>Сборка общего документа</strong><span>Выберите лист для предпросмотра и перемещайте его между страницами других файлов.</span></div><div className="button-row"><button className="secondary" type="button" disabled={mergeInspecting || !!activeJob} onClick={() => void chooseMerge()}>Добавить файлы</button><button className="secondary danger" type="button" onClick={clearMerge}>Очистить</button></div></div>}
        {mergePageOrder.length === 0 ? <div className="drop-empty merge-drop-empty"><ScannerArtwork merge /><h2>Объедините документы</h2><p>Добавьте {scannerSourceFormats} и настройте порядок страниц с предпросмотром.</p><button className="primary" type="button" disabled={mergeInspecting || !!activeJob} onClick={() => void chooseMerge()}>{mergeInspecting ? "Загружаем файлы…" : "Выбрать несколько файлов"}</button></div> : <div className="merge-main-workspace" inert={mergeSaving || !!activeJob || mergeInspecting}>
          <aside className="merge-organizer" aria-label="Листы объединяемого документа">
            <div className="merge-file-summary">{mergePaths.map((path, index) => <div className="merge-file-row" key={path}><span><strong>{index + 1}.</strong> {path.split(/[\\/]/).pop()} · {mergePageOrder.filter((page) => page.path === path).length} стр.</span><button className="icon-button danger" type="button" aria-label={`Удалить файл ${index + 1} из объединения`} onClick={() => removeMergePath(path)}>×</button></div>)}</div>
            <div className="merge-page-list">{mergePageOrder.map((page, index) => <section className={`merge-page-card ${selectedMergePage?.id === page.id ? "active" : ""}`} key={page.id}><button className="merge-page-select" type="button" aria-label={`Показать лист ${index + 1}`} onClick={() => void previewMergePage(page)}><strong>{index + 1}</strong><span>{page.path.split(/[\\/]/).pop()}</span><small>Исходная стр. {page.pageIndex + 1}</small></button><div className="merge-page-actions"><button className="icon-button small" type="button" aria-label={`Переместить лист ${index + 1} в начало`} disabled={index === 0} onClick={() => moveMergePage(index, 0)}>⇈</button><button className="icon-button small" type="button" aria-label={`Переместить лист ${index + 1} выше`} disabled={index === 0} onClick={() => moveMergePage(index, index - 1)}>↑</button><button className="icon-button small" type="button" aria-label={`Переместить лист ${index + 1} ниже`} disabled={index === mergePageOrder.length - 1} onClick={() => moveMergePage(index, index + 1)}>↓</button><button className="icon-button small" type="button" aria-label={`Переместить лист ${index + 1} в конец`} disabled={index === mergePageOrder.length - 1} onClick={() => moveMergePage(index, mergePageOrder.length - 1)}>⇊</button></div></section>)}</div>
          </aside>
          <div className="merge-preview-pane"><div className="merge-preview-caption"><strong>{selectedMergePage ? selectedMergePage.path.split(/[\\/]/).pop() : "Лист не выбран"}</strong>{selectedMergePage && <span>Исходная страница {selectedMergePage.pageIndex + 1}</span>}</div><div className="merge-document-stage">{mergePreviewUrl && <img src={mergePreviewUrl} alt={selectedMergePage ? `Предпросмотр страницы ${selectedMergePage.pageIndex + 1} файла ${selectedMergePage.path.split(/[\\/]/).pop()}` : "Предпросмотр страницы"} style={{ aspectRatio: String(mergePreviewAspect) }} onLoad={(event) => setMergePreviewAspect(event.currentTarget.naturalWidth / Math.max(1, event.currentTarget.naturalHeight))} />}{mergePreviewing && <div className="preview-loader" role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true" /><strong>Загружаем лист</strong><small>Готовим предпросмотр выбранной страницы…</small></div>}</div></div>
        </div>}
        {pickerError || error && <div className="scanner-error"><strong>Не удалось обработать документ</strong><span>{error}</span>{selectedMergePage && <button className="secondary" type="button" onClick={() => void previewMergePage(selectedMergePage)}>Повторить предпросмотр</button>}</div>}
        {warnings.length > 0 && <div className="notice warning"><strong>Проверьте результат</strong>{warnings.map((warning) => <span key={warning}>{warning}</span>)}</div>}
        {progress && <div className="progress-panel"><div><strong>{progress.stage}</strong><span>{progress.totalPages ? `Страница ${progress.currentPage} из ${progress.totalPages}` : ""}</span></div><progress max="100" value={progress.percent} /><strong>{progress.percent}%</strong>{activeJob && activeJobModeRef.current === workspaceMode && <button className="secondary" type="button" onClick={() => void cancel()}>Отменить</button>}</div>}
        </div>
        {(mergePaths.length > 0 || resultPath) && <>{resultPath && resultKind === "single" ? <div className="ready-panel"><div><strong>✓ Объединённый PDF готов</strong><span>{resultPath}</span></div><button className="secondary" type="button" onClick={() => void openGeneratedPath(resultPath, "PDF")}>Открыть PDF</button><ScannerPrintButton key={resultPath} paths={[resultPath]} disabled={!!activeJob} /><button className="secondary" type="button" onClick={() => void revealGeneratedFile(resultPath)}>Открыть папку</button><button className="primary" type="button" disabled={!!activeJob} onClick={() => void processMerge()}>Сохранить ещё одну копию</button></div> : <div className="actionbar"><span>К файлам применяются выбранный пресет, OCR и настройки сжатия.</span><button className="primary" type="button" disabled={mergePaths.length < 2 || !mergePageOrder.length || !!activeJob || mergeInspecting} onClick={() => void processMerge()}>Объединить {mergePageOrder.length} стр. из {mergePaths.length} файлов</button></div>}</>}
      </> : <><div className={`scanner-preview-scroll${inputPath ? " scanner-document-body" : ""}`}>
      {inputPath && <div className="scanner-canvas-controls">
      {inputPath && <div className="scanner-document-tools" role="toolbar" aria-label="Инструменты документа"><span>Инструменты</span>{(["marker", "stroke", "blur", "print_blur"] as const).map((kind) => <button key={kind} className={drawingTool === kind ? "selected-tool" : ""} type="button" aria-label={drawingToolLabels[kind]} title={drawingToolLabels[kind]} aria-pressed={drawingTool === kind} disabled={!documentReady || showOriginal} onClick={() => { if (effectsPanel.current) effectsPanel.current.open = false; setDrawingTool((current) => current === kind ? null : kind); }}><DrawingToolIcon kind={kind} /></button>)}{isColoredAnnotationKind(drawingTool) && <AnnotationColorPicker kind={drawingTool} value={drawingColors[drawingTool]} label={drawingTool === "marker" ? "Цвет нового маркера" : "Цвет нового штриха"} disabled={!documentReady || showOriginal} onChange={(color) => setDrawingColors((current) => ({ ...current, [drawingTool]: annotationColor(drawingTool, color) }))} />}</div>}
      {inputPath && <fieldset disabled={!documentReady} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}><details ref={effectsPanel} className="applied-effects-panel"><summary aria-disabled={!documentReady || !annotations.length} onClick={(event) => { if (!documentReady || !annotations.length) event.preventDefault(); else setDrawingTool(null); }}>Добавленные эффекты · {annotations.length}</summary><div>{annotations.map((entry) => <section className="geometry-control-card" key={entry.id}><div className="geometry-card-header"><button className="link-button" type="button" onClick={() => { setPageIndex(entry.page); setSelectedOverlay({ kind: "annotation", id: entry.id }); void makePreview(inputPath, preset, entry.page); }}><strong>Стр. {entry.page + 1} · {drawingToolLabels[entry.kind]}</strong></button><button className="icon-button danger" type="button" aria-label={`Удалить эффект ${drawingToolLabels[entry.kind]} со страницы ${entry.page + 1}`} onClick={() => { setAnnotations((items) => items.filter((item) => item.id !== entry.id)); setSelectedOverlay(null); }}>×</button></div><label className="geometry-intensity"><span>{drawingIntensityLabels[entry.kind]}</span><span><input aria-label={`${drawingIntensityLabels[entry.kind]} «${drawingToolLabels[entry.kind]}», страница ${entry.page + 1}`} type="range" min="5" max="100" value={Math.round(entry.intensity * 100)} onChange={(event) => updateAnnotationIntensity(entry.id, event.target.valueAsNumber)} /><output>{Math.round(entry.intensity * 100)}%</output></span></label>{isColoredAnnotationKind(entry.kind) && <AnnotationColorPicker kind={entry.kind} value={entry.color} label={`Цвет «${drawingToolLabels[entry.kind]}», страница ${entry.page + 1}`} onChange={(color) => setAnnotations((items) => updateAnnotationColor(items, entry.id, color))} />}</section>)}</div></details></fieldset>}
      {isPdfSource && <div className="scanner-edit-actions" role="toolbar" aria-label="Обезличивание PDF">
        <button className="secondary small" type="button" disabled={!documentReady || !!activeJob || showOriginal || finalPreviewing} aria-pressed={drawingTool === "redaction"}
          onClick={toggleRedaction}>Отметить область скрытия</button>
        {drawingTool === "redaction" && <span>Протяните рамку вокруг реквизита на странице.</span>}
        {redactions.length > 0 && <details className="scanner-anonymization-areas"><summary>Области · {redactions.length}</summary>
            <ul className="plain-list">{redactions.map((area, index) => <li key={area.id}>
              <button className="link-button" type="button" disabled={!documentReady || !!activeJob} onClick={() => {
                setDrawingTool(null); setShowOriginal(false); setPageIndex(area.page); setSelectedOverlay({ kind: "redaction", id: area.id });
                void makePreview(inputPath, preset, area.page);
              }}>Область {index + 1} · стр. {area.page + 1}</button>
              <button className="icon-button danger" type="button" disabled={!!activeJob} aria-label={`Удалить область ${index + 1}`}
                onClick={() => { setRedactions((current) => current.filter((entry) => entry.id !== area.id)); setSelectedOverlay(null); }}>×</button>
            </li>)}</ul>
          </details>}
      </div>}
      {inputPath && <div className="scanner-edit-actions" role="toolbar" aria-label="История изменений документа"><button className="secondary small" type="button" disabled={!!activeJob || previewing || !(editHistory.current.canUndo || editHistory.current.hasPending(editSnapshot))} onClick={() => undoEdits()}>↶ Отменить</button><button className="secondary small" type="button" disabled={!!activeJob || previewing || !editHistory.current.canRedo} onClick={() => undoEdits(true)}>↷ Повторить</button><span role="status">{dirty ? "Есть несохранённые изменения" : resultKind === "single" || resultKind === "split" ? "Настройки сохранены в PDF" : "Исходный файл не изменяется"}</span><button className="secondary small" type="button" disabled={!documentReady || !!activeJob || finalPreviewing} onClick={() => void makeFinalPreview()}>{finalPreviewing ? "Рассчитываем итоговый вид…" : "Проверить итоговый вид"}</button></div>}
      <details className="scanner-preview-help"><summary>О предпросмотре</summary><p className="help-text scanner-preview-disclaimer">Интерактивный вид — для размещения инструментов. Размытие и качество сжатия проверяйте кнопкой «Проверить итоговый вид». Колёсико масштабирует под курсором; «Страница целиком» вписывает обе стороны листа. Перетаскивайте свободное поле или лист средней кнопкой мыши.</p></details>
      <ScannerPreparationStatus pageCount={pageCount} preparation={preparation} />
      {fullscreen && visibleOnCurrentPage && workerFacsimile && facsimile && <FacsimileFitSummary placement={workerFacsimile} pageIndex={pageIndex} pageSizeMm={pageSizeMm} imageAspect={facsimile.imageAspect} />}
      {inputPath && pageCount > 0 && <ScannerPageControls disabled={!documentReady} error={outputPageSelection.error || outputBlockSelection.error} summary={outputPageMode === "blocks" ? `${pageOrder.length} стр. · ${outputBlockSelection.blocks.length} файлов по блокам` : outputPageMode === "range" ? `${outputPageSelection.order.length} из ${pageOrder.length} стр. · выбранный диапазон` : `${pageOrder.length} стр. · один PDF`}>
        <div className="page-editor"><span>Итоговый порядок ({pageOrder.length}):</span><div>{pageWindow.omittedBefore > 0 && <span className="page-gap">…{pageWindow.omittedBefore}…</span>}{pageWindow.pages.map((sourceIndex) => <button key={sourceIndex} className={sourceIndex === pageIndex ? "active" : ""} type="button" onClick={() => { setPageIndex(sourceIndex); void makePreview(inputPath, preset, sourceIndex); }}>{sourceIndex + 1}{pageRotations[sourceIndex] ? ` · ${pageRotations[sourceIndex]}°` : ""}</button>)}{pageWindow.omittedAfter > 0 && <span className="page-gap">…{pageWindow.omittedAfter}…</span>}</div><label className="page-jump">К странице<GroupedNumberInput min="1" max={pageCount} value={pageIndex + 1} onValueChange={(numberText) => { const selected = Math.max(0, Math.min(pageCount - 1, Number(numberText) - 1)); setPageIndex(selected); void makePreview(inputPath, preset, selected); }} /></label><button className="secondary small" type="button" onClick={() => moveCurrentPage(-1)}>← Раньше</button><button className="secondary small" type="button" onClick={() => moveCurrentPage(1)}>Позже →</button><button className="secondary small" type="button" onClick={() => rotateCurrentPage(-90)}>↶ 90°</button><button className="secondary small" type="button" onClick={() => rotateCurrentPage(90)}>↷ 90°</button><button className="secondary small danger" type="button" onClick={deleteCurrentPage}>Удалить страницу</button><button className="link-button" type="button" onClick={resetPageOrder}>Сбросить</button></div>
        <div className="output-page-selection">
          <label>Сохранение страниц<select value={outputPageMode} onChange={(event) => changeOutputPageMode(event.target.value as OutputSaveMode)}><option value="all">Один PDF · все страницы</option><option value="range">Один PDF · выбранные страницы</option><option value="blocks">Несколько PDF · блоки страниц</option></select></label>
          {outputPageMode === "range" && <label>Номера страниц готового PDF<input aria-invalid={!!outputPageSelection.error} value={outputPageRange} placeholder="1-3, 5, 8-10" onChange={(event) => setOutputPageRange(event.target.value)} /></label>}
          {outputPageMode === "blocks" ? <div className="split-blocks"><p>Страницы указываются по итоговому порядку. Одна страница может входить в несколько блоков.</p>{outputBlocks.map((block, index) => <div className="split-block-row" key={block.id}><label>Название файла<input aria-label={`Название блока ${index + 1}`} value={block.name} placeholder={`Блок ${index + 1}`} onChange={(event) => updateOutputBlock(block.id, { name: event.target.value })} /></label><label>Страницы<input aria-label={`Страницы блока ${index + 1}`} aria-invalid={!!outputBlockSelection.error} value={block.pageRange} placeholder="1-3, 7, 10-12" onChange={(event) => updateOutputBlock(block.id, { pageRange: event.target.value })} /></label><button className="icon-button danger" type="button" aria-label={`Удалить блок ${index + 1}`} onClick={() => setOutputBlocks((current) => current.filter((entry) => entry.id !== block.id))}>×</button></div>)}<div className="split-block-footer"><button className="secondary small" type="button" onClick={addOutputBlock}>Добавить блок</button><span>{outputBlockSelection.error ? <small className="field-error">{outputBlockSelection.error}</small> : `Будет создано файлов: ${outputBlockSelection.blocks.length}.`}</span></div></div> : <span>{outputPageSelection.error ? <small className="field-error">{outputPageSelection.error}</small> : `Будет сохранено страниц: ${outputPageSelection.order.length}. Перестановка и удаления учитываются.`}</span>}
        </div>
      </ScannerPageControls>}
      </div>}
      {!inputPath ? <div className="drop-empty scanner-document-empty"><ScannerArtwork /><h2>Перетащите документ сюда</h2><p>{scannerSourceFormats}. Каждое изображение откроется как одна страница.</p><button className="primary" type="button" disabled={intelligenceOcrOpening || !!activeJob} onClick={() => void chooseDocument()}>Выбрать файл</button><details className="scanner-empty-options"><summary>Другие способы обработки</summary><button className="secondary" type="button" disabled={!!activeJob || batchPlanning} onClick={() => void chooseBatch()}>Пакетная обработка</button><button className="secondary" type="button" onClick={() => setWorkspaceMode("merge")}>Объединить несколько файлов</button></details></div> : <div className={`preview-workspace ${pageCount > 1 ? "" : "single-page"}`}>
        {pageCount > 1 && <aside className="page-strip" aria-label="Страницы">{pageWindow.omittedBefore > 0 && <span className="page-gap">+{pageWindow.omittedBefore}</span>}{pageWindow.pages.map((sourceIndex) => <button key={sourceIndex} className={pageIndex === sourceIndex ? "active" : ""} type="button" disabled={!documentReady} onClick={() => { setPageIndex(sourceIndex); void makePreview(inputPath, preset, sourceIndex); }}><span>{sourceIndex + 1}</span></button>)}{pageWindow.omittedAfter > 0 && <span className="page-gap">+{pageWindow.omittedAfter}</span>}</aside>}
        <div ref={stageElement} className={`document-stage ${viewport.panning ? "panning" : ""} ${drawingTool ? "has-drawing-tool" : ""}`} role="region" tabIndex={0} aria-label="Область просмотра документа: колёсико масштабирует под курсором, свободное поле перемещается мышью, стрелки прокручивают" title="Колёсико — масштаб под курсором. Перетаскивайте свободное поле или лист средней кнопкой. Shift + колёсико — прокрутка." onScroll={viewport.rememberCenter} onPointerDownCapture={viewport.startPan} onPointerMoveCapture={viewport.movePan} onPointerUpCapture={viewport.stopPan} onPointerCancelCapture={viewport.stopPan} onLostPointerCapture={viewport.stopPan} onKeyDown={viewport.panFromKeyboard}>
          <div className="document-canvas" style={{ width: viewport.layout.canvasWidth, height: viewport.layout.canvasHeight }}>
          <div ref={pageElement} className={`document-page real-preview ${drawingTool ? "drawing-tool-active" : ""}`} role="group" tabIndex={0} aria-label={drawingTool ? `Полотно документа: применить инструмент «${{ redaction: "Скрытие", marker: "Маркер", stroke: "Штрих", blur: "Размытие", print_blur: "Размытие для печати" }[drawingTool]}» клавишей Enter или протянуть мышью` : "Полотно документа"} style={{ left: viewport.layout.pageLeft, top: viewport.layout.pageTop, width: viewport.layout.pageWidth, height: viewport.layout.pageHeight }} onKeyDown={drawFromKeyboard} onPointerDown={startDrawingOnPage} onPointerMove={moveInteractive} onPointerUp={stopInteractive} onPointerCancel={stopInteractive} onLostPointerCapture={stopInteractive}>
            {previewUrl && <img className="page-image" draggable={false} src={displayedPreviewUrl} alt={`${showOriginal ? "Оригинал" : "Обработка"} страницы ${pageIndex + 1}`} onLoad={(event) => { setPreviewAspect(event.currentTarget.naturalWidth / Math.max(1, event.currentTarget.naturalHeight)); setLoadedPreviewUrl(event.currentTarget.getAttribute("src") || ""); }} onError={() => { setLoadedPreviewUrl(""); setError("Не удалось показать изображение страницы. Повторите загрузку документа."); }} />}
            {(previewing || (!!previewUrl && loadedPreviewUrl !== displayedPreviewUrl && !error)) && <div className="preview-loader" role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true" /><strong>Загружаем документ</strong><small>Подготавливаем страницу и рассчитываем весь файл…</small></div>}
            {!previewing && error && !previewUrl && <div className="preview-loader" role="alert"><strong>Предпросмотр недоступен</strong><small>{error}</small></div>}
            {documentReady && !showOriginal && facsimile && facsimile.applyTo !== "current" && facsimile.placementMode !== "manual" && facsimile.region && <div className="facsimile-region editable-geometry selected" role="button" tabIndex={0} aria-label="Область размещения факсимиле: перетаскивайте или изменяйте размер за углы" style={{ left: `${facsimile.region[0] * 100}%`, top: `${facsimile.region[1] * 100}%`, width: `${facsimile.region[2] * 100}%`, height: `${facsimile.region[3] * 100}%` }} onPointerDown={(event) => startRegionDrag("move", event)}><ResizeHandles onStart={(handle, event) => startRegionDrag(handle, event)} /></div>}
            {documentReady && !showOriginal && redactions.filter((entry) => entry.page === pageIndex).map((entry) => <div key={entry.id} className={`redaction-overlay editable-geometry ${selectedOverlay?.kind === "redaction" && selectedOverlay.id === entry.id ? "selected" : ""} ${entry.color}`} role="button" tabIndex={0} aria-label={`Область скрытия на странице ${entry.page + 1}`} style={{ left: `${entry.x * 100}%`, top: `${entry.y * 100}%`, width: `${entry.width * 100}%`, height: `${entry.height * 100}%` }} onKeyDown={(event) => nudgeOverlay("redaction", entry.id, event)} onPointerDown={(event) => startRectDrag("redaction", entry.id, "move", event)}>{selectedOverlay?.kind === "redaction" && selectedOverlay.id === entry.id && <ResizeHandles onStart={(handle, event) => startRectDrag("redaction", entry.id, handle, event)} />}</div>)}
            {documentReady && !showOriginal && annotations.filter((entry) => entry.page === pageIndex).map((entry) => <div key={entry.id} className={`annotation-overlay editable-geometry ${entry.kind} ${entry.shape} ${selectedOverlay?.kind === "annotation" && selectedOverlay.id === entry.id ? "selected" : ""}`} role="button" tabIndex={0} aria-label={`${{ marker: "Маркер", stroke: "Штрих", blur: "Размытие", print_blur: "Размытие для печати" }[entry.kind]} на странице ${entry.page + 1}`} style={{ left: `${entry.x * 100}%`, top: `${entry.y * 100}%`, width: `${entry.width * 100}%`, height: `${entry.height * 100}%`, backgroundColor: entry.kind === "marker" ? annotationColor(entry.kind, entry.color) : undefined, color: entry.kind === "stroke" ? annotationColor(entry.kind, entry.color) : undefined, opacity: entry.intensity, backdropFilter: entry.kind === "blur" ? `blur(${2 + entry.intensity * 10}px)` : entry.kind === "print_blur" ? `blur(${4 + entry.intensity * 14}px)` : undefined } as CSSProperties} onKeyDown={(event) => nudgeOverlay("annotation", entry.id, event)} onPointerDown={(event) => startRectDrag("annotation", entry.id, "move", event)}>{selectedOverlay?.kind === "annotation" && selectedOverlay.id === entry.id && <ResizeHandles onStart={(handle, event) => startRectDrag("annotation", entry.id, handle, event)} />}</div>)}
            {documentReady && !showOriginal && visibleSavedFacsimiles.map(({ saved, placement }, index) => <div className="facsimile real saved" role="button" tabIndex={0} aria-label={`Изменить зафиксированное факсимиле ${saved.fileName}`} key={`${saved.id}-${index}`} style={facsimileOverlayStyle(positionFacsimileInRegion(placement, pageIndex), { pageAspect: previewAspect, imageAspect: saved.imageAspect })} onClick={() => void editSavedFacsimile(saved)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void editSavedFacsimile(saved); } }}><img src={placement.imageUrl} alt="Зафиксированное факсимиле" style={facsimileInkStyle(placement)} /></div>)}
            {documentReady && !showOriginal && visibleOnCurrentPage && workerFacsimile && currentFacsimileGeometry && <div ref={activeStamp} className="facsimile real editable-geometry selected" role="button" tabIndex={0} aria-label="Факсимиле: перемещайте стрелками или мышью, меняйте размер и поворот ручками" style={facsimileOverlayStyle(positionFacsimileInRegion(workerFacsimile, pageIndex), { pageAspect: previewAspect, imageAspect: facsimile.imageAspect })} onKeyDown={nudge} onPointerDown={(event) => startFacsimileDrag("move", event)}><img src={facsimile.imageUrl} alt="Факсимиле" onLoad={(event) => { const aspect = event.currentTarget.naturalWidth / Math.max(1, event.currentTarget.naturalHeight); setFacsimile((current) => current && Math.abs(current.imageAspect - aspect) > .001 ? { ...current, imageAspect: aspect } : current); }} style={facsimileInkStyle(currentFacsimileGeometry)} /><button className="facsimile-resize-handle" type="button" aria-label="Изменить размер факсимиле" onPointerDown={(event) => startFacsimileDrag("resize", event)} /><button className="facsimile-rotate-handle" type="button" aria-label="Повернуть факсимиле" onPointerDown={(event) => startFacsimileDrag("rotate", event)}>↻</button></div>}
          </div>
          </div>
        </div>
      </div>}
      </div>
      <div className="scanner-result-footer">
      {pickerError || error && <div className="scanner-error"><strong>Не удалось обработать документ</strong><span>{error}</span><div><button className="secondary" type="button" disabled={!!activeJob || finalPreviewing || batchPlanning} onClick={() => { if (retryOperation === "save") void processDocument(); else if (retryOperation === "batch") { if (batchPlan.length) void processBatch(); else void prepareBatch(); } else if (retryOperation === "final-preview") void makeFinalPreview(); else void makePreview(); }}>{scannerRetryLabel(retryOperation)}</button>{ocrEnabled && <button className="secondary" type="button" onClick={() => setOcrEnabled(false)}>Без OCR</button>}<button className="secondary" type="button" disabled={!!activeJob || mergeInspecting} onClick={() => void chooseDocument()}>Другой файл</button></div></div>}
      {splitOutcomes.length > 0 && <details className="scanner-output-plan"><summary>Результаты блоков · готово {splitOutcomes.filter((entry) => entry.status === "done").length} из {splitOutcomes.length}</summary><ol>{splitOutcomes.map((entry) => <li key={entry.outputPath}><strong>{entry.outputPath}</strong><small>{({ planned: "Не запущен", working: "Обрабатывается…", done: "Готово", error: "Не сохранён" })[entry.status]}{entry.error ? `: ${entry.error}` : ""}</small></li>)}</ol></details>}
      {warnings.length > 0 && <details className="notice warning scanner-preview-warnings"><summary>Проверьте результат · {warnings.length}</summary>{warnings.map((warning) => <p key={warning}>{warning}</p>)}</details>}
      {inputPath && <details className="scanner-result-details"><summary>Сведения о файле{ocrText ? " и распознанный текст" : ""}</summary>
      {inputPath && <ScannerSizeSummary inputPath={inputPath} resultPath={resultPath} resultKind={resultKind} originalBytes={originalBytes} estimatedOutputBytes={estimatedOutputBytes} savedResult={savedResultSize}>{pageSizeMm && <span>Страница: {pageSizeMm[0].toFixed(1)} × {pageSizeMm[1].toFixed(1)} мм</span>}{ocrConfidence != null && <span>Средняя уверенность OCR: {ocrConfidence.toFixed(1)}%</span>}</ScannerSizeSummary>}
      {ocrText && <details className="ocr-result"><summary>Распознанный текст · сомнительных слов: {lowConfidenceWords.length}</summary><textarea readOnly rows={10} value={ocrText} aria-label="Распознанный текст" />{lowConfidenceWords.length > 0 && <div className="low-confidence-list">{lowConfidenceWords.slice(0, 100).map((word, index) => <span key={`${word.page}-${index}`} title={`Страница ${word.page}`}>{word.text} · {word.confidence.toFixed(0)}%</span>)}</div>}<p className="help-text">Текст показывается только в текущем окне и не записывается в журнал обработки.</p></details>}
      </details>}
      {progress && (activeJob || !resultPath) && <div className="progress-panel"><div><strong>{progress.stage}</strong><span>{progress.totalPages ? `Страница ${progress.currentPage} из ${progress.totalPages}` : ""}</span></div><progress max="100" value={progress.percent} /><strong>{progress.percent}%</strong>{activeJob && activeJobModeRef.current === workspaceMode && <button className="secondary" type="button" onClick={() => void cancel()}>Отменить</button>}</div>}
      {(inputPath || batchPaths.length > 0 || resultPath) && <>{resultPath ? resultKind === "batch" || resultKind === "split" ? <div className="ready-panel"><div><strong>✓ {resultKind === "split" ? splitOutcomes.every((entry) => entry.status === "done") ? "Блоки PDF готовы" : "Сохранена часть блоков" : batchPlan.every((entry) => entry.status === "done") ? "Пакет готов" : "Сохранена часть пакета"}</strong><span>{resultPath}</span></div><button className="primary" type="button" onClick={() => void openGeneratedPath(resultPath, "папку")}>Открыть папку</button><ScannerPrintButton key={resultPath} paths={printablePdfs(resultKind === "split" ? splitOutcomes : batchPlan)} disabled={!!activeJob} /><button className="secondary" type="button" onClick={() => { if (resultKind === "batch") setBatchPaths([]); setResultPath(""); setResultKind(""); setProgress(null); }}>{resultKind === "split" ? "Изменить блоки" : "Другой пакет"}</button></div> : <div className="ready-panel"><div><strong>✓ PDF готов</strong><span>{resultPath}</span></div><button className="secondary" type="button" onClick={() => void openGeneratedPath(resultPath, "PDF")}>Открыть PDF</button><ScannerPrintButton key={resultPath} paths={[resultPath]} disabled={!!activeJob} /><button className="secondary" type="button" onClick={() => void revealGeneratedFile(resultPath)}>Открыть папку</button><button className="primary" disabled={!documentReady || !!activeJob || (!anonymizing && (!!facsimileSelection.error || !!outputPageSelection.error || !!outputBlockSelection.error))} type="button" onClick={() => void processDocument()}>{anonymizing ? "Проверить и сохранить копию" : "Сохранить ещё одну версию"}</button><button className="secondary" type="button" disabled={!!activeJob || mergeInspecting} onClick={clearDocument}>Другой файл</button></div> : <div className="actionbar"><span>{anonymizing ? "Все страницы исходного PDF · проверка реквизитов после обработки" : facsimileSelection.error || outputPageSelection.error || outputBlockSelection.error || (facsimile ? "Факсимиле перемещается и поворачивается мгновенно, без повторной загрузки документа" : outputPageMode === "blocks" ? "Настройте блоки и сохраните несколько PDF" : "Выберите пресет и сохраните новый PDF")}</span><button className="primary" disabled={!documentReady || !!activeJob || (!anonymizing && (!!facsimileSelection.error || !!outputPageSelection.error || !!outputBlockSelection.error))} type="button" onClick={() => void processDocument()}>{anonymizing ? "Проверить и сохранить копию" : outputPageMode === "blocks" ? "Сохранить блоки PDF" : "Сохранить PDF"}</button></div>}</>}
      {intelligenceOcrCandidate && onIntelligenceOcrReady && <div className="notice scanner-ocr-return" aria-label="Готовый результат OCR для ИИ"><button className="secondary" type="button" disabled={!!activeJob || intelligenceOcrReturning || network.phase !== "connected"} onClick={() => void returnIntelligenceOcr()}>{intelligenceOcrReturning ? "Проверяем сохранённый PDF…" : intelligenceOcrRequest?.fromChat ? "Прикрепить PDF к исходному чату" : "Вернуть распознанный текст в ИИ"}</button><details><summary>О передаче результата</summary><p>Полный PDF с текстом OCR сохранён. {intelligenceOcrRequest?.fromChat ? "Он появится в черновике сообщения в исходном чате." : "В окне ИИ он добавится в текущую задачу."} Отправка модели выполняется отдельно.</p></details></div>}
      {resultActionError && belongsToScannerResult(resultActionError, workspaceMode, resultPath) && <ScannerResultActionNotice failure={resultActionError} onDismiss={() => { resultActionGeneration.current += 1; setResultActionError(null); }} />}
      </div>
      </>}
      {workspaceMode === "merge" && resultActionError && belongsToScannerResult(resultActionError, workspaceMode, resultPath) && <ScannerResultActionNotice failure={resultActionError} onDismiss={() => { resultActionGeneration.current += 1; setResultActionError(null); }} />}
    </section>
    {anonymizationOpen && inputPath && previewSession.current?.sourceFingerprint && <PdfAnonymizationDialog
      inputPath={inputPath} fingerprint={previewSession.current.sourceFingerprint} rotations={pageRotations}
      masks={redactions.map(({ id: _id, page, ...area }) => ({ ...area, pages: [page] }))}
      onClose={() => setAnonymizationOpen(false)} />}
  </div>;
}
