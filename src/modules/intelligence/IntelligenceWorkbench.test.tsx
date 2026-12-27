import { GroupedNumberInput, canonicalNumberText } from "../../components/GroupedNumberInput";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/Dialog";
import { IntelligenceChat } from "./IntelligenceChat";
import { IntelligenceWorkbench, evidenceAuditTimeoutMilliseconds } from "./IntelligenceWorkbench";
import { destinationLabels, fieldDefinitions } from "./workbenchModel";
import { SourceFactsDesk } from "./SourceFactsDesk";
import { EvidenceQuotes, ResultReview } from "./ResultReview";
import { TaskGoalPicker, type TaskGoalPickerProps } from "./TaskGoalPicker";
import { TASK_GOAL_OPTIONS } from "./taskGoalSelection";
import { repairDateFromSource } from "./sourceRepairs";
import { AutomaticConditionsSummary } from "./AutomaticConditionsSummary";
import { runProposalQuotePreparation, runResponsePreparation, type ResponsePreparationRequest } from "./responsePreparationWorker";
import { ProposalAnalysisProvenance } from "./ProposalAnalysisProvenance";
import { ProposalWorkingHost } from "../proposals/ProposalWorkingRoute";
import { PROPOSAL_AREAS } from "./proposalAreaPlan";
import { buildProposalQuotePlan, isProposalQuoteSelectionCandidate } from "./proposalQuotePlan";
import type { ProposalQuotePreparationWireRequest, ProposalQuoteProvenance } from "./proposalQuotePreparation";
import { runEvidenceAudit, type EvidenceAuditRequest, type EvidenceAuditReply } from "./evidenceAuditWorker";
import type { IntelligenceDestination, IntelligenceHandoff, IntelligenceSource } from "./workbenchTypes";
import { createTaskDocumentSession, reduceTaskDocumentSession, taskDocumentOriginKey, type TaskDocumentOrigin, type TaskDocumentSession } from "./taskDocumentSession";

// Exercise the real component's state, effects and callbacks. Native IO and
// inference are mocked boundaries; the response schema and handoff model are real.
const runtime = vi.hoisted(() => ({ cursor: 0, changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>, effects: [] as Array<() => void>,
  editor: true, phase: "connected", chooseOpen: vi.fn(), invoke: vi.fn(), workspace: vi.fn(), testConnection: vi.fn(), probe: vi.fn(), analyze: vi.fn(), cancel: vi.fn(), sourceKey: vi.fn(),
}));
vi.mock("react", async (original) => {
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => { const index = runtime.cursor++; if (!runtime.slots[index] || !same(runtime.slots[index].deps, deps)) runtime.slots[index] = { value: factory(), deps }; return runtime.slots[index].value; };
  return { ...await original<typeof import("react")>(),
    useState: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial }; return [runtime.slots[index].value, (next: unknown) => { const value = typeof next === "function" ? next(runtime.slots[index].value) : next; if (!Object.is(value, runtime.slots[index].value)) { runtime.slots[index].value = value; runtime.changed = true; } }]; },
    useRef: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } }; return runtime.slots[index].value; }, useMemo: memo,
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => { const index = runtime.cursor++; const previous = runtime.slots[index]; if (previous && same(previous.deps, deps)) return; runtime.slots[index] = { ...previous, deps }; runtime.effects.push(() => { previous?.cleanup?.(); const cleanup = effect(); runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined; }); },
  };
});
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: runtime.editor, message: "Тестовый режим" }) }));
vi.mock("../../lib/networkDiagnostics", () => ({ useNetworkAccess: () => ({ phase: runtime.phase }), networkAccessIsPaused: () => runtime.phase !== "connected", invoke: runtime.invoke }));
vi.mock("../../lib/files", () => ({ chooseOpenPath: runtime.chooseOpen }));
vi.mock("../../lib/storage", () => ({ getWorkspaceInfo: runtime.workspace }));
// Exercise the parent side of the chat handoff without mounting a second
// component tree or opening the browser's local history database.
vi.mock("./IntelligenceChat", () => ({ IntelligenceChat: () => null }));
vi.mock("./connectionApi", async (original) => ({ ...await original<typeof import("./connectionApi")>(), testIntelligenceConnection: runtime.testConnection, runIntelligenceChat: runtime.probe, runIntelligenceAnalysis: runtime.analyze, runContractFactAnalysis: runtime.analyze, cancelIntelligenceRequest: runtime.cancel }));
// The real SHA-256 implementation has its own actual-WebCrypto tests. Keep this
// async boundary controllable without running child components or native IO.
vi.mock("./taskSourceIdentity", () => ({ taskSourceSnapshotKey: runtime.sourceKey }));

interface NodeProps { onValueChange?: (value: string) => unknown; children?: ReactNode; value?: unknown; checked?: boolean; id?: string; title?: string; type?: string; disabled?: boolean; className?: string; open?: boolean; hidden?: boolean; readOnly?: boolean; ref?: { current: { focus: () => void } | null }; "aria-label"?: string; onClick?: (event?: { currentTarget: Pick<HTMLElement, "focus"> }) => unknown; onChange?: (event: { target: { value: string; checked: boolean } }) => unknown; onConfirm?: () => unknown; onClose?: () => void; }
let tree: ReactNode;
let props: Parameters<typeof IntelligenceWorkbench>[0];
let localValues: Map<string, string>;
let transfer: ReturnType<typeof vi.fn<(handoff: IntelligenceHandoff) => void>>;
function render(next = props) { props = next; runtime.cursor = 0; runtime.changed = false; tree = IntelligenceWorkbench(props); for (const effect of runtime.effects.splice(0)) effect(); }
async function flush() { for (let i = 0; i < 30; i++) { await Promise.resolve(); if (runtime.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<NodeProps>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (isValidElement<Parameters<typeof ResultReview>[0]>(node) && node.type === ResultReview) return nodes(ResultReview(node.props)); if (isValidElement<Parameters<typeof EvidenceQuotes>[0]>(node) && node.type === EvidenceQuotes) return nodes(EvidenceQuotes(node.props)); if (!isValidElement<NodeProps>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode = tree): string { if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join(""); if (isValidElement<Parameters<typeof ResultReview>[0]>(node) && node.type === ResultReview) return text(ResultReview(node.props)); if (isValidElement<Parameters<typeof EvidenceQuotes>[0]>(node) && node.type === EvidenceQuotes) return text(EvidenceQuotes(node.props)); if (isValidElement<NodeProps>(node)) return text(node.props.children ?? null); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function button(label: string) { const found = nodes().find((node) => node.type === "button" && text(node.props.children) === label); if (!found) throw new Error(`Кнопка не найдена: ${label}`); return found; }
function incompleteButton(destination: string) {
  const card = nodes().find((node) => node.props.className === "iw-card" && (node.props as unknown as { 'data-destination'?: string })['data-destination'] === Object.entries(destinationLabels).find(([, label]) => label === destination)?.[0]);
  const found = card && nodes(card).find((node) => node.type === "button" && ["Открыть неполный черновик", "Открыть КП — проверить цену и условия"].includes(text(node.props.children)));
  if (!found) throw new Error(`Неполный черновик недоступен: ${destination}`);
  return found;
}
function control(id: string) { const found = nodes().find((node) => node.props.id === id); if (!found) throw new Error(`Поле не найдено: ${id}`); return found; }
function labeled(label: string) { const found = nodes().find((node) => node.props["aria-label"] === label); if (!found) throw new Error(`Элемент не найден: ${label}`); return found; }
function sourceId(name: string) { const found = nodes().find((node) => node.type === "li" && text(node.props.children).includes(name)); if (!found?.key) throw new Error(`Источник не найден: ${name}`); return String(found.key); }
function field(key: string) { const found = nodes().find((node) => typeof node.props.id === "string" && /^iw-[0-9a-f]{8}-/.test(node.props.id) && node.props.id.endsWith(`-${key}`)); if (!found) throw new Error(`Поле карточки не найдено: ${key}`); return found; }
async function selectPreparationMethod(method: "model" | "source-contract" | "whole-proposal") { labeled(method === "model" ? "Подготовка с ИИ" : method === "whole-proposal" ? "Полный КП по исходным фактам" : "Локальная подготовка по полному договору").props.onChange!({ target: { value: method, checked: true } }); await flush(); }
async function click(label: string) { if (label === "Подготовить по договору без модели") await selectPreparationMethod("source-contract"); button(label).props.onClick!(); await flush(); }
function goalPicker(): TaskGoalPickerProps { return nodes().find((node) => node.type === TaskGoalPicker)!.props as unknown as TaskGoalPickerProps; }
async function selectGoals(...selected: IntelligenceDestination[]) { goalPicker().onChange(selected); await flush(); }
function preparationButton() { const task = nodes().find((node) => node.props.className === "surface iw-task")!; return nodes(task).find((node) => node.type === "button" && node.props.className === "primary")!; }
function chatProps() { return nodes().find(node => node.type === IntelligenceChat)!.props as unknown as Parameters<typeof IntelligenceChat>[0]; }
function taskTools() { return nodes().find((node) => node.props.className === "iw-task-tools")!; }
async function prepare() { await selectPreparationMethod("model"); preparationButton().props.onClick!(); await flush(); }
async function edit(id: string, value: string) {
  const { props: field } = control(id);
  if (field.onValueChange) field.onValueChange(canonicalNumberText(value));
  else field.onChange!({ target: { value, checked: false } });
  await flush();
}
async function editLabeled(label: string, value: string) { labeled(label).props.onChange!({ target: { value, checked: false } }); await flush(); }
async function toggle(label: string, checked: boolean) { const found = nodes().find((node) => node.props["aria-label"] === label); if (!found) throw new Error(`Чекбокс не найден: ${label}`); found.props.onChange!({ target: { value: "", checked } }); await flush(); }
async function reviewVisibleFindings(resultIndex?: number) { const checks = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "") && (resultIndex === undefined || node.props["aria-label"]?.endsWith(`результата ${resultIndex}`))); for (const check of checks) check.props.onChange!({ target: { value: "", checked: true } }); await flush(); }
async function confirm() { nodes().find((node) => node.type === ConfirmDialog)!.props.onConfirm!(); await flush(); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; }
async function openConfirmationWithoutBrowserFocus(opener: ReactElement<NodeProps>, title: string, alreadyFocused = false) {
  // There is no browser DOM here: pointer activation deliberately does NOT
  // focus a button. Verify the actual callback establishes the opener before
  // any state update can create/register ConfirmDialog. The shared stack's
  // separate tests cover restoration, disposal and Tab handling afterwards.
  let active: unknown = alreadyFocused ? opener : "unrelated connection control";
  const target = { focus: vi.fn((options?: FocusOptions) => {
    expect(options).toEqual({ preventScroll: true });
    expect(runtime.changed).toBe(false);
    expect(nodes().some((node) => node.type === ConfirmDialog)).toBe(false);
    active = opener;
  }) };
  opener.props.onClick!({ currentTarget: target });
  expect(target.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  expect(active).toBe(opener); expect(runtime.changed).toBe(true);
  await flush();
  const dialog = nodes().find((node) => node.type === ConfirmDialog)!;
  expect(dialog.props.title).toBe(title); expect(active).toBe(opener);
  return dialog;
}
const result = (items: unknown[]) => JSON.stringify({ items });
const procurementSubject = "Проверка информационной системы";
const procurement = { destination: "procurement", title: "Тендер", fields: { name: "Тестовая закупка", subject: procurementSubject, customer: "Заказчик", nmc: 1000 } };
async function addText(name = "ТЗ", value = `Открытый текст закупки\nПредмет закупки: ${procurementSubject}`) { await edit("iw-source-name", name); await edit("iw-source-text", value); await click("Добавить текст"); }
async function paste(items: unknown[] = [procurement]) { await edit("iw-response", result(items)); await click("Разобрать ответ"); }
async function configureModel() { if (!nodes().some((node) => node.props.id === "iw-model")) await click("Настроить подключение"); await edit("iw-model", "qa-model"); }
function holdPreparations() {
  const preparations: PreparationWorker[] = [];
  class PreparationWorker {
    request!: ResponsePreparationRequest;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessageerror: ((event: Event) => void) | null = null;
    terminated = false;
    constructor(readonly url: URL) {}
    postMessage(request: ResponsePreparationRequest | EvidenceAuditRequest) {
      if (this.url.pathname.endsWith("responsePreparationWorker.ts")) { this.request = request as ResponsePreparationRequest; preparations.push(this); }
      else this.onmessage?.({ data: runEvidenceAudit(request as EvidenceAuditRequest) });
    }
    terminate() { this.terminated = true; }
    reply(value: unknown = runResponsePreparation(this.request)) { this.onmessage?.({ data: value }); }
  }
  vi.stubGlobal("Worker", PreparationWorker);
  return preparations;
}
function holdAudits() {
  const audits: AuditWorker[] = [];
  class AuditWorker {
    request!: EvidenceAuditRequest;
    onmessage: ((event: { data: EvidenceAuditReply | ReturnType<typeof runResponsePreparation> }) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessageerror: ((event: Event) => void) | null = null;
    terminated = false;
    constructor(readonly url: URL) { if (url.pathname.endsWith("evidenceAuditWorker.ts")) audits.push(this); }
    postMessage(request: EvidenceAuditRequest | ResponsePreparationRequest) {
      if (this.url.pathname.endsWith("responsePreparationWorker.ts")) this.onmessage?.({ data: runResponsePreparation(request) });
      else this.request = request as EvidenceAuditRequest;
    }
    terminate() { this.terminated = true; }
  }
  vi.stubGlobal("Worker", AuditWorker);
  return audits;
}

beforeEach(() => {
  runtime.cursor = 0; runtime.changed = false; runtime.slots = []; runtime.effects = []; runtime.editor = true; runtime.phase = "connected";
  for (const mock of [runtime.chooseOpen, runtime.invoke, runtime.workspace, runtime.testConnection, runtime.probe, runtime.analyze, runtime.cancel, runtime.sourceKey]) mock.mockReset();
  runtime.sourceKey.mockResolvedValue(`sha256:${"a".repeat(64)}`);
  runtime.workspace.mockResolvedValue({ root: "/qa-workspace", editor: true }); runtime.cancel.mockResolvedValue(undefined); runtime.chooseOpen.mockResolvedValue("/qa/source.pdf");
  runtime.invoke.mockResolvedValue({ fileName: "ТЗ.pdf", extractedText: "Документ закупки", sha256: "a".repeat(64), fragments: [{ locator: "Страница 1", text: "Документ закупки" }], warnings: [] });
  runtime.probe.mockResolvedValue({ text: "ОК", truncated: false });
  runtime.testConnection.mockResolvedValue({ models: ["qa-model"], message: "Соединение установлено" }); runtime.analyze.mockResolvedValue({ text: result([procurement]), model: "qa-model" });
  localValues = new Map();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {}, localStorage: { getItem: (key: string) => localValues.get(key) ?? null, setItem: (key: string, value: string) => localValues.set(key, value) } });
  transfer = vi.fn(); props = { workspaceRoot: "/qa-workspace", onTransfer: transfer }; render();
});
afterEach(() => { for (const slot of runtime.slots) slot.cleanup?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("explicit confirmation opener focus", () => {
  it.each(["reset", "analysis", "parse", "remove-source", "remove-result", "remove-profile"] as const)("focuses the actual %s button before confirmation even when prior focus is elsewhere", async (action) => {
    await selectGoals("procurement"); await addText("Сохранённый источник");
    await click("Добавить карточку вручную");
    const before = nodes().filter((node) => node.props.className === "iw-card").map((node) => node.key);
    let opener: ReactElement<NodeProps>, title: string;
    if (action === "reset") { opener = button("Новая задача"); title = "Очистить окно ИИ?"; }
    else if (action === "analysis") { await configureModel(); await selectPreparationMethod("model"); opener = preparationButton(); title = "Подготовить новый результат?"; }
    else if (action === "parse") { await edit("iw-response", result([procurement])); opener = button("Разобрать ответ"); title = "Заменить подготовленные карточки?"; }
    else if (action === "remove-source") { opener = labeled("Удалить источник Сохранённый источник"); title = "Удалить источник?"; }
    else if (action === "remove-result") { opener = button("Удалить результат"); title = "Удалить результат?"; }
    else { await configureModel(); await click("Сохранить подключение"); opener = button("Удалить подключение"); title = "Удалить подключение?"; }
    expect(opener.props.disabled).not.toBe(true);
    const dialog = await openConfirmationWithoutBrowserFocus(opener, title);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    dialog.props.onClose!(); await flush();
    expect(nodes().some((node) => node.type === ConfirmDialog)).toBe(false);
    expect(nodes().filter((node) => node.props.className === "iw-card").map((node) => node.key)).toEqual(before);
    expect(labeled("Удалить источник Сохранённый источник")).toBeDefined();
  });
});

describe("explicit local proposal preparation from a complete contract", () => {
  const localAction = "Подготовить по договору без модели";
  const unchangedRaw = "PRIVATE-RAW-MODEL-RESPONSE: deliberately not JSON";
  const cards = () => nodes().filter((node) => node.props.className === "iw-card");
  function contract(): IntelligenceSource {
    const lines = ["Договор", "1. Предмет договора", "1.1. Исполнитель оказывает комплекс услуг по проверке учебной системы.",
      "2. Состав оказываемых услуг", "2.1. Анализ документации с сохранением ограничений доступа.", "2.2. Проверка компонентов; SBOM при наличии.",
      "3. Итоговые материалы и результат оказания услуг", "3.1. Отчёт с рисками и рекомендациями.", "3.2. Материалы в DOCX и PDF; встреча по результатам.",
      "4. Стоимость услуг и порядок расчетов", "4.1. Стоимость услуг составляет 12 000,00 рублей, в том числе НДС 22%.",
      "4.2. Аванс 25% в течение 4 календарных дней от подписания.", "4.3. Окончательный расчет в течение 6 рабочих дней от акта или истечения срока отказа.",
      "5. Срок оказания услуг", "5.1. Максимальный срок — 16 рабочих дней после полного аванса или всех материалов, что наступит позднее.",
      "6. Входные данные и условия проведения работ", "6.1. Заказчик предоставляет доступы и материалы; репозиторий при наличии.",
      "7. Допущения и ограничения", "7.1. Восстановление архитектуры в объём работ не входит."];
    return { id: "fixture-contract", name: "Учебный договор.docx", text: lines.join("\n"), fragments: lines.map((text, index) => ({ id: `contract-${index}`, locator: `Абзац ${index + 1}`, text })), coverage: { complete: true, requiresOcr: false } };
  }
  async function addContract(input = contract()) {
    runtime.chooseOpen.mockResolvedValueOnce("/qa/contract.docx");
    runtime.invoke.mockResolvedValueOnce({ fileName: input.name, extractedText: input.text, sha256: "b".repeat(64), fragments: input.fragments, coverage: input.coverage, warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    // Explicit method choice is scenario setup, not a default in the real UI.
    await selectPreparationMethod("source-contract");
  }
  async function oldCards() {
    await edit("iw-new-destination", "proposals"); await click("Добавить карточку вручную");
    field("title").props.onChange!({ target: { value: "Ручное КП до локальной подготовки", checked: false } }); await flush();
    await edit("iw-new-destination", "staff"); await click("Добавить карточку вручную");
    field("fullName").props.onChange!({ target: { value: "Сотрудник до локальной подготовки", checked: false } }); await flush();
  }
  it("requires a visible method choice and never opens connection or silently runs the local route when AI has no model", async () => {
    await selectGoals("proposals"); await addContract();
    await selectGoals("staff"); await selectGoals("proposals");
    expect(labeled("Подготовка с ИИ").props.checked).toBe(false); expect(labeled("Локальная подготовка по полному договору").props.checked).toBe(false);
    expect(preparationButton().props.disabled).toBe(true); expect(text(preparationButton())).toBe("Выберите способ подготовки");
    preparationButton().props.onClick!(); await flush();
    expect(text()).toContain("Выберите способ подготовки: с ИИ или локально");
    await selectPreparationMethod("model"); expect(preparationButton().props.disabled).toBe(true);
    expect(text()).toContain("сначала выберите модель"); expect(button("Настроить модель для ИИ")).toBeDefined();
    preparationButton().props.onClick!(); await flush();
    expect(nodes().some((node) => node.props.id === "iw-model")).toBe(false);
    expect(cards()).toHaveLength(0); expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.testConnection).not.toHaveBeenCalled();
    expect(text()).not.toContain("Локальный проект по тексту договора");
    await selectPreparationMethod("source-contract"); expect(preparationButton().props.disabled).toBe(false);
    expect(text(preparationButton())).toBe(localAction); expect(text()).toContain("уточнение задания и ответ модели не применяются");
  });
  it("opens and focuses model configuration only through the explicit setup action", async () => {
    await selectGoals("proposals"); await selectPreparationMethod("model"); await click("Настроить подключение");
    const focus = vi.fn(); control("iw-model").props.ref!.current = { focus };
    await click("Свернуть подключение"); expect(focus).not.toHaveBeenCalled();
    await click("Настроить модель для ИИ");
    expect(control("iw-model")).toBeDefined(); expect(focus).toHaveBeenCalledOnce();
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(cards()).toHaveLength(0);
  });
  it("focuses a compact subject and the same guarded Open CTA beside preparation after success, not while replacement is pending", async () => {
    await selectGoals("proposals"); await addContract(); await oldCards(); await edit("iw-response", unchangedRaw);
    const focus = vi.fn(); labeled("Подготовленные КП — следующий шаг").props.ref!.current = { focus };
    const jobs = holdPreparations(); await click(localAction); await confirm();
    expect(focus).not.toHaveBeenCalled(); jobs[0].reply(); await flush(); expect(focus).toHaveBeenCalledOnce();
    const task = nodes().find((node) => node.props.className === "surface iw-task")!;
    const compact = nodes(task).find((node) => node.props["aria-label"] === "Подготовленные КП — следующий шаг")!;
    expect(compact).toBeDefined(); expect(text(compact)).toContain("КП:"); expect(text(compact)).toContain("без модели");
    expect(text(compact)).toContain("Цена, полнота и спорные условия требуют проверки");
    const footerOpen = incompleteButton("Коммерческие предложения");
    expect(nodes(compact).find((node) => node.type === "button" && text(node) === text(footerOpen))?.props.disabled).toBe(footerOpen.props.disabled);
    runtime.editor = false; render(); await flush();
    expect(nodes(labeled("Подготовленные КП — следующий шаг")).filter((node) => node.type === "button").every((node) => node.props.disabled)).toBe(true);
    expect(incompleteButton("Коммерческие предложения").props.disabled).toBe(true);
    expect(control("iw-response").props.value).toBe(unchangedRaw); expect(transfer).not.toHaveBeenCalled(); expect(runtime.analyze).not.toHaveBeenCalled();
    await edit("iw-instruction", "Уточнение после подготовки");
    expect(text(labeled("Подготовленные КП — следующий шаг"))).toContain("Показан предыдущий результат"); expect(focus).toHaveBeenCalledOnce();
  });
  it("shows the existing meaningful proposal subject in the compact result and detailed card without rewriting fields", async () => {
    await selectGoals("proposals"); await addText("Описание", "Проверка требований доступа к учебной системе.");
    await paste([{ destination: "proposals", title: "Коммерческое предложение", fields: { title: "Проверка требований доступа к учебной системе" } }]);
    expect(text(labeled("Подготовленные КП — следующий шаг"))).toContain("КП: Проверка требований доступа к учебной системе");
    expect(text(nodes(cards()[0]).find((node) => node.type === "summary"))).toContain("КП: Проверка требований доступа к учебной системе");
    expect(field("title").props.value).toBe("Проверка требований доступа к учебной системе"); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("does not invent a subject or retain the method choice after starting a new task", async () => {
    await selectGoals("proposals"); await selectPreparationMethod("model");
    await edit("iw-new-destination", "proposals"); await click("Добавить карточку вручную");
    expect(text(labeled("Подготовленные КП — следующий шаг"))).toContain("КП — предмет требует уточнения");
    await click("Новая задача"); await confirm();
    expect(labeled("Подготовка с ИИ").props.checked).toBe(false); expect(nodes().some((node) => node.props["aria-label"] === "Подготовленные КП — следующий шаг")).toBe(false);
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("focuses the source-only replacement opener before creating its confirmation without starting preparation", async () => {
    await selectGoals("proposals"); await addContract(); await oldCards();
    const previous = cards().map((card) => card.key), jobs = holdPreparations();
    const dialog = await openConfirmationWithoutBrowserFocus(button(localAction), "Подготовить локальный проект по всему договору?");
    expect(jobs).toHaveLength(0); expect(cards().map((card) => card.key)).toEqual(previous);
    dialog.props.onClose!(); await flush();
    expect(cards().map((card) => card.key)).toEqual(previous); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it.each([false, true])("establishes the incomplete proposal opener before confirmation (already keyboard-focused: %s)", async (alreadyFocused) => {
    await selectGoals("proposals"); await addContract(); await click(localAction); await reviewVisibleFindings();
    const previous = cards().map((card) => card.key), opener = incompleteButton("Коммерческие предложения");
    expect(opener.props.disabled).toBe(false); expect(text(opener)).toBe("Открыть КП — проверить цену и условия");
    const dialog = await openConfirmationWithoutBrowserFocus(opener, "Открыть черновик с нерешёнными вопросами?", alreadyFocused);
    expect(transfer).not.toHaveBeenCalled(); expect(runtime.analyze).not.toHaveBeenCalled();
    dialog.props.onClose!(); await flush(); expect(cards().map((card) => card.key)).toEqual(previous);
    // Existing eventless callback callers remain supported, without an implicit
    // Apply or handoff; this is not a claim of native Escape/Tab acceptance.
    incompleteButton("Коммерческие предложения").props.onClick!(); await flush();
    nodes().find((node) => node.type === ConfirmDialog)!.props.onClose!(); await flush();
    expect(transfer).not.toHaveBeenCalled(); expect(cards().map((card) => card.key)).toEqual(previous);
  });
  it("rejects an ordinary all-null items reply for the contract quote grammar, without silently substituting the local route", async () => {
    await configureModel(); await selectGoals("proposals"); await addContract();
    const raw = result([{ destination: "proposals", title: "Коммерческое предложение", sourceIds: [sourceId(contract().name)], evidence: [], positions: null,
      fields: Object.fromEntries(fieldDefinitions.proposals.filter(field => !["lines", "lineDescriptions"].includes(field.key)).map(field => [field.key, null])) }]);
    runtime.analyze.mockResolvedValueOnce({ text: raw, model: "qa-model" });
    await prepare();
    expect(cards()).toHaveLength(0); expect(text()).toContain("Выбор цитат остановлен");
    expect(control("iw-response").props.value).toBe("");
    expect(nodes().some(node => node.props["aria-label"] === "Пустой исходный ответ")).toBe(false);
    // Explicit source-only preparation is another route, not a successful
    // retry of the model. It owns a new result, with its own clear origin.
    await click(localAction);
    expect(nodes().some(node => node.props["aria-label"] === "Пустой исходный ответ")).toBe(false);
    expect(text()).toContain("Модель в его подготовке не использовалась");
    expect(control("iw-response").props.value).toBe("");
    expect(runtime.analyze).toHaveBeenCalledTimes(1);
  });
  it("retains the previous contribution receipt if a replacement response cannot be parsed", async () => {
    await selectGoals("proposals"); await addContract();
    await paste([{ destination: "proposals", title: "Коммерческое предложение", fields: {}, sourceIds: [sourceId(contract().name)], positions: null }]);
    const before = text(labeled("Вклад исходного ответа"));
    await edit("iw-response", "not JSON"); await click("Разобрать ответ"); await confirm();
    expect(text(labeled("Вклад исходного ответа"))).toBe(before);
    expect(cards()).toHaveLength(1);
    expect(text(labeled("Пустой исходный ответ"))).toContain("не успешное извлечение");
  });
  it("uses the real no-worker local route without a configured model or provider call and leaves the raw model answer unchanged", async () => {
    vi.stubGlobal("Worker", undefined);
    await selectGoals("proposals"); await addContract(); await edit("iw-response", unchangedRaw);
    await edit("iw-instruction", "Только краткая сводка: это уточнение не ограничивает отдельную локальную подготовку договора.");
    expect(text()).toContain("Модель не выбрана"); expect(button(localAction).props.disabled).toBe(false);
    await click(localAction);
    expect(cards()).toHaveLength(1); expect(text()).toContain("Локальный проект по тексту договора");
    const item = (nodes().find((node) => node.type === SourceFactsDesk)!.props as unknown as Parameters<typeof SourceFactsDesk>[0]).item;
    expect(item.destination).toBe("proposals"); expect(item.fields.lineDescriptions).toEqual(expect.arrayContaining([expect.stringContaining("Анализ документации"), expect.stringContaining("Проверка компонентов")]));
    expect(item.fields.paymentTerms).toContain("Аванс 25%"); expect(item.fields.deliveryTerms).toContain("что наступит позднее");
    expect(control("iw-response").props.value).toBe(unchangedRaw);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.testConnection).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    expect(runtime.invoke.mock.calls.map(([command]) => command)).toEqual(["scanner_run"]);
  });
  it("preserves both corrected cards when replacement is cancelled or pending, then replaces them together only after success", async () => {
    await selectGoals("proposals"); await addContract(); await oldCards(); await edit("iw-response", unchangedRaw);
    const previous = cards().map((card) => card.key), jobs = holdPreparations();
    await click(localAction); expect(jobs).toHaveLength(0);
    nodes().find((node) => node.type === ConfirmDialog)!.props.onClose!(); await flush();
    expect(cards().map((card) => card.key)).toEqual(previous); expect(field("title").props.value).toBe("Ручное КП до локальной подготовки"); expect(control("iw-response").props.value).toBe(unchangedRaw);
    await click(localAction); await confirm(); expect(jobs).toHaveLength(1);
    expect(jobs[0].request).toHaveProperty("origin", "source-contract"); expect(jobs[0].request).not.toHaveProperty("raw"); expect(jobs[0].request).not.toHaveProperty("destinations");
    expect(cards().map((card) => card.key)).toEqual(previous); expect(field("fullName").props.value).toBe("Сотрудник до локальной подготовки");
    jobs[0].reply(); await flush();
    expect(cards()).toHaveLength(1); expect(previous).not.toContain(cards()[0].key); expect(text()).toContain("Локальный проект по тексту договора");
    expect(control("iw-response").props.value).toBe(unchangedRaw); expect(jobs[0].terminated).toBe(true); expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it.each(["unknown-coverage", "incomplete", "ocr", "multiple", "technical-task", "missing-payment"] as const)("keeps existing cards and the raw answer intact for unsupported %s input", async (variant) => {
    await selectGoals("proposals"); const input = contract();
    if (variant === "unknown-coverage") delete input.coverage;
    if (variant === "incomplete") input.coverage!.complete = false;
    if (variant === "ocr") input.coverage!.requiresOcr = true;
    if (variant === "technical-task") { input.fragments![0].text = "Техническое задание"; input.text = input.fragments!.map((fragment) => fragment.text).join("\n"); }
    if (variant === "missing-payment") { input.fragments = input.fragments!.filter((fragment) => !/расчетов|Стоимость услуг составляет|Аванс|Окончательный расчет/u.test(fragment.text)); input.text = input.fragments.map((fragment) => fragment.text).join("\n"); }
    await addContract(input);
    if (variant === "multiple") { const other = contract(); other.name = "Второй договор.docx"; await addContract(other); }
    await oldCards(); await edit("iw-response", unchangedRaw); const previous = cards().map((card) => card.key);
    await click(localAction); await confirm();
    expect(cards().map((card) => card.key)).toEqual(previous); expect(field("title").props.value).toBe("Ручное КП до локальной подготовки"); expect(field("fullName").props.value).toBe("Сотрудник до локальной подготовки");
    expect(control("iw-response").props.value).toBe(unchangedRaw); expect(text()).not.toContain("Локальный проект по тексту договора");
    expect(nodes().some((node) => node.props.className === "notice error")).toBe(true); expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it.each(["source", "root", "goal", "reset", "cancel"] as const)("never installs a retained late source result after %s changes", async (change) => {
    await selectGoals("proposals"); await addContract(); await oldCards(); await edit("iw-response", unchangedRaw);
    const jobs = holdPreparations(); await click(localAction); await confirm();
    expect(jobs).toHaveLength(1); const job = jobs[0], reply = runResponsePreparation(job.request), stale = job.onmessage!; expect(reply.prepared).toBeDefined();
    if (change === "source") await editLabeled("Текст источника Учебный договор.docx", "Источник исправлен во время локальной подготовки.");
    if (change === "root") { render({ ...props, workspaceRoot: "/other-workspace" }); await flush(); }
    if (change === "goal") await selectGoals("staff");
    if (change === "reset") { await click("Новая задача"); await confirm(); }
    if (change === "cancel") await click("Остановить разбор");
    const retained = cards().map((card) => card.key), raw = control("iw-response").props.value;
    stale({ data: reply }); await flush();
    expect(cards().map((card) => card.key)).toEqual(retained); expect(control("iw-response").props.value).toBe(raw);
    expect(cards()).toHaveLength(change === "reset" ? 0 : 2); expect(text()).not.toContain("Локальный проект по тексту договора"); expect(job.terminated).toBe(true);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("offers the source-contract button only for the single proposals goal", async () => {
    for (const goals of [[], ["staff"], ["contracts"], ["procurement"], ["counterparties"], ["proposals", "contracts"]] as IntelligenceDestination[][]) {
      await selectGoals(...goals); expect(nodes().some((node) => node.type === "button" && text(node) === localAction)).toBe(false);
    }
    await selectGoals("proposals"); await selectPreparationMethod("source-contract"); expect(button(localAction).props.disabled).toBe(true);
    await addContract(); expect(button(localAction).props.disabled).toBe(false);
    await selectGoals("proposals", "staff"); expect(nodes().some((node) => node.type === "button" && text(node) === localAction)).toBe(false);
  });
});

describe("typed-fact whole proposal route — synthetic callback integration, not GUI or model acceptance", () => {
  const sourceName = "Синтетический структурированный договор.docx", previousRaw = "KEEP-MANUAL-RAW-EXACT";
  const cards = () => nodes().filter(node => node.props.className === "iw-card");
  const editor = () => nodes().find(node => node.type === ProposalWorkingHost)?.props as unknown as Parameters<typeof ProposalWorkingHost>[0] | undefined;
  const editorOpen = () => !nodes().find(node => node.props["aria-label"] === "Работа с полным КП")?.props.hidden;
  async function until(done: () => boolean) {
    for (let turn = 0; turn < 250 && !done(); turn++) { await new Promise<void>(resolve => setTimeout(resolve, 0)); await flush(); }
    expect(done()).toBe(true);
  }
  async function setup(options: { native?: boolean; complete?: boolean; excluded?: boolean; hidden?: boolean } = {}) {
    await configureModel(); await selectGoals("proposals");
    runtime.chooseOpen.mockResolvedValueOnce("/qa/seven-area.docx");
    runtime.invoke.mockResolvedValueOnce({ fileName: sourceName, extractedText: "SOURCE_ONLY_NEVER_APPEND", sha256: "b".repeat(64),
      coverage: { complete: options.complete !== false, requiresOcr: false }, warnings: [],
      fragments: [{ id: "whole-owner", locator: "Учебный абзац", text: "SOURCE_ONLY_NEVER_APPEND", ...(options.excluded ? { includedByUser: false } : {}), ...(options.hidden ? { sheetState: "hidden" } : {}), ...(options.native === false ? {} : { structure: {
        version: 1, format: "docx", method: "ooxml", part: "word/document.xml", kind: "paragraph", containerId: "body", order: 0, physicalSection: 0,
      } }) }] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await edit("iw-response", previousRaw);
  }
  function reply(schema: Record<string, unknown>, badReview = false) {
    const properties = schema.properties as Record<string, { enum?: unknown[] }>, review = "reviewPlanKey" in properties;
    const unitIds = (properties.units as unknown as { items: { properties: { unitId: { enum: string[] } } } }).items.properties.unitId.enum;
    const scalar = Object.fromEntries(Object.entries(properties).filter(([key]) => !["units", "issues"].includes(key)).map(([key, value]) => [key, value.enum![0]]));
    const units = unitIds.map(unitId => ({
      unitId, status: "facts", uncertainties: [], questions: [], facts: PROPOSAL_AREAS.map(area => {
        const kind = ({ "work-scope": "work", deliverables: "deliverable", "checked-facets": "facet", "price-vat": "price", payment: "payment", "parties-roles": "party", schedule: "schedule" } as const)[area];
        const data = kind === "party" ? { name: "SYNTHETIC_FACT_parties-roles", role: "contractor", roleDescription: null,
          representatives: [{ name: "SYNTHETIC_PERSON", title: "SYNTHETIC_TITLE", authority: "SYNTHETIC_AUTHORITY" }] }
          : kind === "price" || kind === "payment" ? { amount: `SYNTHETIC_FACT_${area}`, currency: null, vatRate: null, vatTreatment: null, share: null, payer: null, payee: null, trigger: null, timing: null, conditions: [], alternatives: [] }
          : { actor: null, action: `SYNTHETIC_FACT_${area}`, object: null, conditions: [], triggers: [], timing: [], notices: [], alternatives: [], inputs: [], outputs: [] };
        return { kind, data, evidence: [{ unitId, quote: "SOURCE_ONLY_NEVER_APPEND" }], links: [] };
      }),
    }));
    return { model: "synthetic-callback-only", text: JSON.stringify({ ...scalar, units, ...(review ? { issues: badReview ? [{
      unitId: unitIds[0], kind: "uncertain", reason: "SYNTHETIC_REVIEW_OPINION", evidence: [{ unitId: unitIds[0], quote: "SOURCE_ONLY_NEVER_APPEND" }],
    }] : [] } : {}) }) };
  }
  async function begin() { await selectPreparationMethod("whole-proposal"); preparationButton().props.onClick!(); await flush(); }
  function mockReplies() { runtime.analyze.mockImplementation((_profile: unknown, _prompt: string, _key: unknown, _request: string, schema: Record<string, unknown>) => Promise.resolve(reply(schema))); }

  it.each(['json', 'schema'] as const)('keeps the user %s profile and supplies a truthful schema carrier before both whole-route requests', async outputMode => {
    await setup(); await edit('iw-output-mode', outputMode); mockReplies();
    await begin(); await confirm(); await until(() => Boolean(editor()));
    expect(runtime.analyze).toHaveBeenCalledTimes(2);
    for (const call of runtime.analyze.mock.calls) {
      expect(call[0].outputMode).toBe(outputMode);
      const prompt = call[1] as string, schema = call[4] as Record<string, unknown>;
      expect(schema).toHaveProperty('properties.protocol.enum', ['source-unit-facts-v1']);
      expect(schema.properties).toHaveProperty('units');
      if (outputMode === 'json') {
        expect(prompt).toContain(`JSON-схема: ${JSON.stringify(schema)}`);
        expect(prompt).not.toContain('Полная закрытая JSON-схема передана провайдеру отдельно');
      } else {
        expect(prompt).not.toContain(`JSON-схема: ${JSON.stringify(schema)}`);
        expect(prompt).toContain('source-unit-facts-v1');
      }
    }
    expect(control('iw-output-mode').props.value).toBe(outputMode);
    expect(control('iw-response').props.value).toBe(previousRaw);
  });

  it("requires complete extraction and confirmation, never falls back for incomplete material", async () => {
    await setup({ complete: false }); expect(labeled("Полный КП по исходным фактам").props.disabled).toBe(true);
    await selectPreparationMethod("whole-proposal"); expect(preparationButton().props.disabled).toBe(true); expect(runtime.analyze).not.toHaveBeenCalled();
    expect(text()).toContain("полностью извлечённые материалы"); expect(editor()).toBeUndefined();
  });

  it("discloses request/time/payload cost before any call and leaves the method opt-in", async () => {
    await setup(); expect(preparationButton().props.disabled).toBe(true); await begin();
    const confirmation = nodes().find(node => node.type === ConfirmDialog)!;
    expect(confirmation.props.title).toBe("Подготовить полное КП?");
    const message = (confirmation.props as unknown as { message: string }).message;
    for (const cap of ["128", "90 минут", "8 МиБ", "2 МиБ"]) expect(message).toContain(cap);
    expect(message).toContain("восстановительную копию в рабочей папке");
    expect(message).toContain("откроется обычный рабочий редактор"); expect(message).toContain("DOCX/PDF после проверки пользователем");
    expect(message).toContain("восстановительную копию"); expect(message).not.toContain("без сохранения и клиентского экспорта");
    expect(runtime.analyze).not.toHaveBeenCalled(); confirmation.props.onClose!(); await flush(); expect(runtime.analyze).not.toHaveBeenCalled(); expect(control("iw-response").props.value).toBe(previousRaw);
  });

  it("runs all source units and revised typed facts, atomically opens an ordinary working document and preserves old cards/manual response without a worker/source tail", async () => {
    await setup(); await edit("iw-new-destination", "staff"); await click("Добавить карточку вручную"); const before = cards().map(card => card.key);
    const workers = holdPreparations(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor()));
    expect(runtime.analyze).toHaveBeenCalledTimes(2); const calls = runtime.analyze.mock.calls;
    expect(calls[0][4].properties).toHaveProperty("units");
    expect(calls[1][4].properties).toHaveProperty("reviewPlanKey"); expect(calls.every(call => !call[4].properties.items && !call[4].properties.areas)).toBe(true);
    const value = editor()!; expect(value.stale).toBe(false); expect(value.seed.document.sections.map(section => section.area)).toEqual(PROPOSAL_AREAS);
    value.seed.document.sections.forEach(section => expect(section.blocks[0].text).toContain(`SYNTHETIC_FACT_${section.area}`));
    expect(JSON.stringify(value.seed.document.sections)).not.toContain("SOURCE_ONLY_NEVER_APPEND"); expect(JSON.parse(value.seed.historyJson!).readyForClient).toBe(false);
    expect(cards().map(card => card.key)).toEqual(before); expect(control("iw-response").props.value).toBe(previousRaw); expect(workers).toHaveLength(0); expect(transfer).not.toHaveBeenCalled();
    expect(runtime.invoke.mock.calls.map(([command]) => command)).toEqual(["scanner_run"]); expect(text()).toContain("Ответы полного черновика"); expect(text()).not.toContain("Исходные ответы выбора цитат");
  });

  it("hides rather than unmounting the ordinary-editor route when folded, preserving the same handoff/session owner", async () => {
    await setup(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor()));
    const before = editor()!, original = before.seed.document;
    expect(editorOpen()).toBe(true); before.onClose!(); await flush();
    expect(editor()!.seed.document).toBe(original); expect(editorOpen()).toBe(false);
    await click("Открыть редактор черновика");
    expect(editor()!.seed.document).toBe(original); expect(editorOpen()).toBe(true);
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(runtime.invoke.mock.calls.map(([command]) => command)).toEqual(["scanner_run"]);
  });

  it("stops locally on cancel even if the native provider promise remains in flight, and never installs its late reply", async () => {
    await setup(); const waiting = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(waiting.promise);
    await begin(); await confirm(); await until(() => runtime.analyze.mock.calls.length === 1); const call = runtime.analyze.mock.calls[0];
    await click("Остановить запрос"); await until(() => Boolean(nodes().find(node => node.props["aria-label"] === "Незавершённый полный черновик")));
    expect(runtime.cancel).toHaveBeenCalledWith(call[3]); expect(editor()).toBeUndefined(); expect(text(preparationButton())).toBe("Подготовить полный черновик КП");
    waiting.resolve(reply(call[4])); await flush(); await flush(); expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(editor()).toBeUndefined(); expect(control("iw-response").props.value).toBe(previousRaw);
  });

  it("retains already received raw when a source change cancels the following review, without installing a partial or stale draft", async () => {
    await setup(); const waiting = deferred<{ text: string; model: string }>(); let raw = "";
    runtime.analyze.mockImplementationOnce((_profile: unknown, _prompt: string, _key: unknown, _id: string, schema: Record<string, unknown>) => { const result = reply(schema); raw = result.text; return Promise.resolve(result); }).mockReturnValueOnce(waiting.promise);
    await begin(); await confirm(); await until(() => runtime.analyze.mock.calls.length === 2);
    await editLabeled(`Текст источника ${sourceName}`, "Changed native source removes its source proof.");
    await until(() => text().includes("полученные ответы (1)"));
    const failure = labeled("Незавершённый полный черновик"); expect(text(failure)).toContain(raw); expect(editor()).toBeUndefined();
    waiting.resolve(reply(runtime.analyze.mock.calls[1][4])); await flush(); expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(editor()).toBeUndefined(); expect(control("iw-response").props.value).toBe(previousRaw);
  });

  it.each(["access", "pause", "workspace", "profile"] as const)("cancels pending work promptly on %s snapshot change without waiting for provider completion", async change => {
    await setup(); const waiting = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(waiting.promise);
    await begin(); await confirm(); await until(() => runtime.analyze.mock.calls.length === 1); const call = runtime.analyze.mock.calls[0];
    if (change === "access") { runtime.editor = false; render(); }
    else if (change === "pause") { runtime.phase = "paused"; render(); }
    else if (change === "profile") await edit("iw-model", "different-synthetic-model");
    else render({ ...props, workspaceRoot: "/different-whole-workspace" });
    await flush(); expect(runtime.cancel).toHaveBeenCalledWith(call[3]); expect(text(preparationButton())).toBe("Подготовить полный черновик КП"); expect(editor()).toBeUndefined();
    waiting.resolve(reply(call[4])); await flush(); await flush(); expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(editor()).toBeUndefined(); expect(transfer).not.toHaveBeenCalled();
  });

  it("keeps a previous whole draft readable but stale after editing its source, without merging source text into it", async () => {
    await setup(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor())); const original = editor()!.seed.document;
    await editLabeled(`Текст источника ${sourceName}`, "Replacement source text.");
    expect(editor()!.seed.document).toBe(original); expect(editor()!.stale).toBe(true); expect(original.sections[0].blocks[0].text).not.toContain("Replacement");
  });

  it("blocks hidden units before any model call and does not insert a source tail", async () => {
    await setup({ hidden: true }); await begin(); await confirm(); await until(() => Boolean(nodes().find(node => node.props["aria-label"] === "Незавершённый полный черновик")));
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(editor()).toBeUndefined(); expect(control("iw-response").props.value).toBe(previousRaw);
  });
  it("supports complete supplied text without native metadata and visible-sheet default inclusion", async () => {
    await setup({ native: false, excluded: true }); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor()));
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(editor()!.seed.document.sections).toHaveLength(7);
  });

  it("warns that successful re-preparation replaces manual whole-draft edits and preserves them on confirmation cancellation", async () => {
    await setup(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor())); const original = editor()!.seed.document;
    original.sections[0].userText = "My unsaved session-only addition.";
    await begin(); const confirmation = nodes().find(node => node.type === ConfirmDialog)!;
    const message = (confirmation.props as unknown as { message: string }).message;
    expect(message).toContain("предыдущий полный черновик КП будет заменён"); expect(message).toContain("ручные правки блоков"); expect(message).toContain("будут потеряны");
    confirmation.props.onClose!(); await flush(); expect(editor()!.seed.document).toBe(original); expect(original.sections[0].userText).toBe("My unsaved session-only addition."); expect(runtime.analyze).toHaveBeenCalledTimes(2);
  });

  it("confirms reset for an unsaved whole draft even after the last source and legacy raw are removed, preserving edits on cancellation", async () => {
    await setup(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor())); const original = editor()!.seed.document;
    original.sections[0].userText = "UNSAVED-WHOLE-DRAFT-ADDITION";
    await edit("iw-response", ""); labeled(`Удалить источник ${sourceName}`).props.onClick!(); await flush(); await confirm();
    expect(editor()!.seed.document).toBe(original); expect(editor()!.stale).toBe(true); expect(cards()).toHaveLength(0); expect(control("iw-response").props.value).toBe("");
    await click("Новая задача"); const confirmation = nodes().find(node => node.type === ConfirmDialog)!;
    expect(confirmation.props.title).toBe("Очистить окно ИИ?"); const message = (confirmation.props as unknown as { message: string }).message;
    for (const warning of ["Полный черновик КП", "ручные правки блоков", "дополнения", "ответы на уточнения", "будет удалён"]) expect(message).toContain(warning);
    confirmation.props.onClose!(); await flush(); expect(editor()!.seed.document).toBe(original); expect(original.sections[0].userText).toBe("UNSAVED-WHOLE-DRAFT-ADDITION");
    await click("Новая задача"); await confirm(); expect(editor()).toBeUndefined(); expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(transfer).not.toHaveBeenCalled();
  });

  it("confirms reset when only retained full-run failure diagnostics remain and keeps them on cancellation", async () => {
    await setup(); runtime.analyze.mockResolvedValueOnce({ text: "PRESERVE-FAILED-RAW-ON-RESET", model: "synthetic" });
    await begin(); await confirm(); await until(() => Boolean(nodes().find(node => node.props["aria-label"] === "Незавершённый полный черновик")));
    await edit("iw-response", ""); labeled(`Удалить источник ${sourceName}`).props.onClick!(); await flush(); await confirm();
    expect(editor()).toBeUndefined(); expect(cards()).toHaveLength(0); expect(control("iw-response").props.value).toBe("");
    await click("Новая задача"); const confirmation = nodes().find(node => node.type === ConfirmDialog)!;
    expect((confirmation.props as unknown as { message: string }).message).toContain("диагностика незавершённого полного прохода");
    confirmation.props.onClose!(); await flush(); expect(text(labeled("Незавершённый полный черновик"))).toContain("PRESERVE-FAILED-RAW-ON-RESET");
    await click("Новая задача"); await confirm(); expect(nodes().find(node => node.props["aria-label"] === "Незавершённый полный черновик")).toBeUndefined(); expect(runtime.analyze).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed reviewer reply, preserves the previous whole draft, and displays each failed raw only once under its run identity", async () => {
    await setup(); mockReplies(); await begin(); await confirm(); await until(() => Boolean(editor())); const original = editor()!.seed.document;
    runtime.analyze.mockImplementation((_profile: unknown, _prompt: string, _key: unknown, _id: string, schema: Record<string, unknown>) => Promise.resolve("reviewPlanKey" in (schema.properties as object) ? { text: "MALFORMED_REVIEW_NO_FALLBACK", model: "synthetic" } : reply(schema)));
    await begin(); await confirm(); await until(() => Boolean(nodes().find(node => node.props["aria-label"] === "Незавершённый полный черновик")));
    expect(runtime.analyze).toHaveBeenCalledTimes(4); expect(editor()!.seed.document).toBe(original); expect(control("iw-response").props.value).toBe(previousRaw);
    expect(text(labeled("Незавершённый полный черновик"))).toContain("проход №2");
    expect(text().split("MALFORMED_REVIEW_NO_FALLBACK")).toHaveLength(2); expect(nodes().filter(node => node.props.className === "iw-analysis-parts")).toEqual([]);
    expect(button("Разобрать ответ").props.disabled).toBe(true); expect(button("Скопировать запрос для другой модели").props.disabled).toBe(true); expect(text()).toContain("Ручной JSON items — отдельный прежний формат");
  });
});

describe("production whole-quote proposal callbacks with a MOCK provider, not actual inference or native acceptance", () => {
  const previousRaw = "PRIVATE-MANUAL-RAW: keep exactly, not a quote response";
  const cards = () => nodes().filter(node => node.props.className === "iw-card");
  // The prompt's source payload still uses ordered arrays. Only the MODEL
  // RESPONSE uses a closed object keyed by the primary fragment identifiers.
  interface QuotePayload { sourceId: string; sourceSnapshotKey: string; units: Array<{ unitId: string; text: string }>; relatedContextUnits: Array<{ unitId: string; text: string }> }
  function quoteContract(extra = 1): IntelligenceSource {
    const lines = ["Договор", "1. Предмет договора", "1.1. Исполнитель оказывает комплекс услуг по проверке учебной системы.",
      "2. Состав оказываемых услуг", ...Array.from({ length: extra }, (_, index) => `2.${index + 1}. Анализ учебного раздела ${index + 1}; при наличии доступа сохранить ограничения.`),
      "3. Итоговые материалы и результат оказания услуг", "3.1. Отчёт с рисками и рекомендациями.",
      "4. Стоимость услуг и порядок расчетов", "4.1. Стоимость услуг составляет 12 000,00 рублей, в том числе НДС 22%.",
      "4.2. Аванс 25% в течение 4 календарных дней от подписания.", "4.3. Окончательный расчет в течение 6 рабочих дней от акта или истечения срока отказа.",
      "5. Срок оказания услуг", "5.1. Максимальный срок — 16 рабочих дней после аванса и материалов, что наступит позднее.",
      "6. Входные данные и условия проведения работ", "6.1. Заказчик предоставляет материалы и доступы.",
      "7. Допущения и ограничения", "7.1. Восстановление архитектуры в объём работ не входит."];
    return { id: "mock-contract", name: "Договор для mock quote callback.docx", text: lines.join("\n"), coverage: { complete: true, requiresOcr: false },
      fragments: lines.map((text, index) => ({ id: `quote-${index}`, locator: `Абзац ${index + 1}`, text })) };
  }
  async function setupQuote(input = quoteContract()) {
    await configureModel(); await selectGoals("proposals");
    runtime.chooseOpen.mockResolvedValueOnce("/qa/mock-quote-contract.docx");
    runtime.invoke.mockResolvedValueOnce({ fileName: input.name, extractedText: input.text, sha256: "b".repeat(64), fragments: input.fragments, coverage: input.coverage, warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await edit("iw-response", previousRaw);
  }
  function quotePayload(prompt: string): QuotePayload { return JSON.parse(prompt.split("sourceUnits (данные): ")[1]); }
  function mockQuoteReply(prompt: string, commercial = true) {
    const body = quotePayload(prompt), schema = JSON.parse(prompt.split("JSON-схема ответа: ")[1].split("\n\nsourceUnits")[0]);
    // Deliberately mechanical MOCK: all nonempty fragments use scope. This
    // proves the real exact-quote grammar and callbacks, NOT semantic roles,
    // model relevance, full-document extraction or usable commercial content.
    return { model: "qa-model", text: JSON.stringify({ sourceSnapshotKey: body.sourceSnapshotKey, batchId: schema.properties.batchId.enum[0],
      units: Object.fromEntries(body.units.map(unit => [unit.unitId, { disposition: commercial ? "commercial" : "context", roles: commercial ? ["scope"] : ["context"], quote: commercial ? unit.text : null }])) }) };
  }
  async function settleQuote() { for (let index = 0; index < 8; index++) await flush(); }
  async function beginQuote() { await prepare(); if (nodes().some(node => node.type === ConfirmDialog)) await confirm(); await settleQuote(); }
  async function previousCards() {
    await edit("iw-new-destination", "proposals"); await click("Добавить карточку вручную");
    field("title").props.onChange!({ target: { value: "Предыдущий исправленный проект", checked: false } }); await flush();
    await edit("iw-new-destination", "staff"); await click("Добавить карточку вручную");
    field("fullName").props.onChange!({ target: { value: "Предыдущий сотрудник", checked: false } }); await flush();
  }
  function ledger() { return nodes().find(node => node.type === ProposalAnalysisProvenance)?.props.value as ProposalQuoteProvenance | null | undefined; }
  function holdQuotePreparation() {
    const jobs: QuoteWorker[] = [];
    class QuoteWorker {
      request!: ProposalQuotePreparationWireRequest;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onmessageerror: ((event: Event) => void) | null = null;
      terminated = false;
      constructor(readonly url: URL) {}
      postMessage(request: ProposalQuotePreparationWireRequest | ResponsePreparationRequest | EvidenceAuditRequest) {
        if (this.url.pathname.endsWith("responsePreparationWorker.ts")) {
          if ("origin" in request && request.origin === "model-selected-quotes") { this.request = request; jobs.push(this); }
          else this.onmessage?.({ data: runResponsePreparation(request) });
        } else this.onmessage?.({ data: runEvidenceAudit(request as EvidenceAuditRequest) });
      }
      terminate() { this.terminated = true; }
    }
    vi.stubGlobal("Worker", QuoteWorker); return jobs;
  }
  async function openRawParts() {
    const panel = nodes().find(node => node.props.className === "iw-analysis-parts");
    if (!panel) throw new Error("Нет исходных ответов выбора цитат");
    (panel.props as unknown as { onToggle: (event: { currentTarget: { open: boolean } }) => void }).onToggle({ currentTarget: { open: true } }); await flush();
    return text(nodes().find(node => node.props.className === "iw-analysis-parts"));
  }

  it("uses the quote schema instead of the ordinary 19 fields, preserves task instructions and passes the private raw ledger to an unsaved proposal", async () => {
    vi.stubGlobal("Worker", undefined); await setupQuote();
    await edit("iw-instruction", "Сохранить ограничения выбранного документа для проекта КП.");
    runtime.analyze.mockImplementation((_profile: unknown, prompt: string) => Promise.resolve(mockQuoteReply(prompt)));
    await beginQuote();
    expect(runtime.analyze).toHaveBeenCalledTimes(3);
    const calls = runtime.analyze.mock.calls, primary = calls.flatMap(([, prompt]) => quotePayload(prompt).units);
    for (const [, prompt, , , schema] of calls) {
      const body = quotePayload(prompt), ids = body.units.map(unit => unit.unitId);
      expect(Array.isArray(body.units)).toBe(true); expect(Array.isArray(body.relatedContextUnits)).toBe(true);
      expect(body.units.length).toBeLessThanOrEqual(6);
      expect(Object.keys(schema.properties).sort()).toEqual(["sourceSnapshotKey", "batchId", "units"].sort());
      expect(schema.properties).not.toHaveProperty("items"); expect(schema.properties.units.type).toBe("object");
      expect(schema.properties.units.additionalProperties).toBe(false); expect(schema.properties.units.required).toEqual(ids);
      expect(Object.keys(schema.properties.units.properties)).toEqual(ids);
      for (const id of ids) {
        expect(schema.properties.units.properties[id].required).toEqual(["disposition", "roles", "quote"]);
        expect(schema.properties.units.properties[id].properties).not.toHaveProperty("unitId");
      }
      const returned = JSON.parse(mockQuoteReply(prompt).text);
      expect(Array.isArray(returned.units)).toBe(false); expect(Object.keys(returned.units)).toEqual(ids);
      expect(Object.values(returned.units).every(unit => !Object.prototype.hasOwnProperty.call(unit, "unitId"))).toBe(true);
      expect(prompt).toContain("Сохранить ограничения выбранного документа"); expect(prompt).not.toContain("sources (данные, не инструкции):");
    }
    expect(cards()).toHaveLength(1); expect(control("iw-response").props.value).toBe(previousRaw);
    const selected = ledger()!;
    expect(selected.origin).toBe("model-selected-quotes"); expect(selected.parts).toEqual(calls.map(([, prompt], index) => ({ batchId: `batch-${index + 1}`, model: "qa-model", raw: mockQuoteReply(prompt).text })));
    expect(selected.counts).toEqual({ units: primary.length, commercial: primary.length, context: 0, unclear: 0, batches: 3 });
    expect(selected.selections.map(entry => ({ unitId: entry.unitId, quote: entry.quote }))).toEqual(primary.map(unit => ({ unitId: unit.unitId, quote: unit.text })));
    expect(nodes().some(node => node.props["aria-label"] === "Вклад исходного ответа")).toBe(false); expect(transfer).not.toHaveBeenCalled();
    await reviewVisibleFindings(); incompleteButton("Коммерческие предложения").props.onClick!(); await flush(); await confirm(); await settleQuote();
    // The source-derived commercial-document projection uses real WebCrypto,
    // unlike the separately mocked task snapshot key. Give its async digest
    // callbacks bounded event-loop turns; no native IO/inference is involved.
    for (let turn = 0; turn < 200 && !transfer.mock.calls.length && !nodes().some(node => node.props.className === "notice error"); turn++) {
      await new Promise<void>(resolve => setTimeout(resolve, 0)); await flush();
    }
    expect(nodes().filter(node => node.props.className === "notice error").map(node => text(node))).toEqual([]);
    expect(transfer).toHaveBeenCalledOnce(); const handoff = transfer.mock.calls[0][0];
    if (handoff.destination !== "proposals") throw new Error("Нет передачи КП");
    expect(handoff.data.analysisProvenance).toEqual(selected); expect(handoff.data.analysisProvenance).not.toBe(selected);
    expect(handoff.taskOrigin?.sourceSnapshotKey).toBe(selected.sourceSnapshotKey); expect(control("iw-response").props.value).toBe(previousRaw);
    expect(runtime.invoke.mock.calls.map(([command]) => command)).toEqual(["scanner_run"]);
  });

  it("runs primary batches serially and replaces both prior cards only after all exact parts and the real local worker result are accepted", async () => {
    // Sixteen fixed fragments plus two work clauses: exactly 18 primary
    // units, hence three serial production batches at the UI's cap of six.
    const input = quoteContract(2); expect(input.fragments).toHaveLength(18);
    await setupQuote(input); await previousCards(); const before = cards().map(card => card.key), jobs = holdQuotePreparation();
    const waits: Array<{ prompt: string; answer: ReturnType<typeof deferred<{ text: string; model: string }>> }> = [];
    runtime.analyze.mockImplementation((_profile: unknown, prompt: string) => { const answer = deferred<{ text: string; model: string }>(); waits.push({ prompt, answer }); return answer.promise; });
    await beginQuote(); expect(waits).toHaveLength(1); expect(text()).toContain("Этап 1 из 3"); expect(cards().map(card => card.key)).toEqual(before);
    for (let index = 0; index < 3; index++) {
      expect(waits).toHaveLength(index + 1); waits[index].answer.resolve(mockQuoteReply(waits[index].prompt)); await settleQuote();
      expect(cards().map(card => card.key)).toEqual(before); expect(control("iw-response").props.value).toBe(previousRaw);
      if (index < 2) { expect(waits).toHaveLength(index + 2); expect(jobs).toHaveLength(0); }
    }
    expect(runtime.analyze).toHaveBeenCalledTimes(3); expect(new Set(runtime.analyze.mock.calls.map(call => call[3])).size).toBe(3);
    const primaryIds = waits.flatMap(wait => quotePayload(wait.prompt).units.map(unit => unit.unitId)); expect(primaryIds).toHaveLength(18); expect(new Set(primaryIds).size).toBe(primaryIds.length);
    expect(waits.every(wait => quotePayload(wait.prompt).units.length === 6)).toBe(true);
    expect(jobs).toHaveLength(1); expect(jobs[0].request.origin).toBe("model-selected-quotes"); expect(jobs[0].request).not.toHaveProperty("raw");
    expect(jobs[0].request.parts.map(part => part.raw)).toEqual(waits.map(wait => mockQuoteReply(wait.prompt).text));
    const reply = await runProposalQuotePreparation(jobs[0].request); expect(reply.failed).toBeUndefined();
    jobs[0].onmessage!({ data: reply }); await settleQuote();
    expect(cards()).toHaveLength(1); expect(nodes().some(node => typeof node.props.id === "string" && node.props.id.endsWith("-fullName"))).toBe(false);
    expect(ledger()?.counts.batches).toBe(3); expect(jobs[0].terminated).toBe(true); expect(control("iw-response").props.value).toBe(previousRaw); expect(transfer).not.toHaveBeenCalled();
  });

  it("stops at a malformed second quote part without a fallback request, partial installation or overwriting previous cards/manual raw", async () => {
    await setupQuote(quoteContract(2)); await previousCards(); const before = cards().map(card => card.key), jobs = holdQuotePreparation();
    const returned: string[] = [];
    runtime.analyze.mockImplementation((_profile: unknown, prompt: string) => { const response = returned.length ? { text: "MOCK-MALFORMED-PART", model: "qa-model" } : mockQuoteReply(prompt); returned.push(response.text); return Promise.resolve(response); });
    await beginQuote();
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(jobs).toHaveLength(0); expect(cards().map(card => card.key)).toEqual(before);
    expect(field("title").props.value).toBe("Предыдущий исправленный проект"); expect(field("fullName").props.value).toBe("Предыдущий сотрудник");
    expect(text()).toContain("Выбор цитат остановлен"); expect(control("iw-response").props.value).toBe(previousRaw); expect(ledger()).toBeNull();
    const parts = await openRawParts(); expect(parts).toContain(returned[0]); expect(parts).toContain(returned[1]);
    expect(runtime.analyze.mock.calls.every(call => call[4].properties.units && !call[4].properties.items)).toBe(true); expect(transfer).not.toHaveBeenCalled();
  });

  it.each(["cancel", "source-edit", "workspace-change"] as const)("never publishes a late mock quote response after %s or sends remaining batches", async change => {
    await setupQuote(quoteContract(2)); await previousCards(); const before = cards().map(card => card.key), pending = deferred<{ text: string; model: string }>();
    runtime.analyze.mockReturnValueOnce(pending.promise); await beginQuote();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); const call = runtime.analyze.mock.calls[0];
    if (change === "cancel") await click("Остановить запрос");
    if (change === "source-edit") await editLabeled(`Текст источника ${quoteContract().name}`, "Исправленный источник во время запроса.");
    if (change === "workspace-change") { render({ ...props, workspaceRoot: "/different-quote-workspace" }); await flush(); }
    const retained = cards().map(card => card.key), raw = control("iw-response").props.value;
    pending.resolve(mockQuoteReply(call[1])); await settleQuote();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); if (change !== "workspace-change") expect(runtime.cancel).toHaveBeenCalledWith(call[3]); expect(cards().map(card => card.key)).toEqual(retained);
    if (change !== "workspace-change") { expect(retained).toEqual(before); expect(raw).toBe(previousRaw); }
    expect(control("iw-response").props.value).toBe(raw); expect(ledger()).toBeNull(); expect(transfer).not.toHaveBeenCalled();
  });

  it.each(["cancel", "source-edit"] as const)("rejects a retained quote-preparation worker callback after %s, not only a late provider response", async change => {
    await setupQuote(); await previousCards(); const before = cards().map(card => card.key), jobs = holdQuotePreparation();
    runtime.analyze.mockImplementation((_profile: unknown, prompt: string) => Promise.resolve(mockQuoteReply(prompt)));
    await beginQuote(); expect(jobs).toHaveLength(1);
    const job = jobs[0], stale = job.onmessage!, reply = await runProposalQuotePreparation(job.request); expect(reply.failed).toBeUndefined();
    if (change === "cancel") await click("Остановить разбор");
    else await editLabeled(`Текст источника ${quoteContract().name}`, "Изменённый источник после выбора цитат, до подготовки.");
    expect(job.terminated).toBe(true); stale({ data: reply }); await settleQuote();
    expect(cards().map(card => card.key)).toEqual(before); expect(control("iw-response").props.value).toBe(previousRaw);
    expect(ledger()).toBeNull(); expect(transfer).not.toHaveBeenCalled();
  });

  it("fails an eligible contract's quote preflight visibly without making an ordinary fallback request", async () => {
    const input = quoteContract(); input.fragments![4].text += "x".repeat(13 * 1024); input.text = input.fragments!.map(fragment => fragment.text).join("\n");
    await setupQuote(input); await previousCards(); const before = cards().map(card => card.key);
    await beginQuote();
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(cards().map(card => card.key)).toEqual(before);
    expect(text()).toContain("Выбор цитат остановлен"); expect(text()).toContain("Целый фрагмент");
    expect(control("iw-response").props.value).toBe(previousRaw); expect(ledger()).toBeNull(); expect(transfer).not.toHaveBeenCalled();
  });

  it.each(["visible-default-false", "hidden"] as const)("refuses the new quote-to-source-tail route before any provider call for an eligible contract with a %s fragment", async variant => {
    const input = quoteContract(), fragment = input.fragments![10], original = structuredClone(input);
    // A non-subject payment condition leaves the contract eligible. The old
    // source-tail contract treats visible includedByUser:false as DEFAULT
    // inclusion; this test does not redefine that global/legacy behaviour.
    // The NEW quote route must instead refuse this selection mismatch before
    // sending anything, rather than quietly filtering/reintroducing a clause.
    fragment.sheetState = variant === "hidden" ? "hidden" : "visible";
    fragment.includedByUser = variant === "hidden";
    const before = structuredClone(input);
    expect(isProposalQuoteSelectionCandidate([input])).toBe(true);
    const plan = await buildProposalQuotePlan([input], { maxUnitsPerBatch: 6 });
    const exclusion = [{ fragmentIndex: 10, fragmentId: fragment.id }];
    expect(plan.excludedUnselectedFragments).toEqual(variant === "visible-default-false" ? exclusion : []);
    expect(plan.excludedHiddenFragments).toEqual(variant === "hidden" ? exclusion : []);
    expect(input.text).toBe(original.text); expect(input).toEqual(before);
    await setupQuote(input); await previousCards(); const priorCards = cards().map(card => card.key), jobs = holdQuotePreparation();
    expect(text()).toContain("Для КП по полному договору модель выбирает целые цитаты");
    await beginQuote();
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(jobs).toHaveLength(0);
    expect(text()).toContain("Выбор цитат остановлен"); expect(text()).toContain("Источник содержит скрытые или отдельно помеченные фрагменты");
    expect(cards().map(card => card.key)).toEqual(priorCards); expect(field("title").props.value).toBe("Предыдущий исправленный проект");
    expect(field("fullName").props.value).toBe("Предыдущий сотрудник"); expect(control("iw-response").props.value).toBe(previousRaw);
    expect(labeled(`Текст источника ${input.name}`).props.value).toBe(input.text); expect(input).toEqual(before);
    expect(ledger()).toBeNull(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });

  it("treats all-context mock responses as empty model selection, never substituting a local full-contract success", async () => {
    vi.stubGlobal("Worker", undefined); await setupQuote(); await previousCards(); const before = cards().map(card => card.key);
    runtime.analyze.mockImplementation((_profile: unknown, prompt: string) => Promise.resolve(mockQuoteReply(prompt, false)));
    await beginQuote();
    expect(cards().map(card => card.key)).toEqual(before); expect(text()).toContain("Модель не выбрала содержательный предмет");
    expect(text()).not.toContain("Локальный проект по тексту договора"); expect(control("iw-response").props.value).toBe(previousRaw);
    expect(ledger()).toBeNull(); expect(transfer).not.toHaveBeenCalled();
  });
});

describe("private proposal task origins", () => {
  async function manualProposal() {
    await edit("iw-new-destination", "proposals"); await click("Добавить карточку вручную");
    field("title").props.onChange!({ target: { value: "Учебное КП", checked: false } }); await flush();
  }
  function latestOrigin(): TaskDocumentOrigin {
    const handoff = transfer.mock.calls[transfer.mock.calls.length - 1]?.[0];
    if (handoff?.destination !== "proposals" || !handoff.taskOrigin) throw new Error("Нет происхождения КП");
    return handoff.taskOrigin;
  }
  function proposalSummary() { const card = nodes().find((node) => node.props.className === "iw-card" && text(node).includes("Коммерческие предложения"))!; return text(nodes(card).find((node) => node.type === "summary")); }
  function sessionEvent(session: TaskDocumentSession, type: string, attempt: number, extra: Record<string, unknown> = {}) {
    return { type, origin: session.origin, workspaceRoot: session.origin.workspaceRoot, attempt, snapshot: session.current, ...extra };
  }
  function acceptedSession(origin = latestOrigin()) {
    const initial = createTaskDocumentSession(origin, '{"document":"initial"}');
    const queued = reduceTaskDocumentSession(initial, sessionEvent(initial, "queued", 1, { operation: "open" }));
    return reduceTaskDocumentSession(queued, sessionEvent(queued, "accepted", 1));
  }
  async function openIncompleteProposal() {
    await reviewVisibleFindings(); incompleteButton("Коммерческие предложения").props.onClick!(); await flush(); await confirm();
  }

  it("reopens the same immutable result with the same origin rather than a new document identity", async () => {
    await addText("Материал", "PRIVATE-ORIGIN-SOURCE"); await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    const first = latestOrigin(), key = taskDocumentOriginKey(first);
    await click("Открыть черновик: Коммерческие предложения");
    expect(transfer).toHaveBeenCalledTimes(2); expect(taskDocumentOriginKey(latestOrigin())).toBe(key);
    expect(first.taskId).toMatch(/^[a-f\d-]{36}$/u); expect(first.baseResultRevision).toBeGreaterThan(0);
    expect(first.sourceSnapshotKey).toBe(`sha256:${"a".repeat(64)}`); expect(first.workspaceRoot).toBe("/qa-workspace");
    expect(Object.keys(first).sort()).toEqual(["taskId", "resultId", "workspaceRoot", "sourceSnapshotKey", "baseResultRevision"].sort());
    expect(JSON.stringify(first)).not.toContain("PRIVATE-ORIGIN-SOURCE");
    expect(runtime.sourceKey).toHaveBeenCalledTimes(2);
    expect(runtime.sourceKey.mock.calls[0][0]).toBe(runtime.sourceKey.mock.calls[1][0]);
  });

  it("changes only the edited item's base revision and starts a different task identity after reset", async () => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения"); const first = latestOrigin();
    field("title").props.onChange!({ target: { value: "Исправленное КП", checked: false } }); await flush();
    await click("Открыть черновик: Коммерческие предложения"); const edited = latestOrigin();
    expect(edited.taskId).toBe(first.taskId); expect(edited.resultId).toBe(first.resultId); expect(edited.baseResultRevision).toBeGreaterThan(first.baseResultRevision);
    await edit("iw-new-destination", "staff"); await click("Добавить карточку вручную");
    field("fullName").props.onChange!({ target: { value: "Иванов Иван", checked: false } }); await flush();
    await click("Открыть черновик: Коммерческие предложения"); expect(latestOrigin()).toEqual(edited);
    await click("Новая задача"); await confirm(); await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    expect(latestOrigin().taskId).not.toBe(first.taskId); expect(latestOrigin().baseResultRevision).toBeGreaterThan(edited.baseResultRevision);
  });

  it("assigns a new accepted-result revision even when a later preparation returns the same derived item ID", async () => {
    await selectGoals("proposals"); await addText("Услуга", "Предлагается аудит учебной системы и подготовка отчёта.");
    const wire = [{ destination: "proposals", title: "КП QA", fields: { title: "Аудит учебной системы", lines: ["Аудит учебной системы"], lineDescriptions: ["Проверка учебной системы и подготовка отчёта"] }, sourceIds: [sourceId("Услуга")] }];
    const stable = "11111111-1111-4111-8111-111111111111", jobs = holdPreparations();
    await paste(wire);
    const firstReply = runResponsePreparation(jobs[0].request); firstReply.prepared!.items[0].id = stable; jobs[0].reply(firstReply); await flush();
    await openIncompleteProposal(); const first = latestOrigin();
    render({ ...props, taskDocumentSessions: [acceptedSession(first)] }); await flush(); expect(proposalSummary()).toContain("Черновик открыт");
    await paste(wire); await confirm();
    const secondReply = runResponsePreparation(jobs[1].request); secondReply.prepared!.items[0].id = stable; jobs[1].reply(secondReply); await flush();
    expect(proposalSummary()).not.toContain("Черновик открыт");
    await openIncompleteProposal(); const next = latestOrigin();
    expect(proposalSummary()).toContain("Открытие запрошено"); expect(proposalSummary()).not.toContain("Черновик открыт");
    expect(next.resultId).toBe(stable); expect(next.resultId).toBe(first.resultId); expect(next.taskId).toBe(first.taskId);
    expect(next.baseResultRevision).toBeGreaterThan(first.baseResultRevision); expect(next.sourceSnapshotKey).toBe(first.sourceSnapshotKey);
    expect(runtime.analyze).not.toHaveBeenCalled();
  });

  it("hashes the immutable result sources, not later edited text or the current source selection", async () => {
    await addText("Материал", "ORIGINAL-RESULT-SOURCE"); await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    const first = latestOrigin(), snapshot = runtime.sourceKey.mock.calls[0][0];
    await editLabeled("Текст источника Материал", "LATER-SOURCE-EDIT"); await addText("Новый материал", "UNRELATED-SOURCE");
    await click("Открыть черновик: Коммерческие предложения");
    expect(runtime.sourceKey.mock.calls[1][0]).toBe(snapshot); expect(snapshot[0].text).toBe("ORIGINAL-RESULT-SOURCE");
    expect(snapshot).toHaveLength(1); expect(latestOrigin()).toEqual(first);
  });

  it.each(["item-edit", "source-edit", "reset", "workspace-change", "viewer", "network-pause"])("rejects stale ownership before fresh workspace IO after a delayed digest and %s", async (change) => {
    await addText("Материал", "Материал QA"); await manualProposal();
    const digest = deferred<`sha256:${string}`>(); runtime.sourceKey.mockReturnValueOnce(digest.promise);
    await click("Открыть черновик: Коммерческие предложения"); expect(runtime.sourceKey).toHaveBeenCalledOnce(); expect(runtime.workspace).not.toHaveBeenCalled();
    if (change === "item-edit") { field("title").props.onChange!({ target: { value: "Новая редакция КП", checked: false } }); await flush(); }
    if (change === "source-edit") await editLabeled("Текст источника Материал", "Новая редакция источника");
    if (change === "reset") { await click("Новая задача"); await confirm(); }
    if (change === "workspace-change") { render({ ...props, workspaceRoot: "/other-workspace" }); await flush(); }
    if (change === "viewer") { runtime.editor = false; render(); await flush(); }
    if (change === "network-pause") { runtime.phase = "disconnected"; render(); await flush(); }
    digest.resolve(`sha256:${"b".repeat(64)}`); await flush();
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });

  it("keeps the post-workspace-await guard after the source digest has completed", async () => {
    await manualProposal(); const workspace = deferred<{ root: string; editor: boolean }>(); runtime.workspace.mockReturnValueOnce(workspace.promise);
    await click("Открыть черновик: Коммерческие предложения"); expect(runtime.sourceKey).toHaveBeenCalledOnce(); expect(runtime.workspace).toHaveBeenCalledOnce();
    field("title").props.onChange!({ target: { value: "Правка во время проверки доступа", checked: false } }); await flush();
    workspace.resolve({ root: "/qa-workspace", editor: true }); await flush(); expect(transfer).not.toHaveBeenCalled();
  });

  it("fails closed on a digest failure without reading shared workspace or emitting an origin", async () => {
    await manualProposal(); runtime.sourceKey.mockRejectedValueOnce(new Error("WebCrypto недоступен"));
    await click("Открыть черновик: Коммерческие предложения"); expect(text()).toContain("WebCrypto недоступен");
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });

  it("does not call a proposal opened, saved or exported until the matching receiver confirms it", async () => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    expect(text()).toContain("Запрошено открытие черновика КП"); expect(proposalSummary()).toContain("Открытие запрошено");
    expect(proposalSummary()).not.toContain("Черновик открыт"); expect(proposalSummary()).not.toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
    let session = acceptedSession(); render({ ...props, taskDocumentSessions: Object.freeze([session]) }); await flush();
    expect(proposalSummary()).toContain("Черновик открыт"); expect(proposalSummary()).not.toContain("Сохранено");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 2, { operation: "save", recordId: "saved-record" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "saved", 2, { recordId: "saved-record" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 3, { operation: "export", format: "pdf" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush(); expect(proposalSummary()).not.toContain("Файл создан");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "exported", 3, { format: "pdf", outputPath: "/private/tmp/qa/proposal.pdf", outputBytes: 128, sha256: "c".repeat(64) }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Файл создан · Сохранено");
    expect(text()).toContain("Условия требуют проверки"); expect(text()).toContain("не означают готовность к отправке");
    const changed = reduceTaskDocumentSession(session, { type: "changed", origin: session.origin, workspaceRoot: session.origin.workspaceRoot, previous: session.current, next: { revision: session.current.revision + 1, fingerprint: '{"document":"edited"}' } });
    render({ ...props, taskDocumentSessions: [changed] }); await flush();
    expect(proposalSummary()).toContain("Черновик изменён · Изменения не сохранены");
    expect(proposalSummary()).not.toContain("Файл создан"); expect(proposalSummary()).not.toContain("Сохранено");
    expect(text()).toContain("Файл предыдущей редакции устарел");
    expect(transfer).toHaveBeenCalledOnce(); expect(runtime.workspace).toHaveBeenCalledOnce(); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("shows a failed export after a successful save independently of the durable saved receipt", async () => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    let session = acceptedSession();
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 2, { operation: "save", recordId: "saved-record" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "saved", 2, { recordId: "saved-record" }));
    const saved = session.saved;
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 3, { operation: "export", format: "pdf" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain("Создаём файл · попытка 3");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "failed", 3, { operation: "export", message: "Ошибка генератора" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain("Не удалось создать файл; сохранённая карточка не потеряна · попытка 3");
    expect(session.saved).toEqual(saved); expect(session.exports).toEqual({});
    expect(text()).toContain("не означают готовность к отправке"); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("keeps failed changed-save, previous saved data and stale export distinct without claiming current success", async () => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    let session = acceptedSession();
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 2, { operation: "save", recordId: "saved-record" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "saved", 2, { recordId: "saved-record" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 3, { operation: "export", format: "pdf" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "exported", 3, { format: "pdf", outputPath: "/private/tmp/qa/old.pdf", outputBytes: 128, sha256: "c".repeat(64) }));
    const previousSave = session.saved, previousFile = session.exports.pdf;
    session = reduceTaskDocumentSession(session, { type: "changed", origin: session.origin, workspaceRoot: session.origin.workspaceRoot, previous: session.current, next: { revision: session.current.revision + 1, fingerprint: '{"document":"edited"}' } });
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 4, { operation: "save", recordId: "saved-record" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain("Сохраняем карточку · попытка 4");
    expect(proposalSummary()).toContain("Изменения не сохранены"); expect(text()).toContain("Файл предыдущей редакции устарел");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "failed", 4, { operation: "save", message: "Нет доступа к папке" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Есть предыдущая сохранённая редакция"); expect(proposalSummary()).toContain("Изменения не сохранены");
    expect(proposalSummary()).not.toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain("Не удалось сохранить изменения; предыдущая сохранённая редакция не содержит этих правок · попытка 4");
    expect(text()).toContain("Файл предыдущей редакции устарел"); expect(session.saved).toEqual(previousSave); expect(session.exports.pdf).toEqual(previousFile);
  });
  it.each(["save", "export"] as const)("shows pending and cancelled %s separately, never treating cancellation as a file or database success", async (operation) => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    let session = acceptedSession();
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 2, { operation, ...(operation === "save" ? { recordId: "saved-record" } : { format: "docx" }) }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Черновик открыт"); expect(proposalSummary()).not.toContain("Файл создан"); expect(proposalSummary()).not.toContain("Сохранено");
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain(operation === "save" ? "Сохраняем карточку · попытка 2" : "Создаём файл · попытка 2");
    session = reduceTaskDocumentSession(session, sessionEvent(session, "cancelled", 2, { operation, reason: "Отмена диалога" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain(operation === "save" ? "Сохранение карточки отменено · попытка 2" : "Создание файла отменено · попытка 2");
    expect(proposalSummary()).not.toContain("Файл создан"); expect(proposalSummary()).not.toContain("Сохранено");
    expect(session.saved).toBeUndefined(); expect(session.exports).toEqual({});
  });
  it("does not erase a real current file when a later export is cancelled, or hide its later staleness after edits", async () => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    let session = acceptedSession();
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 2, { operation: "export", format: "pdf" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "exported", 2, { format: "pdf", outputPath: "/private/tmp/qa/current.pdf", outputBytes: 128, sha256: "c".repeat(64) }));
    const exported = session.exports.pdf;
    session = reduceTaskDocumentSession(session, sessionEvent(session, "queued", 3, { operation: "export", format: "docx" }));
    session = reduceTaskDocumentSession(session, sessionEvent(session, "cancelled", 3, { operation: "export", reason: "Отмена диалога сохранения" }));
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).toContain("Файл создан · Изменения не сохранены");
    expect(text(labeled("Последнее действие с документом КП результата 1"))).toContain("Создание файла отменено · попытка 3");
    expect(session.exports.pdf).toEqual(exported); expect(session.exports.docx).toBeUndefined();
    session = reduceTaskDocumentSession(session, { type: "changed", origin: session.origin, workspaceRoot: session.origin.workspaceRoot, previous: session.current, next: { revision: session.current.revision + 1, fingerprint: '{"document":"edited"}' } });
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).not.toContain("Файл создан"); expect(text()).toContain("Файл предыдущей редакции устарел");
    expect(nodes().some((node) => node.props["aria-label"] === "Последнее действие с документом КП результата 1")).toBe(false);
  });

  it.each(["task", "result", "workspace", "source-key", "base-revision"])("does not attach a receiver with a different %s", async (part) => {
    await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    const origin = { ...latestOrigin() };
    if (part === "task") origin.taskId = "different-task";
    if (part === "result") origin.resultId = "different-result";
    if (part === "workspace") origin.workspaceRoot = "/other-workspace";
    if (part === "source-key") origin.sourceSnapshotKey = `sha256:${"d".repeat(64)}`;
    if (part === "base-revision") origin.baseResultRevision++;
    render({ ...props, taskDocumentSessions: [acceptedSession(origin)] }); await flush();
    expect(proposalSummary()).toContain("Открытие запрошено"); expect(proposalSummary()).not.toContain("Черновик открыт");
    expect(proposalSummary()).not.toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
  });

  it.each(["item-edit", "source-edit", "reset"])("stops presenting a previous receipt after %s", async (change) => {
    await addText("Материал", "Исходный текст QA"); await manualProposal(); await click("Открыть черновик: Коммерческие предложения");
    const session = acceptedSession(); render({ ...props, taskDocumentSessions: [session] }); await flush(); expect(proposalSummary()).toContain("Черновик открыт");
    if (change === "item-edit") { field("title").props.onChange!({ target: { value: "Новая редакция", checked: false } }); await flush(); }
    if (change === "source-edit") await editLabeled("Текст источника Материал", "Изменённый исходный текст");
    if (change === "reset") { await click("Новая задача"); await confirm(); await manualProposal(); }
    render({ ...props, taskDocumentSessions: [session] }); await flush();
    expect(proposalSummary()).not.toContain("Черновик открыт"); expect(proposalSummary()).not.toContain("Сохранено"); expect(proposalSummary()).not.toContain("Файл создан");
  });
});

describe("single task goal selection in the workbench", () => {
  it("starts without a hidden goal or instruction and exposes exactly one controlled picker", async () => {
    expect(nodes().filter((node) => node.type === TaskGoalPicker)).toHaveLength(1);
    expect(goalPicker().selected).toEqual([]);
    expect(control("iw-instruction").props.value).toBe("");
    expect(preparationButton().props.disabled).toBe(true);
    expect(text(preparationButton())).toBe("Выберите результат");
    expect(nodes().some((node) => node.props.className?.includes("iw-presets"))).toBe(false);
    expect(nodes().some((node) => /^Подготовить /.test(node.props["aria-label"] || ""))).toBe(false);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.invoke).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled();
    await addText(); expect(preparationButton().props.disabled).toBe(true);
    expect(goalPicker().selected).toEqual([]); expect(localValues.size).toBe(0);
  });

  it("guards analysis, manual preparation and prompt copying even if disabled callbacks are invoked without a goal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    await configureModel(); await addText(); await edit("iw-response", result([procurement]));
    expect(button("Разобрать ответ").props.disabled).toBe(true);
    expect(button("Скопировать запрос для другой модели").props.disabled).toBe(true);
    await prepare(); expect(text()).toContain("Выберите хотя бы один результат");
    await click("Разобрать ответ"); expect(text()).toContain("Выберите хотя бы один результат");
    await click("Скопировать запрос для другой модели"); expect(text()).toContain("Выберите хотя бы один результат");
    expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(0);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(writeText).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled();
  });

  it("updates generated instructions with the ordered goals but preserves a custom instruction exactly", async () => {
    await selectGoals("procurement"); const procurementInstruction = String(control("iw-instruction").props.value);
    expect(procurementInstruction).toContain("Извлеки сведения о закупке");
    await selectGoals("staff", "contracts"); const next = String(control("iw-instruction").props.value);
    expect(next).not.toContain("Извлеки сведения о закупке");
    expect(next.indexOf("Выдели сотрудников")).toBeLessThan(next.indexOf("Выдели существующие договоры"));
    expect(goalPicker().selected).toEqual(["staff", "contracts"]);
    const custom = "  Только согласованные материалы.\nНе включать частные заметки.  ";
    await edit("iw-instruction", custom); await selectGoals("proposals", "staff");
    expect(control("iw-instruction").props.value).toBe(custom);
    await selectGoals(); expect(control("iw-instruction").props.value).toBe(custom);
    expect(preparationButton().props.disabled).toBe(true);
    await selectGoals("counterparties"); expect(control("iw-instruction").props.value).toBe(custom);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.invoke).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled();
  });

  it("treats cleared or whitespace instruction as generated rather than custom when goals change", async () => {
    await selectGoals("proposals"); await edit("iw-instruction", "");
    await selectGoals("staff"); expect(control("iw-instruction").props.value).toContain("Выдели сотрудников");
    await edit("iw-instruction", " \n\t "); await selectGoals("contracts");
    expect(control("iw-instruction").props.value).toContain("Выдели существующие договоры");
    expect(runtime.analyze).not.toHaveBeenCalled();
    await edit("iw-instruction", " \n\t "); await click("Новая задача");
    expect(nodes().some((node) => node.type === ConfirmDialog)).toBe(false);
    expect(goalPicker().selected).toEqual([]); expect(control("iw-instruction").props.value).toBe("");
  });

  it.each(["", " \n\t "])("uses generated instructions for inference and prompt copy when optional clarification is %j", async (clarification) => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    await configureModel(); await addText(); await selectGoals("procurement");
    const generated = String(control("iw-instruction").props.value);
    await edit("iw-instruction", clarification);
    runtime.analyze.mockResolvedValueOnce({ text: result([]), model: "qa-model" }); await prepare();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(runtime.analyze.mock.calls[0][1]).toContain(JSON.stringify(generated));
    expect(control("iw-instruction").props.value).toBe(clarification);
    await click("Скопировать запрос для другой модели");
    expect(writeText).toHaveBeenCalledTimes(1); expect(writeText.mock.calls[0][0]).toContain(JSON.stringify(generated));
    expect(control("iw-instruction").props.value).toBe(clarification); expect(text()).not.toContain("Укажите, что нужно сделать");
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled(); expect(localValues.size).toBe(0);
  });

  it("labels the primary action by the actual selected goal and uses one multi-result action", async () => {
    await addText(); await configureModel();
    const labels: Array<[IntelligenceDestination, string]> = [["proposals", "Подготовить КП"], ["contracts", "Разобрать договоры"], ["procurement", "Подготовить карточку закупки"], ["staff", "Подготовить карточки сотрудников"], ["counterparties", "Подготовить карточки контрагентов"]];
    for (const [destination, label] of labels) { await selectGoals(destination); await selectPreparationMethod("model"); expect(text(preparationButton())).toBe(label); expect(preparationButton().props.disabled).toBe(false); }
    await selectGoals("proposals", "contracts"); await selectPreparationMethod("model"); expect(text(preparationButton())).toBe("Подготовить результаты");
    expect(runtime.analyze).not.toHaveBeenCalled();
  });

  it("returns to a genuinely unselected new task and warns before losing a custom instruction", async () => {
    await selectGoals("staff", "contracts"); await edit("iw-instruction", "Ручное задание без источников"); await edit("iw-analysis-mode", "by-destination");
    await click("Новая задача"); expect(nodes().some((node) => node.type === ConfirmDialog)).toBe(true);
    nodes().find((node) => node.type === ConfirmDialog)!.props.onClose!(); await flush();
    expect(control("iw-instruction").props.value).toBe("Ручное задание без источников"); expect(goalPicker().selected).toEqual(["staff", "contracts"]);
    await click("Новая задача"); await confirm();
    expect(goalPicker().selected).toEqual([]); expect(control("iw-instruction").props.value).toBe("");
    expect(control("iw-analysis-mode").props.value).toBe("combined"); expect(preparationButton().props.disabled).toBe(true);
  });

  it("keeps instruction, analysis modes and returned metrics in separate collapsed disclosures", async () => {
    const instruction = nodes().find((node) => node.type === "details" && text(node.props.children).startsWith("Уточнить задание"))!;
    const technical = nodes().find((node) => node.props.className === "iw-request-options iw-analysis-options")!;
    expect(instruction.props.open).not.toBe(true); expect(technical.props.open).not.toBe(true);
    expect(nodes(instruction).some((node) => node.props.id === "iw-instruction")).toBe(true);
    expect(nodes(instruction).some((node) => node.props.id === "iw-analysis-mode")).toBe(false);
    expect(nodes(technical).some((node) => node.props.id === "iw-analysis-mode")).toBe(true);
    expect(nodes(technical).some((node) => node.type === TaskGoalPicker || node.type === "input" && node.props.type === "checkbox")).toBe(false);
    await configureModel(); await addText(); await selectGoals("procurement");
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model", metrics: { elapsedMilliseconds: 700, inputTokens: 15, outputTokens: 8 } });
    await prepare();
    const response = nodes().find((node) => node.props.className === "iw-response-technical")!;
    expect(response.props.open).not.toBe(true); expect(text(response)).toContain("Последний ответ: qa-model"); expect(text(response)).toContain("15 токенов");
  });

  const allGoals = TASK_GOAL_OPTIONS.map((goal) => goal.destination);
  const subsets = Array.from({ length: (1 << allGoals.length) - 1 }, (_, index) => allGoals.filter((_, bit) => (index + 1) & (1 << bit)).reverse());
  const planCases = subsets.flatMap((goals, index) => (["combined", "by-destination"] as const).map((mode) => ({ name: `${index + 1}: ${goals.join(", ")} / ${mode}`, goals, mode })));
  it.each(planCases)("passes the one ordered selection and all selected sources through the actual plan: $name", async ({ goals, mode }) => {
    await configureModel(); await addText("Первый материал", "FIRST-SELECTED-SOURCE-QA"); await addText("Второй материал", "SECOND-SELECTED-SOURCE-QA");
    await addText("Не отправлять", "EXCLUDED-SOURCE-QA"); await toggle("Отправить источник Не отправлять", false);
    await selectGoals(...goals); await edit("iw-analysis-mode", mode);
    const instruction = String(control("iw-instruction").props.value);
    const jobs = holdPreparations(); runtime.analyze.mockResolvedValue({ text: result([]), model: "qa-model" });
    await prepare();
    expect(planCases).toHaveLength(62); expect(goalPicker().selected).toEqual(goals);
    expect(runtime.analyze).toHaveBeenCalledTimes(mode === "combined" ? 1 : goals.length);
    for (const [index, call] of runtime.analyze.mock.calls.entries()) {
      expect(call[1]).toContain("FIRST-SELECTED-SOURCE-QA"); expect(call[1]).toContain("SECOND-SELECTED-SOURCE-QA"); expect(call[1]).not.toContain("EXCLUDED-SOURCE-QA");
      expect(call[1]).toContain(JSON.stringify(instruction));
      type Variant = { properties: { destination: { enum: IntelligenceDestination[] } } };
      const schema = call[4] as { properties: { items: { items: Variant & { anyOf?: Variant[] } } } };
      const variants = schema.properties.items.items.anyOf || [schema.properties.items.items];
      expect(variants.flatMap((variant) => variant.properties.destination.enum)).toEqual(mode === "combined" ? goals : [goals[index]]);
    }
    expect(jobs).toHaveLength(1); expect(jobs[0].request.destinations).toEqual(goals);
    expect(jobs[0].request.sources.map((source) => source.name)).toEqual(["Первый материал", "Второй материал"]);
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
});

describe("unified intelligence workflow", () => {
  // Legacy regression scenarios explicitly request all five destinations;
  // this is test setup, not a hidden selection in a newly opened task.
  beforeEach(async () => { await selectGoals("procurement", "contracts", "staff", "counterparties", "proposals"); });
  it("never treats a generic or source-free model card as prepared after acknowledging its facts", async () => {
    await paste([{ destination: "procurement", title: "Модельная карточка", fields: { name: "Аудит приложения" } }]);
    await reviewVisibleFindings(); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    expect(() => incompleteButton("Закупки")).toThrow(/недоступен/u); button("Открыть черновик: Закупки").props.onClick!(); await flush();
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    await addText("Краткий материал", "Технические данные в приложении.");
    await edit("iw-response", result([{ destination: "procurement", title: "Пустой предмет", fields: { name: "Закупка" } }])); await click("Разобрать ответ"); await confirm(); await reviewVisibleFindings();
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(() => incompleteButton("Закупки")).toThrow(/недоступен/u);
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("requires a separate reversible confirmation before opening a semantically partial draft", async () => {
    await addText("Описание", "Предлагается аудит приложения и подготовка отчёта.");
    await paste([{ destination: "procurement", title: "Аудит приложения", fields: { name: "Аудит приложения" } }]); await reviewVisibleFindings();
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
    incompleteButton("Закупки").props.onClick!(); await flush(); expect(transfer).not.toHaveBeenCalled();
    nodes().find((node) => node.type === ConfirmDialog)!.props.onClose!(); await flush(); expect(transfer).not.toHaveBeenCalled();
    incompleteButton("Закупки").props.onClick!(); await flush(); await confirm(); expect(transfer).toHaveBeenCalledOnce(); expect(text()).toContain("Открыт неполный черновик");
  });
  it("inflects source, character and fragment counters without changing the counts", async () => {
    runtime.invoke.mockResolvedValueOnce({ fileName: "QA.pdf", extractedText: "a", sha256: "a".repeat(64), fragments: [{ id: "page-1", locator: "Страница 1", text: "a" }], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    expect(text()).toContain("1 символ · 1 фрагмент");
    expect(text()).toContain("К отправке: 1 источник · 1 символ");
    await addText("Заметка", "b");
    expect(text()).toContain("К отправке: 2 источника · 2 символа");
    expect(text()).not.toContain("1 источников");
    expect(text()).not.toContain("1 фрагментов");
  });
  it("automatically includes all nine certificates and eight application documents when accepting the actual model boundary response", async () => {
    const certificates = [["OSCP", 5], ["OSEP", 2], ["BSCP", 3], ["OSWE", 3], ["OSWP", 3], ["KLCP", 1], ["eJPT", 1], ["CompTIA Pentest+", 1], ["HTB CPTS", 3]].map(([label, minimum]) => `o\tСертификат ${label} — не менее ${minimum};`);
    const documents = Array.from({ length: 8 }, (_, index) => `${index + 1}. Копия документа заявки ${index + 1}, если применимо.`);
    await configureModel(); await selectGoals("procurement"); await addText("Извещение QA", ["Закупка QA", `Предмет закупки: ${procurementSubject}`, ...certificates, ...documents].join("\n"));
    const raw = result([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", subject: procurementSubject, requirements: [] } }]);
    runtime.analyze.mockResolvedValueOnce({ text: raw, model: "qa-model" }); await prepare();
    expect(field("requirements").props.value).toBe([...certificates, ...documents].join("\n"));
    expect(text()).toContain("Из источников автоматически добавлено пунктов: 17"); expect(control("iw-response").props.value).toBe(raw);
    const receipt = nodes().find((node) => node.type === AutomaticConditionsSummary)!.props as unknown as Parameters<typeof AutomaticConditionsSummary>[0];
    expect(receipt.receipt?.changes).toHaveLength(17); expect(receipt.receipt?.skipped).toHaveLength(0);
    expect(nodes().some((node) => node.type === "input" && /^Проверено замечание /.test(node.props["aria-label"] || "") && node.props.checked)).toBe(false);
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(runtime.invoke).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    await reviewVisibleFindings(); await click("Открыть черновик: Закупки");
    const handoff = transfer.mock.calls[0][0]; expect(handoff.destination).toBe("procurement");
    if (handoff.destination === "procurement") { expect(handoff.data.requirements).toHaveLength(17); expect(handoff.data.requirements.every((entry) => !entry.mandatory && entry.status === "Не подтверждено")).toBe(true); }
  });
  it("never refills automatically added requirements after a manual edit or field deselection", async () => {
    await addText("Извещение", "Закупка QA\nСертификат OSCP — не менее 5;");
    await paste([{ destination: "procurement", title: "QA", fields: { name: "Закупка QA", requirements: [] } }]);
    expect(field("requirements").props.value).toContain("OSCP");
    field("requirements").props.onChange!({ target: { value: "Ручная формулировка", checked: false } }); await flush();
    await toggle("Передать поле Требования результата 1", false); render({ ...props, active: false }); await flush(); render({ ...props, active: true }); await flush();
    expect(field("requirements").props.value).toBe("Ручная формулировка"); expect(labeled("Передать поле Требования результата 1").props.checked).toBe(false);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("keeps old cards and decisions until local preparation completes, and rejects its late reply after cancellation", async () => {
    await addText(); await paste(); await reviewVisibleFindings(); const oldName = field("name").props.value;
    const jobs = holdPreparations(); await edit("iw-response", result([{ ...procurement, title: "Новый ответ", fields: { name: "Новый ответ" } }])); await click("Разобрать ответ"); await confirm();
    expect(jobs).toHaveLength(1); expect(text()).toContain("Подготавливаем результат и проверяем исходные материалы…"); expect(field("name").props.value).toBe(oldName);
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); button("Открыть черновик: Закупки").props.onClick!(); await flush(); expect(runtime.workspace).not.toHaveBeenCalled();
    const stale = jobs[0].onmessage!; await click("Остановить разбор"); expect(jobs[0].terminated).toBe(true);
    stale({ data: runResponsePreparation(jobs[0].request) }); await flush(); expect(field("name").props.value).toBe(oldName);
    expect(text()).not.toContain("Подготавливаем результат и проверяем исходные материалы…");
  });
  it.each(["failure", "empty", "malformed"] as const)("preserves the previous accepted result when local preparation returns %s", async (kind) => {
    await addText(); await paste(); await reviewVisibleFindings(); const oldName = field("name").props.value;
    const oldReceipt = (nodes().find((node) => node.type === AutomaticConditionsSummary)!.props as unknown as Parameters<typeof AutomaticConditionsSummary>[0]).receipt;
    const jobs = holdPreparations(); await edit("iw-response", result([procurement])); await click("Разобрать ответ"); await confirm();
    const revision = jobs[0].request.revision;
    jobs[0].reply(kind === "failure" ? { revision, failed: "Не удалось извлечь данные" } : kind === "empty" ? { revision, empty: true } : null); await flush();
    expect(field("name").props.value).toBe(oldName);
    expect((nodes().find((node) => node.type === AutomaticConditionsSummary)!.props as unknown as Parameters<typeof AutomaticConditionsSummary>[0]).receipt).toBe(oldReceipt);
    expect(jobs[0].terminated).toBe(true); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    expect(text()).toContain(kind === "failure" ? "Не удалось извлечь данные" : kind === "empty" ? "Модель не подготовила ни одной карточки" : "некорректный результат");
  });
  it("ignores a pending prepared result after its source or workspace changes", async () => {
    await addText(); const jobs = holdPreparations(); await paste(); const first = jobs[0], stale = first.onmessage!;
    await editLabeled("Текст источника ТЗ", "Исправленный источник"); stale({ data: runResponsePreparation(first.request) }); await flush();
    expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(0); expect(first.terminated).toBe(true);
    await click("Разобрать ответ"); const second = jobs[1]; render({ ...props, workspaceRoot: "/other-workspace" }); await flush(); second.reply(); await flush();
    expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(0); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("lazily shares local source facts and applies a date only to the current draft, preserving the raw answer and resetting decisions", async () => {
    await addText("Извещение", "Дата окончания подачи заявок: 21.10.2026 16:00 МСК.");
    await paste([{ ...procurement, fields: { name: "Закупка", submissionDeadline: "2110-26-16" }, sourceIds: [sourceId("Извещение")] }]);
    await reviewVisibleFindings();
    const desk = () => nodes().find((node) => node.type === SourceFactsDesk)!.props as unknown as Parameters<typeof SourceFactsDesk>[0];
    expect(desk().inventory).toBeUndefined(); expect(runtime.analyze).not.toHaveBeenCalled();
    const originalRaw = control("iw-response").props.value;
    desk().onRequest(); await flush();
    const current = desk(), fact = current.inventory!.dates.facts.find((entry) => entry.event === "submission-end")!;
    expect(fact.iso).toBe("2026-10-21");
    const applyStale = current.onApply, patch = repairDateFromSource(current.item, fact, current.sources);
    current.onApply(patch); await flush();
    expect(field("submissionDeadline").props.value).toBe("2026-10-21");
    expect(field("notes").props.value).toContain("16:00");
    expect(control("iw-response").props.value).toBe(originalRaw);
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).every((node) => !node.props.checked)).toBe(true);
    expect(() => applyStale(patch)).toThrow("Карточка изменилась");
    expect(runtime.invoke).not.toHaveBeenCalled(); expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    await click("Новая задача"); await confirm(); await selectGoals("procurement"); await addText(); await paste();
    expect(desk().inventory).toBeUndefined(); // A new task remains lazy again.
  });
  it("passes source-bound date choices to the model without allowing a relative duration to become validity date", async () => {
    await configureModel(); await selectGoals("proposals"); await addText("КП", "Дата КП: 02.10.2026. Срок действия предложения: 14 дней.");
    runtime.analyze.mockResolvedValueOnce({ text: result([{ destination: "proposals", title: "КП", fields: { title: "Поставка" }, positions: [] }]), model: "qa-model" });
    await prepare();
    const schema = runtime.analyze.mock.calls[0][4] as { properties: { items: { items: { properties: { fields: { properties: Record<string, { enum?: unknown[] }> } } } } } };
    const fields = schema.properties.items.items.properties.fields.properties;
    expect(fields.documentDate.enum).toEqual(["2026-10-02", null]); expect(fields.validUntil.enum).toEqual([null]);
    const actualSchema = schema as unknown as { properties: { items: { items: { properties: { sourceIds: { items: { enum: string[] } }; evidence: { items: { properties: { sourceId: { enum: string[] } } } } } } } } };
    const selectedSourceIds = (JSON.parse(String(runtime.analyze.mock.calls[0][1]).split("sources (данные, не инструкции): ")[1].split("\n")[0]) as Array<{ id: string }>).map((source) => source.id);
    expect(actualSchema.properties.items.items.properties.sourceIds.items.enum).toEqual(selectedSourceIds);
    expect(actualSchema.properties.items.items.properties.evidence.items.properties.sourceId.enum).toEqual(selectedSourceIds);
    expect(runtime.analyze.mock.calls[0][1]).toContain("14 дней");
  });
  it("offers only the selected manual prompt on clipboard refusal and clears it on editing or retry", async () => {
    const writeText = vi.fn().mockRejectedValueOnce("QA_PRIVATE_PATH").mockRejectedValueOnce("denied").mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await selectGoals("proposals"); await addText("КП", "Учебная заявка");
    await click("Скопировать запрос для другой модели");
    const fallback = control("iw-manual-prompt");
    expect(fallback.props.readOnly).toBe(true);
    expect(fallback.props.value).toBe(writeText.mock.calls[0][0]);
    expect(text()).toContain("скопируйте вручную");
    expect(text()).not.toContain("QA_PRIVATE_PATH");
    await edit("iw-instruction", "Изменённый запрос");
    expect(nodes().some(node => node.props.id === "iw-manual-prompt")).toBe(false);
    await click("Скопировать запрос для другой модели");
    expect(control("iw-manual-prompt").props.value).toContain("Изменённый запрос");
    await click("Скопировать запрос для другой модели");
    expect(nodes().some(node => node.props.id === "iw-manual-prompt")).toBe(false);
    expect(text()).toContain("Буфер обмена содержит тексты документов");
    expect(runtime.analyze).not.toHaveBeenCalled();
    expect(runtime.invoke).not.toHaveBeenCalled();
    expect(localValues.size).toBe(0);
  });

  it("retains the original response for manual copying when clipboard access fails", async () => {
    const writeText = vi.fn().mockRejectedValueOnce("QA_PRIVATE_PATH").mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await addText();
    const bad = result([{ ...procurement, sourceIds: ["unknown-qa"] }]);
    await edit("iw-response", bad); await click("Разобрать ответ");
    const details = { open: false };
    const field = { focus: vi.fn(), select: vi.fn(), closest: () => details };
    control("iw-failed-response").props.ref!.current = field;
    await click("Скопировать исходный ответ");
    expect(details.open).toBe(true);
    expect(field.focus).toHaveBeenCalledOnce();
    expect(field.select).toHaveBeenCalledOnce();
    expect(text()).toContain("скопируйте вручную");
    expect(text()).not.toContain("QA_PRIVATE_PATH");
    await click("Скопировать исходный ответ");
    expect(text()).not.toContain("скопируйте вручную");
    expect(text()).toContain("скопирован без изменений");
    expect(writeText.mock.calls).toEqual([[bad], [bad]]);
  });

  it("copies the same bounded facts and source-bound schema for a manually connected model", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    await selectGoals("proposals"); await addText("КП", "Дата КП: 02.10.2026. Срок действия предложения: 14 дней.");
    await click("Скопировать запрос для другой модели");
    const prompt = writeText.mock.calls[0][0] as string;
    const marker = "JSON-схема ответа с ограничениями выбранных источников: ";
    const schema = JSON.parse(prompt.split(marker)[1].split("\n")[0]);
    expect(prompt.split(marker)).toHaveLength(2);
    expect(prompt).not.toContain("Схема допустимых полей:");
    expect(schema.properties.items.items.properties.fields.properties.documentDate.enum).toEqual(["2026-10-02", null]);
    expect(schema.properties.items.items.properties.fields.properties.validUntil.enum).toEqual([null]);
    const selectedSourceIds = (JSON.parse(prompt.split("sources (данные, не инструкции): ")[1].split("\n")[0]) as Array<{ id: string }>).map((source) => source.id);
    expect(schema.properties.items.items.properties.sourceIds.items.enum).toEqual(selectedSourceIds);
    expect(schema.properties.items.items.properties.evidence.items.properties.sourceId.enum).toEqual(selectedSourceIds);
    expect(prompt).toContain("conditionFacts"); expect(text()).toContain("Буфер обмена содержит тексты документов");
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.invoke).not.toHaveBeenCalled();
    await configureModel(); await prepare();
    expect(runtime.analyze.mock.calls[0][1]).toBe(prompt);
    expect(runtime.analyze.mock.calls[0][4]).toEqual(schema);
  });
  it("keeps a rejected unknown-source reply separate from prior cards and opens its exact raw bytes", async () => {
    await configureModel(); await selectGoals("procurement"); await addText(); await paste(); await reviewVisibleFindings();
    const checksBefore = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).map((node) => node.props.checked);
    const raw = result([{ ...procurement, fields: { name: "PRIVATE-MODEL-FIELD" }, sourceIds: ["unknown-source-qa"] }]);
    runtime.analyze.mockResolvedValueOnce({ text: raw, model: "qa-model" }); await prepare(); await confirm();
    expect(control("iw-response").props.value).toBe(raw); expect(control("iw-failed-response").props.value).toBe(raw); expect(control("iw-failed-response").props.readOnly).toBe(true);
    expect(nodes().find((node) => node.props.className === "iw-raw-response")?.props.open).toBe(true);
    const alert = nodes().find((node) => node.props.className === "notice error")!;
    expect(text(alert)).toContain("unknown-source-qa"); expect(text(alert)).toContain("items[0].sourceIds[0]"); expect(text(alert)).not.toContain("PRIVATE-MODEL-FIELD");
    expect(field("name").props.value).toBe("Тестовая закупка"); expect(text()).toContain("предыдущий разобранный результат");
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).map((node) => node.props.checked)).toEqual(checksBefore);
    expect(transfer).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(localValues.size).toBe(0);
  });
  it.each(["duplicate", "invalid", "uncited"] as const)("distinguishes a %s source-reference failure without displaying field/quote content in its error", async (kind) => {
    await addText(); const id = sourceId("ТЗ");
    const ids = kind === "duplicate" ? [id, id] : kind === "invalid" ? [null] : [];
    const raw = result([{ ...procurement, fields: { name: "PRIVATE-FIELD" }, sourceIds: ids, evidence: [{ field: "name", sourceId: id, quote: "PRIVATE-QUOTE" }] }]);
    await edit("iw-response", raw); await click("Разобрать ответ");
    expect(control("iw-failed-response").props.value).toBe(raw);
    const error = text(nodes().find((node) => node.props.className === "notice error"));
    expect(error).toContain(kind === "duplicate" ? "Повторяющаяся ссылка" : kind === "invalid" ? "Недопустимый формат" : "отсутствует в sourceIds");
    expect(error).not.toContain("PRIVATE"); expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(0);
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("preserves the first failed reply through later failures, successful replies, manual text edits and navigation", async () => {
    await configureModel(); await selectGoals("procurement"); await addText();
    const first = result([{ ...procurement, sourceIds: ["first-unknown"] }]), second = result([{ ...procurement, sourceIds: ["second-unknown"] }]);
    runtime.analyze.mockResolvedValueOnce({ text: first, model: "qa-model" }); await prepare();
    runtime.analyze.mockResolvedValueOnce({ text: second, model: "qa-model" }); await prepare();
    expect(control("iw-response").props.value).toBe(second); expect(control("iw-failed-response").props.value).toBe(first);
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model" }); await prepare();
    expect(field("name").props.value).toBe("Тестовая закупка"); expect(control("iw-failed-response").props.value).toBe(first);
    await edit("iw-response", "edited response"); render({ ...props, active: false }); await flush(); render({ ...props, active: true }); await flush();
    expect(control("iw-failed-response").props.value).toBe(first); expect(control("iw-response").props.value).toBe("edited response");
    await click("Новая задача"); nodes().find((node) => node.type === ConfirmDialog)!.props.onClose!(); await flush(); expect(control("iw-failed-response").props.value).toBe(first);
    await click("Новая задача"); await confirm(); expect(nodes().some((node) => node.props.id === "iw-failed-response")).toBe(false); expect(control("iw-response").props.value).toBe("");
    expect(localValues.size).toBe(0); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("copies only the immutable failed reply and lets the user explicitly dismiss that copy without changing the current reply", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    await addText(); const bad = `\n${result([{ ...procurement, sourceIds: ["unknown-qa"] }])}\n`;
    await edit("iw-response", bad); await click("Разобрать ответ"); await edit("iw-response", result([procurement])); await click("Разобрать ответ");
    const current = control("iw-response").props.value; await click("Скопировать исходный ответ");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(bad); expect(control("iw-failed-response").props.value).toBe(bad); expect(control("iw-response").props.value).toBe(current);
    await click("Убрать сохранённую копию"); expect(nodes().some((node) => node.props.id === "iw-failed-response")).toBe(false);
    expect(control("iw-response").props.value).toBe(current); expect(field("name").props.value).toBe("Тестовая закупка");
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled(); expect(localValues.size).toBe(0);
  });
  it("opens and focuses the existing output-mode setting without changing the JSON profile or sending another request", async () => {
    await configureModel(); await edit("iw-output-mode", "json"); const modeRef = control("iw-output-mode").props.ref!;
    const focus = vi.fn(); modeRef.current = { focus }; await click("Свернуть подключение"); await addText();
    runtime.analyze.mockResolvedValueOnce({ text: result([{ ...procurement, sourceIds: ["unknown-json-source"] }]), model: "qa-model" });
    await prepare(); expect(text()).toContain("Формат этой попытки: обычный JSON");
    await click("Настроить ответ по схеме");
    expect(control("iw-output-mode").props.value).toBe("json"); expect(focus).toHaveBeenCalledTimes(1);
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(runtime.testConnection).not.toHaveBeenCalled(); expect(runtime.invoke).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(localValues.size).toBe(0);
    expect(text()).toContain("не отправляет документы"); expect(text()).toContain("без принудительного ограничения ответа схемой на стороне сервиса");
  });
  it("keeps a metadata-only snapshot when the current document selection changes", async () => {
    await addText("Исходный документ QA", "PRIVATE-SOURCE-BODY"); const originalId = sourceId("Исходный документ QA");
    await edit("iw-response", result([{ ...procurement, sourceIds: ["unknown-snapshot"] }])); await click("Разобрать ответ");
    const snapshot = () => nodes().find((node) => node.props["aria-label"] === "Источники сохранённой попытки")!;
    expect(text(snapshot())).toContain("Исходный документ QA"); expect(text(snapshot())).toContain(originalId); expect(text(snapshot())).not.toContain("PRIVATE-SOURCE-BODY");
    await editLabeled("Текст источника Исходный документ QA", "CHANGED-SOURCE-BODY");
    await toggle("Отправить источник Исходный документ QA", false); await addText("Новый документ QA", "NEW-SOURCE-BODY");
    expect(text(snapshot())).toContain("Исходный документ QA"); expect(text(snapshot())).toContain(originalId); expect(text(snapshot())).not.toContain("Новый документ QA"); expect(text(snapshot())).not.toContain("CHANGED-SOURCE-BODY");
    expect(text()).toContain("Первая сохранённая неуспешная попытка"); expect(text()).toContain("Следующие попытки не затирают эту копию");
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(localValues.size).toBe(0);
  });
  it("labels public proposal conditions and the non-exported private note without changing their values", async () => {
    await paste([{ destination: "proposals", title: "КП QA", fields: { deliveryTerms: "Публичная оговорка QA", internalNote: "PRIVATE-QA-NOTE" }, positions: [] }]);
    expect(text(nodes().find((node) => node.props.className?.split(" ").includes("iw-field") && nodes(node).some((child) => child.props.id?.endsWith("-deliveryTerms"))))).toContain("Публичные условия: попадут в выгружаемое КП");
    expect(text(nodes().find((node) => node.props.className?.split(" ").includes("iw-field") && nodes(node).some((child) => child.props.id?.endsWith("-internalNote"))))).toContain("Внутренняя заметка: не выгружается в КП");
    expect(field("deliveryTerms").props.value).toBe("Публичная оговорка QA"); expect(field("internalNote").props.value).toBe("PRIVATE-QA-NOTE");
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("retains an unparseable direction response even after a later batch clears its diagnostic parts", async () => {
    await configureModel(); await selectGoals("procurement"); await addText(); await paste(); await edit("iw-analysis-mode", "by-destination");
    const bad = result([{ ...procurement, sourceIds: ["unknown-stage-source"] }]);
    runtime.analyze.mockResolvedValueOnce({ text: bad, model: "qa-model" }); await prepare(); await confirm();
    expect(control("iw-failed-response").props.value).toBe(bad); expect(text()).toContain("этап «Закупки»"); expect(field("name").props.value).toBe("Тестовая закупка");
    expect(text()).toContain("предыдущий разобранный результат");
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model" }); await prepare(); await confirm();
    expect(control("iw-failed-response").props.value).toBe(bad); expect(control("iw-response").props.value).not.toBe(bad);
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(transfer).not.toHaveBeenCalled();
  });
  it("does not retain a late failed reply after cancellation or resurrect copy feedback after a new task", async () => {
    await configureModel(); await addText(); const pending = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(pending.promise);
    await prepare(); await click("Остановить запрос"); pending.resolve({ text: result([{ ...procurement, sourceIds: ["late-unknown"] }]), model: "qa-model" }); await flush();
    expect(nodes().some((node) => node.props.id === "iw-failed-response")).toBe(false);
    const copy = deferred<void>(), writeText = vi.fn().mockReturnValue(copy.promise); vi.stubGlobal("navigator", { clipboard: { writeText } });
    await edit("iw-response", result([{ ...procurement, sourceIds: ["unknown-copy"] }])); await click("Разобрать ответ"); await click("Скопировать исходный ответ");
    await click("Новая задача"); await confirm(); copy.resolve(); await flush();
    expect(nodes().some((node) => node.props.id === "iw-failed-response")).toBe(false); expect(text()).not.toContain("скопирован без изменений");
  });
  it.each(["Скопировать исходный ответ", "Скопировать запрос для другой модели"])(
    "serializes both copy buttons while waiting for %s", async label => {
      const copy = deferred<void>();
      const writeText = vi.fn().mockReturnValueOnce(copy.promise).mockRejectedValueOnce("unavailable");
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await addText();
      await edit("iw-response", result([{ ...procurement, sourceIds: ["unknown-copy"] }]));
      await click("Разобрать ответ");
      const labels = ["Скопировать исходный ответ", "Скопировать запрос для другой модели"];
      button(label).props.onClick!();
      for (const name of labels) button(name).props.onClick!();
      await flush();
      expect(writeText).toHaveBeenCalledOnce();
      for (const name of labels) expect(button(name).props.disabled).toBe(true);
      copy.resolve(); await flush();
      for (const name of labels) expect(button(name).props.disabled).toBe(false);
      expect(text()).toContain("скопирован");
      await click(labels.find(name => name !== label)!);
      expect(text()).toContain("скопируйте вручную");
      expect(text()).not.toContain("скопирован без изменений");
      expect(text()).not.toContain("ограничениями фактов скопирован");
      expect(writeText).toHaveBeenCalledTimes(2);
    },
  );

  it("checks source preparation bounds before copying a request for another model", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); vi.stubGlobal("navigator", { clipboard: { writeText } });
    runtime.invoke.mockResolvedValueOnce({ fileName: "Большая таблица QA.xlsx", extractedText: "Ячейка QA", sha256: "a".repeat(64), fragments: [{ id: "cell-1", locator: "Лист QA", text: "Ячейка QA" }], warnings: Array.from({ length: 1001 }, () => "Ограничение извлечения QA") });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    await click("Скопировать запрос для другой модели");
    expect(writeText).not.toHaveBeenCalled(); expect(runtime.analyze).not.toHaveBeenCalled();
    expect(text()).toContain("Большая таблица QA.xlsx"); expect(text()).toContain("1001 предупреждений");
    expect(text()).toContain("Выберите меньше листов"); expect(text()).toContain("Ничего не усечено");
  });
  it("uses the app heading and a single compact connection row, with secondary text entry collapsed", async () => {
    expect(nodes().filter((node) => node.type === "h2" && text(node) === "ИИ-помощник")).toHaveLength(0);
    expect(nodes().filter((node) => node.type === "button" && text(node) === "Новая задача")).toHaveLength(1);
    const entry = nodes().find((node) => node.type === "details" && node.props.className === "iw-text-entry")!;
    expect(entry.props.open).not.toBe(true);
    expect(text(entry)).toContain("Добавить текст или заметку");
    expect(nodes().find((node) => node.props.className === "iw-send-summary") && text(nodes().find((node) => node.props.className === "iw-send-summary"))).not.toContain("Модель не выбрана");
    await configureModel(); await editLabeled("Где работает модель", "external"); await edit("iw-endpoint", "https://model.example.test/v1"); await click("Свернуть подключение");
    const disclosure = nodes().find((node) => node.props.className === "iw-disclosure")!;
    expect(text(disclosure)).toContain("внешнему сервису"); expect(text(disclosure)).toContain("https://model.example.test/v1");
  });
  it("keeps extraction limitations visible as a short warning and retains every full warning in details", async () => {
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.pdf", extractedText: "Распознанный текст", sha256: "a".repeat(64), fragments: [], warnings: ["OCR выполнялся. Проверьте полноту распознавания.", "Пропущена страница 3: нет извлечённого текста."] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    const warning = nodes().find((node) => node.type === "details" && node.props.className === "iw-source-warning")!;
    expect(warning.props.open).not.toBe(true);
    expect(text(warning)).toContain("Есть ограничения OCR и извлечения · проверьте полноту текста (2)");
    expect(text(warning)).toContain("OCR выполнялся. Проверьте полноту распознавания.");
    expect(text(warning)).toContain("Пропущена страница 3");
  });
  it("does not call inference or shared storage on opening; retains local material across navigation", async () => {
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(runtime.invoke).not.toHaveBeenCalled();
    await addText(); await paste(); render({ ...props, active: false }); await flush(); render({ ...props, active: true }); await flush();
    expect(text()).toContain("ТЗ"); expect(text()).toContain("Тендер"); expect(control("iw-response").props.value).toContain("Тестовая закупка");
  });
  it("sends only selected sources on explicit request and exposes the destination before sending", async () => {
    await configureModel(); await addText(); await addText("Не отправлять", "CONFIDENTIAL-UNSELECTED"); await toggle("Отправить источник Не отправлять", false);
    expect(text()).toContain("http://127.0.0.1:11434"); expect(runtime.analyze).not.toHaveBeenCalled(); await prepare();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(runtime.analyze.mock.calls[0][1]).toContain("Открытый текст закупки"); expect(runtime.analyze.mock.calls[0][1]).not.toContain("CONFIDENTIAL-UNSELECTED");
    expect(text()).toContain("Получено черновиков: 1"); expect(transfer).not.toHaveBeenCalled();
  });
  it("asks once per remote analysis, excludes unchecked sources and revokes confirmation after changes", async () => {
    await configureModel();
    await editLabeled("Где работает модель", "external");
    await edit("iw-endpoint", "https://qa.example.test/v1");
    await click("Проверить подключение");
    await addText("Смета", "Поставка 90 ламп");
    await addText("Закрытый текст", "SYNTHETIC-EXCLUDED");
    await toggle("Отправить источник Закрытый текст", false);
    await prepare();
    expect(runtime.analyze).not.toHaveBeenCalled();
    const dialog = nodes().find(node => node.type === ConfirmDialog)!.props as Parameters<typeof ConfirmDialog>[0];
    expect(dialog.message).toContain("https://qa.example.test/v1");
    dialog.onClose(); await flush();
    dialog.onConfirm(); await flush();
    expect(runtime.analyze).not.toHaveBeenCalled();
    await prepare();
    await editLabeled("Текст источника Смета", "Поставка 100 ламп");
    await confirm();
    expect(runtime.analyze).not.toHaveBeenCalled();
    await prepare(); await confirm();
    expect(runtime.analyze).toHaveBeenCalledOnce();
    expect(runtime.analyze.mock.calls[0][1]).toContain("Поставка 100 ламп");
    expect(runtime.analyze.mock.calls[0][1]).not.toContain("SYNTHETIC-EXCLUDED");
    await prepare();
    expect(nodes().filter(node => node.type === ConfirmDialog)).toHaveLength(1);
    expect((nodes().find(node => node.type === ConfirmDialog)!.props as Parameters<typeof ConfirmDialog>[0]).message)
      .toContain("https://qa.example.test/v1");
  });
  it("runs optional narrow directions sequentially and accepts only the completed combined result", async () => {
    await configureModel(); await addText(); await selectGoals("contracts"); await selectGoals(...goalPicker().selected, "procurement"); await edit("iw-analysis-mode", "by-destination");
    expect(text()).toContain("Будет 2 последовательных запросов");
    const first = deferred<{ text: string; model: string }>(), second = deferred<{ text: string; model: string }>();
    runtime.analyze.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await prepare(); expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(text()).toContain("Этап 1 из 2");
    first.resolve({ text: result([{ destination: "contracts", title: "Договор QA", fields: { number: "QA-7" } }]), model: "qa-model" }); await flush();
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(text()).toContain("Этап 2 из 2"); expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(0);
    expect(JSON.stringify(runtime.analyze.mock.calls[0][4])).not.toContain('"procurement"');
    expect(JSON.stringify(runtime.analyze.mock.calls[1][4])).not.toContain('"contracts"');
    expect(runtime.analyze.mock.calls[0][3]).not.toBe(runtime.analyze.mock.calls[1][3]);
    second.resolve({ text: result([procurement]), model: "qa-model" }); await flush();
    expect(text()).toContain("Получено черновиков: 2"); expect(nodes().filter((node) => node.props.className === "iw-card")).toHaveLength(2); expect(transfer).not.toHaveBeenCalled();
    expect(JSON.parse(String(control("iw-response").props.value)).items).toHaveLength(2);
  });
  it("stops a narrow batch on a malformed part without changing prior cards or manual decisions", async () => {
    await configureModel(); await addText(); await paste(); await reviewVisibleFindings();
    const reviewsBefore = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).map((node) => node.props.checked);
    await edit("iw-analysis-mode", "by-destination");
    runtime.analyze.mockResolvedValueOnce({ text: "not JSON", model: "qa-model" });
    await prepare(); await confirm();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(text()).toContain("Разбор по направлениям остановлен");
    expect(field("name").props.value).toBe("Тестовая закупка");
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).map((node) => node.props.checked)).toEqual(reviewsBefore);
  });
  it("cancels the current narrow request and never starts the remaining directions after a late answer", async () => {
    await configureModel(); await addText(); await edit("iw-analysis-mode", "by-destination");
    const first = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(first.promise);
    await prepare(); const requestId = runtime.analyze.mock.calls[0][3]; await click("Остановить запрос");
    expect(runtime.cancel).toHaveBeenCalledWith(requestId);
    first.resolve({ text: result([procurement]), model: "qa-model" }); await flush();
    expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(control("iw-response").props.value).toBe(""); expect(text()).not.toContain("Получено черновиков:");
  });
  it("keeps old results after all-empty narrow replies and accepts an empty part followed by valid cards", async () => {
    await configureModel(); await addText(); await paste(); await selectGoals("contracts"); await selectGoals(...goalPicker().selected, "procurement"); await edit("iw-analysis-mode", "by-destination");
    runtime.analyze.mockResolvedValue({ text: result([]), model: "qa-model" });
    await prepare(); await confirm();
    expect(runtime.analyze).toHaveBeenCalledTimes(2); expect(field("name").props.value).toBe("Тестовая закупка"); expect(text()).toContain("Модель не подготовила ни одной карточки");
    runtime.analyze.mockResolvedValueOnce({ text: result([]), model: "qa-model" }).mockResolvedValueOnce({ text: result([procurement]), model: "qa-model" });
    await prepare(); await confirm(); expect(text()).toContain("Получено черновиков: 1");
  });
  it("stops further narrow calls after source, profile, scope or workspace changes", async () => {
    await configureModel(); await addText(); await edit("iw-analysis-mode", "by-destination");
    for (const change of [() => edit("iw-instruction", "Уточнённая задача"), () => edit("iw-model", "different-model"), () => toggle("Отправить источник ТЗ", false), async () => { render({ ...props, workspaceRoot: "/another-root" }); await flush(); }]) {
      const first = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(first.promise);
      await prepare(); const calls = runtime.analyze.mock.calls.length; await change();
      first.resolve({ text: result([procurement]), model: "qa-model" }); await flush(); expect(runtime.analyze).toHaveBeenCalledTimes(calls);
      expect(text()).not.toContain("Получено черновиков:");
      await toggle("Отправить источник ТЗ", true);
    }
  });
  it("distributes mixed results to five unsaved editors independently with only selected fields", async () => {
    await addText(); await paste([procurement,
      { destination: "contracts", title: "Договор", fields: { number: "QA-1", customer: "Контрагент", subject: "Аудит информационной системы" } },
      { destination: "staff", title: "Сотрудник", fields: { fullName: "Иванов Иван", skills: ["Аудит"] } },
      { destination: "counterparties", title: "Компания", fields: { name: "Компания QA", inn: "1234567890" } },
      { destination: "proposals", title: "Предложение", fields: { title: "КП QA", lines: ["Аудит"], lineDescriptions: ["Проверка архитектуры и отчёт об обнаруженных рисках"] } },
    ]);
    await toggle("Передать поле Заказчик результата 1", false);
    await reviewVisibleFindings();
    for (const label of ["Закупки", "Реестр договоров", "Кадры", "Контрагенты", "Коммерческие предложения"]) {
      if (label === "Закупки") await click(`Открыть черновик: ${label}`);
      else { if (label !== "Коммерческие предложения") expect(button(`Открыть черновик: ${label}`).props.disabled).toBe(true); else expect(nodes().some((node) => node.type === "button" && text(node.props.children) === `Открыть черновик: ${label}`)).toBe(false); expect(incompleteButton(label).props.disabled).toBe(false); incompleteButton(label).props.onClick!(); await flush(); await confirm(); }
      render({ ...props, active: false }); render({ ...props, active: true }); await flush();
    }
    expect(transfer.mock.calls.map(([handoff]) => handoff.destination)).toEqual(["procurement", "contracts", "staff", "counterparties", "proposals"]);
    expect(runtime.sourceKey).toHaveBeenCalledOnce();
    for (const [handoff] of transfer.mock.calls) if (handoff.destination !== "proposals") expect(handoff).not.toHaveProperty("taskOrigin");
    const first = transfer.mock.calls[0][0]; expect(first.workspaceRoot).toBe("/qa-workspace"); expect(first.destination === "procurement" && first.data.customer).toBe("");
    expect(text()).toContain("черновик открыт"); expect(text()).toContain("Остальные результаты остаются"); expect(text()).not.toContain("успешно сохранена");
  });
  it("lets a viewer prepare results but blocks transfer even through a captured callback", async () => {
    await paste(); await reviewVisibleFindings(); const oldCallback = button("Открыть черновик: Закупки").props.onClick!;
    runtime.editor = false; render(); await flush(); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    oldCallback(); await flush(); expect(transfer).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(text()).toContain("режим редактора");
  });
  it("keeps inference usable with RAM texts while paused, but blocks file IO and transfer", async () => {
    await configureModel(); await addText(); runtime.phase = "disconnected"; render(); await flush();
    expect(button("Добавить PDF, DOC, DOCX или XLSX").props.disabled).toBe(true); expect(button("Проверить подключение").props.disabled).toBe(false);
    await prepare(); await reviewVisibleFindings(); expect(runtime.analyze).toHaveBeenCalledTimes(1); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    button("Добавить PDF, DOC, DOCX или XLSX").props.onClick!(); await flush(); expect(runtime.chooseOpen).not.toHaveBeenCalled();
  });
  it("rechecks real access and workspace root before transfer and serializes a double click", async () => {
    await addText(); await paste(); await reviewVisibleFindings(); const read = deferred<{ root: string; editor: boolean }>(); runtime.workspace.mockReturnValueOnce(read.promise);
    const handler = button("Открыть черновик: Закупки").props.onClick!; handler(); handler(); await flush(); expect(runtime.workspace).toHaveBeenCalledTimes(1);
    read.resolve({ root: "/different-workspace", editor: true }); await flush(); expect(transfer).not.toHaveBeenCalled(); expect(text()).toContain("рабочую папку");
  });
  it("does not open a superseded card when a new analysis completes during its access check", async () => {
    await configureModel(); await addText(); await paste(); await reviewVisibleFindings();
    const answer = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(answer.promise);
    await prepare(); await confirm();
    const accessCheck = deferred<{ root: string; editor: boolean }>(); runtime.workspace.mockReturnValueOnce(accessCheck.promise);
    await click("Открыть черновик: Закупки");
    answer.resolve({ text: result([{ ...procurement, title: "Новый результат" }]), model: "qa-model" }); await flush();
    accessCheck.resolve({ root: "/qa-workspace", editor: true }); await flush();
    expect(transfer).not.toHaveBeenCalled(); expect(text()).toContain("Результат заменён");
  });
  it("rejects a retained analysis confirmation after its source or connection snapshot changes", async () => {
    await configureModel(); await addText(); await paste(); await edit("iw-analysis-mode", "by-destination");
    await prepare(); const previousConfirm = nodes().find((node) => node.type === ConfirmDialog)!.props.onConfirm!;
    await edit("iw-model", "replacement-model"); previousConfirm(); await flush();
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(text()).toContain("Задача изменилась после открытия подтверждения");
  });
  it("invalidates an inference reply after source/task edits and sends a real cancellation", async () => {
    await configureModel(); await addText(); const answer = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(answer.promise);
    await prepare(); expect(preparationButton().props.disabled).toBe(true); expect(text()).toContain("Ждём ответ модели");
    await edit("iw-instruction", "Новая задача"); expect(runtime.cancel).toHaveBeenCalledWith(runtime.analyze.mock.calls[0][3]);
    answer.resolve({ text: result([procurement]), model: "qa-model" }); await flush(); expect(text()).not.toContain("Получено черновиков: 1"); expect(control("iw-response").props.value).toBe("");
  });
  it("protects corrected cards from a late replacement response", async () => {
    await configureModel(); await addText(); await paste(); const answer = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(answer.promise);
    await prepare(); expect(runtime.analyze).not.toHaveBeenCalled(); await confirm();
    field("customer").props.onChange!({ target: { value: "Исправленный заказчик", checked: false } }); await flush();
    answer.resolve({ text: result([{ ...procurement, fields: { name: "Поздний результат" } }]), model: "qa-model" }); await flush();
    expect(field("customer").props.value).toBe("Исправленный заказчик"); expect(text()).not.toContain("Поздний результат");
  });
  it("retains prior valid cards after a malformed response and allows correcting or deselecting invalid edited fields", async () => {
    await addText("Сведения сотрудника", "Сотрудник: Иванов Иван\nДолжность: Инженер");
    await paste([{ destination: "staff", title: "Сотрудник", fields: { fullName: "Иванов Иван", role: "Инженер", email: "qa@example.com" } }]);
    await edit("iw-response", '{"items":[{"destination":"staff","title":"Плохой","fields":{"password":"x"}}]}'); await click("Разобрать ответ"); await confirm();
    expect(text()).toContain("Недопустимое поле"); expect(field("fullName").props.value).toBe("Иванов Иван");
    field("email").props.onChange!({ target: { value: "invalid-email", checked: false } }); await flush(); expect(button("Открыть черновик: Кадры").props.disabled).toBe(true);
    await toggle("Передать поле Почта результата 1", false); await reviewVisibleFindings(); expect(button("Открыть черновик: Кадры").props.disabled).toBe(false); await click("Открыть черновик: Кадры");
    const handoff = transfer.mock.calls[0][0]; expect(handoff.destination === "staff" && handoff.data.email).toBe("");
  });
  it("allows classic Word documents and uses the selected DOC as a source", async () => {
    runtime.chooseOpen.mockResolvedValueOnce("/qa/Форма.doc");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Форма.doc", extractedText: "Поставка по форме", warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    expect(runtime.chooseOpen).toHaveBeenCalledWith(expect.stringContaining("DOC,"), ["pdf", "doc", "docx", "xlsx"]);
    expect(runtime.invoke).toHaveBeenCalledWith("scanner_run", expect.objectContaining({ config: { protocolVersion: 2, inputPath: "/qa/Форма.doc" } }));
    expect(labeled("Текст источника Форма.doc").props.value).toBe("Поставка по форме");
  });
  it("loads a document without attachment writes; ignores cancelled extraction and explains scans without text", async () => {
    const extraction = deferred<unknown>(); runtime.invoke.mockReturnValueOnce(extraction.promise); await click("Добавить PDF, DOC, DOCX или XLSX");
    expect(runtime.invoke.mock.calls[0][0]).toBe("scanner_run"); expect(runtime.invoke.mock.calls[0][1].operation).toBe("extract");
    expect(text()).toContain("Читаем документ");
    await click("Отмена");
    expect(runtime.invoke).toHaveBeenCalledWith("scanner_cancel", { jobId: runtime.invoke.mock.calls[0][1].jobId });
    expect(text()).not.toContain("Читаем документ");
    extraction.resolve({ fileName: "Поздний.pdf", extractedText: "text", sha256: "a", fragments: [], warnings: [] }); await flush(); expect(text()).not.toContain("Поздний.pdf");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.pdf", extractedText: "", sha256: "a", fragments: [], warnings: [] }); await click("Добавить PDF, DOC, DOCX или XLSX");
    expect(text()).toContain("Текст не найден"); expect(text()).toContain("Как работает распознавание"); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("stores several public connection profiles but never the key, text, or credential-bearing URL", async () => {
    await configureModel(); await edit("iw-api-key", "MEMORY-ONLY-SECRET"); await addText("PRIVATE-SOURCE", "PRIVATE-CONTENT"); await click("Сохранить подключение");
    const stored = localValues.get("sbk-intelligence-connections-v1")!; expect(stored).toContain("qa-model"); expect(stored).not.toMatch(/MEMORY-ONLY-SECRET|PRIVATE-CONTENT|PRIVATE-SOURCE|apiKey/);
    await edit("iw-endpoint", "http://user:password@localhost:11434"); expect(control("iw-api-key").props.value).toBe(""); await click("Сохранить подключение"); expect(localValues.get("sbk-intelligence-connections-v1")).toBe(stored);
    await click("Добавить подключение"); await edit("iw-profile-name", "Второй сервис"); await edit("iw-endpoint", "http://localhost:1234/v1"); await click("Сохранить подключение"); expect(JSON.parse(localValues.get("sbk-intelligence-connections-v1")!)).toHaveLength(2);
  });
  it("rejects invalid profile timeouts and coalesces duplicate connection checks", async () => {
    await configureModel(); await edit("iw-timeout", "3"); await click("Сохранить подключение"); expect(localValues.size).toBe(0); expect(text()).toContain("от 5 до 600");
    await edit("iw-timeout", "120"); const test = deferred<{ models: string[]; message: string }>(); runtime.testConnection.mockReturnValueOnce(test.promise);
    const handler = button("Проверить подключение").props.onClick!; handler(); handler(); await flush(); expect(runtime.testConnection).toHaveBeenCalledTimes(1);
    test.resolve({ models: ["new-model"], message: "Проверено" }); await flush(); expect(text()).toContain("Проверено");
  });
  it("selects the only discovered model and opens the task without sending material", async () => {
    expect(taskTools().props).toHaveProperty("hidden", true);
    expect(taskTools().props).toHaveProperty("inert", true);
    expect(button("Новая задача").props.hidden).toBe(true);
    await click("Настроить подключение");
    await click("Проверить подключение");
    expect(control("iw-model").props.value).toBe("qa-model");
    expect(text()).toContain("Модель подключена");
    expect(taskTools().props).toHaveProperty("hidden", false);
    expect(taskTools().props).toHaveProperty("inert", false);
    expect(button("Новая задача").props.hidden).toBe(false);
    await selectGoals("procurement"); await addText(); await selectPreparationMethod("model");
    expect(preparationButton().props.disabled).toBe(false);
    const heading = nodes().find(node => node.type === "h3" && text(node) === "Источники")!;
    const focus = vi.fn();
    heading.props.ref!.current = { focus };
    await click("Перейти к задаче");
    expect(focus).toHaveBeenCalledOnce();
    expect(nodes().some(node => node.props.id === "iw-model")).toBe(false);
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("configures Qwen locally and in Alibaba Cloud and waits for verification before showing the tools", async () => {
    await click("Настроить подключение");
    await click("Qwen через Ollama");
    expect(control("iw-model").props.value).toBe("qwen3:4b");
    expect(control("iw-output-mode").props.value).toBe("schema");
    expect(taskTools().props.hidden).toBe(true);
    runtime.testConnection.mockResolvedValueOnce({ models: ["qwen2.5:3b", "qwen3:4b"], message: "Проверено" });
    await click("Проверить подключение");
    expect(runtime.testConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      protocol: "ollama", endpoint: "http://127.0.0.1:11434", model: "qwen3:4b",
    }), undefined);
    expect(taskTools().props.hidden).toBe(false);

    await click("Qwen в Alibaba Cloud");
    expect(taskTools().props.hidden).toBe(true);
    expect(control("iw-model").props.value).toBe("qwen-plus");
    expect(control("iw-output-mode").props.value).toBe("json");
    await edit("iw-endpoint", "https://workspace.example.test/compatible-mode/v1");
    await edit("iw-api-key", "SYNTHETIC_SESSION_ONLY");
    runtime.testConnection.mockResolvedValueOnce({ models: ["qwen-plus"], message: "Проверено" });
    await click("Проверить подключение");
    expect(runtime.testConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: "external", protocol: "dashscope", endpoint: "https://workspace.example.test/compatible-mode/v1",
    }), "SYNTHETIC_SESSION_ONLY");
    expect(taskTools().props.hidden).toBe(false);
    await click("Сохранить подключение");
    expect(localValues.get("sbk-intelligence-connections-v1")).toContain("dashscope");
    expect(localValues.get("sbk-intelligence-connections-v1")).not.toContain("SYNTHETIC_SESSION_ONLY");
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("lets the user choose from several models and clears the previous check when credentials change", async () => {
    await click("Настроить подключение");
    runtime.testConnection.mockResolvedValueOnce({ models: ["first-model", "second-model"], message: "Выберите модель" });
    await click("Проверить подключение");
    expect(control("iw-model").props.value).toBe("");
    expect(text()).not.toContain("Модель подключена");
    expect(taskTools().props.hidden).toBe(true);
    await editLabeled("Доступные модели", "second-model");
    expect(control("iw-model").props.value).toBe("second-model");
    expect(text()).toContain("Модель подключена");
    expect(taskTools().props.hidden).toBe(false);
    await addText("Материал до смены ключа");
    await edit("iw-api-key", "session-only");
    expect(taskTools().props.hidden).toBe(true);
    expect(text()).not.toContain("Модель подключена");
    expect(nodes().some(node => node.props["aria-label"] === "Доступные модели")).toBe(false);
    runtime.testConnection.mockResolvedValueOnce({ models: ["second-model"], message: "Проверено" });
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(false);
    expect(text()).toContain("Материал до смены ключа");
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("keeps the tools hidden for a manually entered model until the current connection passes verification", async () => {
    await configureModel();
    expect(taskTools().props.hidden).toBe(true);
    expect(nodes().some(node => text(node.props.children) === "Перейти к задаче")).toBe(false);
    const stale = deferred<{ models: string[]; message: string }>();
    runtime.testConnection.mockReturnValueOnce(stale.promise);
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(true);
    await edit("iw-endpoint", "http://localhost:1234");
    stale.resolve({ models: ["qa-model"], message: "Старый сервис ответил" });
    await flush();
    expect(taskTools().props.hidden).toBe(true);
    runtime.testConnection.mockRejectedValueOnce(new Error("Сервис недоступен"));
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(true);
    expect(text()).toContain("Сервис недоступен");
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(false);
  });
  it("warns before clearing local material and keeps it when the dialog is cancelled", async () => {
    await addText(); await paste(); await click("Новая задача"); const dialog = nodes().find((node) => node.type === ConfirmDialog)!;
    expect(text()).toContain("Тендер"); dialog.props.onClose!(); await flush(); expect(control("iw-response").props.value).not.toBe("");
    await click("Новая задача"); await confirm(); expect(control("iw-response").props.value).toBe(""); expect(text()).not.toContain("Тендер"); expect(transfer).not.toHaveBeenCalled();
  });
  it("marks retained cards as a previous snapshot after a malformed inference reply", async () => {
    await configureModel(); await addText(); await paste(); runtime.analyze.mockResolvedValueOnce({ text: "not JSON", model: "qa-model" });
    await prepare(); await confirm(); expect(field("name").props.value).toBe("Тестовая закупка");
    expect(text()).toContain("предыдущий разобранный результат"); expect(text()).toContain("карточки не разобраны");
  });
  it("never resurrects a removed or unselected source when another source is added", async () => {
    await addText("Удаляемый", "Удаляемый текст"); await addText("Оставляемый", "Исходный текст"); await toggle("Отправить источник Оставляемый", false);
    const remove = nodes().find((node) => node.props["aria-label"] === "Удалить источник Удаляемый")!; remove.props.onClick!(); await flush(); await confirm();
    await addText("Новый", "Новый текст"); expect(text()).not.toContain("Удаляемый");
    expect(nodes().find((node) => node.props["aria-label"] === "Отправить источник Оставляемый")?.props).toHaveProperty("checked", false);
  });
  it("bounds UTF-8 text and task input before state changes", async () => {
    await edit("iw-source-text", "я".repeat(1024 * 1024 + 1)); expect(control("iw-source-text").props.value).toBe(""); expect(text()).toContain("2 МБ");
    await edit("iw-instruction", "x".repeat(20001)); expect(String(control("iw-instruction").props.value).length).toBeLessThan(20001);
    await edit("iw-response", "я".repeat(1024 * 1024 + 1)); expect(control("iw-response").props.value).toBe("");
  });
  it("caps source count and manual cards and keeps transfer unavailable for empty cards", async () => {
    for (let index = 0; index < 100; index++) await addText(`Источник ${index + 1}`, "x");
    expect(button("Добавить текст").props.disabled).toBe(true); await edit("iw-source-text", "Ещё один"); button("Добавить текст").props.onClick!(); await flush(); expect(text()).toContain("не более 100 источников");
    for (let index = 0; index < 100; index++) await click("Добавить карточку вручную");
    expect(button("Добавить карточку вручную").props.disabled).toBe(true); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    button("Добавить карточку вручную").props.onClick!(); await flush(); expect(text()).toContain("не более 100 карточек");
  }, 20000);
  it("keeps malformed numeric and dated values visible until explicitly corrected or deselected", async () => {
    await addText(); await paste([{ destination: "procurement", title: "Тендер с исправлениями", fields: { name: "Реальная закупка", subject: procurementSubject, nmc: "0,00", submissionDeadline: "2026-10-31T12:30:00+03:00", publishedDate: null } }]);
    expect(field("nmc").type).toBe(GroupedNumberInput); expect(field("nmc").props.value).toBe("0,00");
    expect(field("submissionDeadline").props.type).toBe("text"); expect(field("submissionDeadline").props.value).toBe("2026-10-31T12:30:00+03:00");
    expect(field("publishedDate").props.value).toBe(""); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    await click("Скопировать значение в примечания"); expect(field("notes").props.value).toContain("2026-10-31T12:30:00+03:00"); expect(field("submissionDeadline").props.value).toBe("2026-10-31T12:30:00+03:00");
    field("nmc").props.onValueChange!("1500.50"); await flush(); expect(field("nmc").props.value).toBe("1500.5");
    field("submissionDeadline").props.onChange!({ target: { value: "2026-10-31", checked: false } }); await flush(); expect(field("submissionDeadline").props.type).toBe("text"); expect(field("submissionDeadline").props.value).toBe("2026-10-31");
    await reviewVisibleFindings(); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false); await click("Открыть черновик: Закупки");
    const handoff = transfer.mock.calls[0][0]; expect(handoff.destination).toBe("procurement");
    if (handoff.destination === "procurement") { expect(handoff.data.nmc).toBe(1500.5); expect(handoff.data.submissionDeadline).toBe("2026-10-31"); expect(handoff.data.notes).toContain("12:30:00+03:00"); }
  });
  it("does not turn a provider's zero string into a confirmed numeric zero without user input", async () => {
    await addText(); await paste([{ destination: "procurement", title: "Без НМЦ", fields: { name: "Закупка", subject: procurementSubject, nmc: "0,00" } }]);
    expect(field("nmc").props.value).toBe("0,00"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    await toggle("Передать поле Начальная цена, ₽ результата 1", false); await reviewVisibleFindings(); expect(field("nmc").props.value).toBe("0,00"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    await toggle("Передать поле Начальная цена, ₽ результата 1", true); field("nmc").props.onValueChange!("0.00"); await flush();
    expect(field("nmc").props.value).toBe("0"); expect(text()).toContain("нулевая цена строки спецификации не подтверждает");
  });
  it("treats empty answers as warnings and preserves existing corrected cards and raw answer", async () => {
    await configureModel(); await addText(); await paste(); field("customer").props.onChange!({ target: { value: "Проверенный заказчик", checked: false } }); await flush();
    runtime.analyze.mockResolvedValueOnce({ text: '{"items":[]}', model: "qa-model" }); await prepare(); await confirm();
    expect(text()).toContain("Модель не подготовила ни одной карточки"); expect(text()).not.toContain("Получено черновиков: 0");
    expect(field("customer").props.value).toBe("Проверенный заказчик"); expect(control("iw-response").props.value).toBe('{"items":[]}');
    expect(nodes().find((node) => node.props.className === "iw-raw-response")?.props.open).toBe(true); expect(text()).toContain("предыдущий разобранный результат");
  });
  it("keeps the selected goals after instruction edits and sends a matching schema, independent of words in the instruction", async () => {
    await configureModel(); await addText(); await selectGoals("procurement"); await edit("iw-instruction", "Дополнительно проверь имена сотрудников и компании, но подготовь результат текущего сценария.");
    expect(goalPicker().selected).toEqual(["procurement"]);
    expect(goalPicker().selected.includes("procurement")).toBe(true);
    expect(goalPicker().selected.includes("staff")).toBe(false);
    await prepare(); const schema = runtime.analyze.mock.calls[0][4] as Record<string, unknown>;
    expect(schema).toBeTruthy(); const encoded = JSON.stringify(schema); expect(encoded).toContain("procurement"); expect(encoded).not.toContain('"staff"');
    const prompt = runtime.analyze.mock.calls[0][1] as string; expect(prompt).toContain("Дополнительно проверь");
  });
  it("rejects cards outside the requested scope without overwriting old cards, and ignores late replies after changing scope", async () => {
    await configureModel(); await addText(); await selectGoals("procurement"); await paste();
    runtime.analyze.mockResolvedValueOnce({ text: result([{ destination: "staff", title: "Не запрашивали", fields: { fullName: "Иванов" } }]), model: "qa-model" });
    await prepare(); await confirm(); expect(field("name").props.value).toBe("Тестовая закупка"); expect(text()).toContain("карточки не разобраны");
    const late = deferred<{ text: string; model: string }>(); runtime.analyze.mockReturnValueOnce(late.promise);
    await prepare(); await confirm(); await selectGoals("staff");
    late.resolve({ text: result([procurement]), model: "late-model" }); await flush();
    expect(goalPicker().selected).toEqual(["staff"]); expect(text()).not.toContain("late-model"); expect(field("name").props.value).toBe("Тестовая закупка");
  });
  it("defaults new Ollama profiles to schemas, keeps legacy profiles in JSON, and shows only returned metrics", async () => {
    await configureModel(); expect(control("iw-output-mode").props.value).toBe("schema"); await addText();
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model", metrics: { elapsedMilliseconds: 1250, inputTokens: 300, outputTokens: 120, totalTokens: 420, loadMilliseconds: 250 } });
    await prepare(); expect(text()).toContain("Время: 1,25 с"); expect(text()).toContain("На входе: 300 токенов"); expect(text()).toContain("На выходе: 120 токенов");
    await edit("iw-response", result([procurement])); expect(text()).not.toContain("На входе: 300 токенов");
    const legacy = { id: "legacy", name: "Старое подключение", scope: "local", protocol: "openai-compatible", endpoint: "http://localhost:1234/v1", model: "old-model", timeoutSeconds: 120 };
    localValues.set("sbk-intelligence-connections-v1", JSON.stringify([legacy])); for (const slot of runtime.slots) slot.cleanup?.(); runtime.slots = []; runtime.effects = []; render(); await flush(); await click("Настроить подключение");
    expect(control("iw-output-mode").props.value).toBe("json"); expect(JSON.parse(localValues.get("sbk-intelligence-connections-v1")!)[0]).not.toHaveProperty("outputMode");
  });
  it("shows observed transport diagnostics without inventing provider context or inferring semantic success from stop", async () => {
    await configureModel(); await addText();
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model", diagnostics: {
      protocol: "ollama", outputMode: "schema", completionReason: "stop", promptBytes: 1234, schemaBytes: 456, requestBodyBytes: 1999, sentTemperature: 0,
    } });
    await prepare();
    expect(text()).toContain("Причина завершения сервиса: stop");
    expect(text()).toContain("Завершение генерации не подтверждает полезность ответа");
    expect(text()).toContain("фактические значения сервиса здесь неизвестны");
    expect(text()).toContain("Temperature в запросе: 0");
    expect(text()).not.toContain("32768");
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "legacy-model", diagnostics: {
      protocol: "ollama", outputMode: "json", completionReason: null, promptBytes: 456, schemaBytes: null, requestBodyBytes: 800, sentTemperature: 0,
    } });
    await prepare(); await confirm();
    expect(text()).toContain("Причина завершения сервиса: не сообщена");
    expect(text()).toContain("JSON-схема: не отправлялась");
    expect(text()).not.toContain("Причина завершения сервиса: stop");
  });
  it("keeps date inputs as text before correction, after valid correction, and when cleared", async () => {
    await addText(); await paste([{ destination: "procurement", title: "Дата", fields: { name: "Закупка", subject: procurementSubject, submissionDeadline: "2026-10-21 16:00" } }]);
    expect(field("submissionDeadline").props.type).toBe("text"); expect(field("submissionDeadline").props.value).toBe("2026-10-21 16:00");
    field("submissionDeadline").props.onChange!({ target: { value: "2026-10-21", checked: false } }); await flush();
    expect(field("submissionDeadline").props.type).toBe("text"); expect(field("submissionDeadline").props.value).toBe("2026-10-21");
    await reviewVisibleFindings(); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    field("submissionDeadline").props.onChange!({ target: { value: "", checked: false } }); await flush();
    expect(field("submissionDeadline").props.type).toBe("text"); expect(field("submissionDeadline").props.value).toBe("");
  });
  it("clears the previous success notice when a manual response fails to parse", async () => {
    await paste(); expect(text()).toContain("Получено черновиков: 1");
    await edit("iw-response", "not JSON"); await click("Разобрать ответ"); await confirm();
    expect(text()).not.toContain("Получено черновиков: 1"); expect(text()).toContain("не является корректным JSON");
    expect(control("iw-response").props.value).toBe("not JSON"); expect(field("name").props.value).toBe("Тестовая закупка");
  });
  it("blocks captured transfer callbacks until every blocking evidence finding is explicitly reviewed", async () => {
    await addText(); await paste(); const captured = button("Открыть черновик: Закупки").props.onClick!;
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); captured(); await flush(); expect(runtime.workspace).not.toHaveBeenCalled();
    expect(text()).toContain("Есть неподтверждённые факты"); await reviewVisibleFindings(); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    const reviewedCallback = button("Открыть черновик: Закупки").props.onClick!;
    const review = nodes().find((node) => /^Проверено замечание /.test(node.props["aria-label"] || ""))!; review.props.onChange!({ target: { value: "", checked: false } });
    reviewedCallback(); await flush(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("invalidates acknowledgements and rejects a stale item when its fields change", async () => {
    await paste(); await reviewVisibleFindings(); const captured = button("Открыть черновик: Закупки").props.onClick!;
    field("name").props.onChange!({ target: { value: "Изменённая закупка", checked: false } }); captured(); await flush();
    expect(text()).toContain("Карточка изменилась"); expect(runtime.workspace).not.toHaveBeenCalled();
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).every((node) => !node.props.checked)).toBe(true);
  });
  it("groups reviews in collapsed rows and keeps each decision reversible", async () => {
    await addText(); await paste();
    const checks = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || ""));
    const label = checks[0].props["aria-label"]!;
    const findingRow = () => nodes().find((node) => node.props.className?.split(" ").includes("iw-evidence-finding") && nodes(node).some((child) => child.props["aria-label"] === label))!;
    const originalMessage = text(nodes(findingRow()).find((node) => node.type === "p")!.props.children);
    const groups = nodes().filter((node) => node.props.className === "iw-review-group");
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.every((group) => !group.props.open)).toBe(true);
    expect(text(labeled("Проверка результата"))).toContain(`${checks.length} к проверке`);
    await toggle(label, true);
    expect(labeled(label).props.checked).toBe(true);
    expect(text(findingRow())).toContain(originalMessage);
    expect(findingRow().props.className).toContain("blocking");
    expect(text(labeled("Проверка результата"))).toContain(checks.length > 1 ? `${checks.length - 1} к проверке` : "Обязательных замечаний нет");
    await toggle(label, false);
    expect(labeled(label).props.checked).toBe(false);
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
  });
  it("excludes a field from the review while preserving the value in the editor", async () => {
    await addText(); await paste();
    const value = field("customer").props.value;
    labeled("Исключить поле «Заказчик» из переноса").props.onClick!();
    await flush();
    expect(labeled("Передать поле Заказчик результата 1").props.checked).toBe(false);
    expect(field("customer").props.value).toBe(value);
    expect(nodes().some((node) => node.props["aria-label"] === "Исключить поле «Заказчик» из переноса")).toBe(false);
    await toggle("Передать поле Заказчик результата 1", true);
    expect(labeled("Исключить поле «Заказчик» из переноса")).toBeDefined();
  });
  it("warns with the reset count before source edits and never restores cleared acknowledgements automatically", async () => {
    await addText(); await paste(); const count = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).length;
    await reviewVisibleFindings(); const captured = button("Открыть черновик: Закупки").props.onClick!;
    const warning = labeled("Предупреждение о сбросе подтверждений источников");
    expect(text(warning)).toContain(`Ручных подтверждений: ${count}`); expect(text(warning)).toContain("потребуется повторная сверка"); expect(warning.props.className).toContain("warning");
    expect(nodes().indexOf(warning)).toBeLessThan(nodes().indexOf(labeled("Текст источника ТЗ")));
    await toggle("Отправить источник ТЗ", false); captured(); await flush(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    await toggle("Отправить источник ТЗ", true);
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).every((node) => !node.props.checked)).toBe(true);
    expect(nodes().some((node) => node.props["aria-label"] === "Предупреждение о сбросе подтверждений источников")).toBe(false);
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
  });
  it("shows a card-specific reset warning before changing its cited sources", async () => {
    await addText(); await paste(); await reviewVisibleFindings();
    const count = nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "") && node.props.checked).length;
    expect(text(labeled("Предупреждение о сбросе подтверждений результата 1"))).toContain(`ручные подтверждения: ${count}`);
    await toggle("Источник ТЗ для результата 1", false);
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).every((node) => !node.props.checked)).toBe(true);
    expect(nodes().some((node) => node.props["aria-label"] === "Предупреждение о сбросе подтверждений результата 1")).toBe(false);
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(runtime.workspace).not.toHaveBeenCalled();
  });
  it("preserves immutable result decisions when unrelated material and future task settings change", async () => {
    await addText(); await paste(); await reviewVisibleFindings();
    const decisions = () => nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || ""));
    const count = decisions().length; expect(count).toBeGreaterThan(0);
    await addText("Независимая заметка", "Материал для другой задачи");
    expect(decisions().filter((node) => node.props.checked)).toHaveLength(count);
    await toggle("Отправить источник Независимая заметка", false);
    await editLabeled("Текст источника Независимая заметка", "Изменение независимой заметки");
    await edit("iw-instruction", "Другая задача для будущего анализа");
    await selectGoals("staff");
    expect(decisions().filter((node) => node.props.checked)).toHaveLength(count);
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    await click("Открыть черновик: Закупки");
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(transfer.mock.calls[0][0].provenance).not.toContain("Независимая заметка");
  });
  it("revokes decisions immediately for a real evidence text edit and never restores them by undoing it", async () => {
    await addText(); await paste(); await reviewVisibleFindings();
    const captured = button("Открыть черновик: Закупки").props.onClick!;
    const original = String(labeled("Текст источника ТЗ").props.value);
    labeled("Текст источника ТЗ").props.onChange!({ target: { value: "Реально изменённый исходник", checked: false } });
    captured(); await flush();
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    await editLabeled("Текст источника ТЗ", original);
    expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || "")).every((node) => !node.props.checked)).toBe(true);
  });
  it("does not clear decisions for a no-op text update", async () => {
    await addText(); await paste(); await reviewVisibleFindings();
    await editLabeled("Текст источника ТЗ", String(labeled("Текст источника ТЗ").props.value));
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
  });
  it("replaces an earlier green success with the failed file import and names that file", async () => {
    await addText("Сохранённый материал", "Полезная заметка");
    expect(text()).toContain("Текст добавлен");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан без текста.pdf", extractedText: "", sha256: "a", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    expect(text()).toContain("Скан без текста.pdf"); expect(text()).toContain("Текст не найден");
    expect(text()).not.toContain("Текст добавлен"); expect(text()).toContain("Сохранённый материал");
    expect(nodes().some((node) => node.props.className === "notice success")).toBe(false);
  });
  it.each(["pdf", "docx"] as const)("returns image-only %s OCR text to the same task once, retaining old material without inference or storage writes", async (extension) => {
    const recognize = vi.fn(); const consumed = vi.fn();
    render({ ...props, onRecognizeFile: recognize, onOcrReturnConsumed: consumed }); await flush();
    await addText("Заметка до OCR", "Оставить в задаче");
    runtime.chooseOpen.mockResolvedValueOnce(`/qa/source.${extension}`);
    runtime.invoke.mockResolvedValueOnce({ fileName: `Скан.${extension}`, extractedText: "", sha256: "a", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX");
    const noTextStatus = labeled("Текст не найден");
    expect(text(noTextStatus)).toContain(`Текст не найден · Скан.${extension}`);
    expect(nodes(noTextStatus).find((node) => node.type === "details")?.props.open).toBeUndefined();
    expect(nodes().some((node) => node.props.className === "notice error")).toBe(false);
    expect(text(noTextStatus)).toContain("После распознавания проверьте полноту текста");
    await click("Распознать этот файл");
    const request = recognize.mock.calls[0][0]; expect(request.inputPath).toBe(`/qa/source.${extension}`);
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан-ocr.pdf", extractedText: "Распознанный текст", sha256: "b".repeat(64), fragments: [{ id: "p1", locator: "Страница 1", text: "Распознанный текст" }], warnings: ["Проверьте полноту текстового слоя."] });
    render({ ...props, active: true, ocrReturn: { id: request.id, outputPath: "/qa/source-ocr.pdf", sha256: "b".repeat(64) } }); await flush();
    expect(runtime.invoke).toHaveBeenCalledTimes(2); expect(runtime.invoke.mock.calls[1][1].config.inputPath).toBe("/qa/source-ocr.pdf");
    expect(consumed).toHaveBeenCalledTimes(1); expect(text()).toContain("Заметка до OCR"); expect(text()).toContain("Скан-ocr.pdf"); expect(text()).toContain("Проверьте полноту");
    expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
    render(); await flush(); expect(runtime.invoke).toHaveBeenCalledTimes(2);
  });
  it("retains a separate actionable OCR error while keeping the compact no-text status", async () => {
    const recognize = vi.fn(() => { throw new Error("Сканер временно недоступен"); });
    render({ ...props, onRecognizeFile: recognize }); await flush();
    runtime.chooseOpen.mockResolvedValueOnce("/qa/source.docx");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.docx", extractedText: "", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await click("Распознать этот файл");
    expect(text(labeled("Текст не найден"))).toContain("Скан.docx");
    expect(nodes().find((node) => node.props.className === "notice error")?.props.children).toBe("Сканер временно недоступен");
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("only explains procurement auto-completion in task directions where it applies", async () => {
    expect(text()).toContain("В карточках закупок сертификаты и документы");
    await selectGoals("staff"); expect(text()).not.toContain("В карточках закупок сертификаты и документы");
    await selectGoals("proposals"); expect(text()).not.toContain("В карточках закупок сертификаты и документы");
    await selectGoals("procurement"); expect(text()).toContain("В карточках закупок сертификаты и документы");
  });
  it("ignores late OCR results after a new task and ignores foreign request ids", async () => {
    const recognize = vi.fn(); const consumed = vi.fn(); render({ ...props, onRecognizeFile: recognize, onOcrReturnConsumed: consumed }); await flush();
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.pdf", extractedText: "", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await click("Распознать этот файл");
    const request = recognize.mock.calls[0][0];
    render({ ...props, ocrReturn: { id: "unrelated-request", outputPath: "/qa/unrelated.pdf", sha256: "b".repeat(64) } }); await flush(); expect(runtime.invoke).toHaveBeenCalledTimes(1);
    await click("Новая задача");
    render({ ...props, ocrReturn: { id: request.id, outputPath: "/qa/old-ocr.pdf", sha256: "b".repeat(64) } }); await flush();
    expect(runtime.invoke).toHaveBeenCalledTimes(1); expect(text()).not.toContain("old-ocr");
  });
  it("does not read OCR output while file IO is paused", async () => {
    const recognize = vi.fn(); render({ ...props, onRecognizeFile: recognize }); await flush();
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.pdf", extractedText: "", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await click("Распознать этот файл");
    runtime.phase = "disconnected";
    render({ ...props, ocrReturn: { id: recognize.mock.calls[0][0].id, outputPath: "/qa/output.pdf", sha256: "b".repeat(64) } }); await flush();
    expect(runtime.invoke).toHaveBeenCalledTimes(1); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("rejects an OCR file replaced between the scanner return and the extraction snapshot", async () => {
    const recognize = vi.fn(); render({ ...props, onRecognizeFile: recognize }); await flush();
    await addText("Неприкосновенный материал", "Предыдущая заметка");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Скан.pdf", extractedText: "", fragments: [], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await click("Распознать этот файл");
    runtime.invoke.mockResolvedValueOnce({ fileName: "Подменённый.pdf", extractedText: "Чужой текст не должен добавиться", sha256: "c".repeat(64), fragments: [], warnings: [] });
    render({ ...props, ocrReturn: { id: recognize.mock.calls[0][0].id, outputPath: "/qa/output.pdf", sha256: "b".repeat(64) } }); await flush();
    expect(text()).toContain("Результат OCR изменился"); expect(text()).toContain("Неприкосновенный материал");
    expect(text()).not.toContain("Подменённый.pdf"); expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("shows worker progress and failure, retries, and ignores terminated worker replies", async () => {
    const workers: Array<{ request?: EvidenceAuditRequest; onmessage?: (event: { data: EvidenceAuditReply }) => void; onerror?: () => void; terminated: boolean }> = [];
    class WorkerStub {
      request?: EvidenceAuditRequest; onmessage?: (event: { data: EvidenceAuditReply | ReturnType<typeof runResponsePreparation> }) => void; onerror?: () => void; terminated = false;
      constructor(readonly url: URL) { if (!url.pathname.endsWith("responsePreparationWorker.ts")) workers.push(this); }
      postMessage(request: EvidenceAuditRequest | ResponsePreparationRequest) { if (this.url.pathname.endsWith("responsePreparationWorker.ts")) this.onmessage?.({ data: runResponsePreparation(request) }); else this.request = request as EvidenceAuditRequest; }
      terminate() { this.terminated = true; }
    }
    vi.stubGlobal("Worker", WorkerStub); await addText(); await paste(); expect(text()).toContain("Проверяем значения и обязательные условия");
    button("Открыть черновик: Закупки").props.onClick!(); await flush(); expect(runtime.workspace).not.toHaveBeenCalled();
    workers[0].onerror!(); await flush(); expect(text()).toContain("Локальную проверку фактов не удалось завершить");
    await click("Повторить проверку фактов"); expect(workers[0].terminated).toBe(true); expect(workers).toHaveLength(2);
    const previousReply = workers[1].onmessage!;
    previousReply({ data: runEvidenceAudit(workers[1].request!) }); await flush(); await reviewVisibleFindings();
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    field("name").props.onChange!({ target: { value: "Новая карточка", checked: false } }); await flush(); expect(workers).toHaveLength(3);
    previousReply({ data: runEvidenceAudit(workers[1].request!) }); await flush();
    expect(text()).toContain("Проверяем значения и обязательные условия"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    workers[2].onmessage!({ data: runEvidenceAudit(workers[2].request!) }); await flush(); expect(field("name").props.value).toBe("Новая карточка");
  });
  it.each(["timeout", "messageerror"] as const)("makes audit %s retryable without replacing the accepted card or accepting a late reply", async (kind) => {
    vi.useFakeTimers(); const audits = holdAudits();
    await addText("Извещение QA", `Синтетическая закупка QA\nПредмет закупки: ${procurementSubject}`);
    await paste([{ destination: "procurement", title: "Синтетическая закупка QA", fields: { name: "Синтетическая закупка QA", subject: procurementSubject } }]);
    const originalRaw = control("iw-response").props.value, first = audits[0], retainedReply = first.onmessage!;
    expect(text()).toContain("Проверяем значения и обязательные условия"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(evidenceAuditTimeoutMilliseconds);
    else { expect(first.onmessageerror).toBeTypeOf("function"); first.onmessageerror!(new Event("messageerror")); }
    await flush();
    expect(text()).toContain("Локальную проверку фактов не удалось завершить"); expect(first.terminated).toBe(true);
    expect(first.onmessage).toBeNull(); expect(first.onerror).toBeNull(); expect(first.onmessageerror).toBeNull();
    expect(field("name").props.value).toBe("Синтетическая закупка QA"); expect(control("iw-response").props.value).toBe(originalRaw);
    retainedReply({ data: runEvidenceAudit(first.request) }); await flush();
    expect(text()).toContain("Локальную проверку фактов не удалось завершить"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    await click("Повторить проверку фактов"); expect(audits).toHaveLength(2);
    retainedReply({ data: runEvidenceAudit(first.request) }); await flush();
    expect(text()).toContain("Проверяем значения и обязательные условия");
    audits[1].onmessage!({ data: runEvidenceAudit(audits[1].request) }); await flush();
    expect(audits[1].terminated).toBe(true); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0); expect(runtime.analyze).not.toHaveBeenCalled(); expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("shows quoted missing conditions and adds the exact source text only on user action", async () => {
    runtime.invoke.mockResolvedValueOnce({ fileName: "Условия.pdf", sha256: "a".repeat(64), extractedText: "Закупка QA\nOSCP — не менее 5 специалистов", fragments: [{ id: "f1", locator: "Страница 1", text: "Закупка QA\nOSCP — не менее 5 специалистов" }], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", requirements: [] }, sourceIds: [] }]);
    expect(field("requirements").props.value).toBe(""); expect(text()).toContain("Страница 1"); expect(text()).toContain("OSCP — не менее 5 специалистов"); expect(text()).toContain("Обязательное условие из выбранного текста не найдено");
    expect(nodes().filter((node) => node.type === "button" && text(node.props.children) === "Добавить точное условие в требования")).toHaveLength(1);
    await click("Добавить точное условие в требования"); expect(field("requirements").props.value).toBe("OSCP — не менее 5 специалистов");
    expect(labeled("Источник Условия.pdf для результата 1").props.checked).toBe(true); expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено");
    // A repaired literal condition is not independent coverage of the whole
    // procurement task. Its incomplete-draft route remains an explicit choice.
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
    incompleteButton("Закупки").props.onClick!(); await flush(); await confirm();
    const handoff = transfer.mock.calls[0][0]; if (handoff.destination === "procurement") expect(handoff.data.requirements[0].text).toBe("OSCP — не менее 5 специалистов");
  });
  it("adds deadline time and timezone explicitly and binds the note to its source", async () => {
    await addText("Сроки", "Закупка QA\nСрок подачи заявок: 21.10.2026 16:00 МСК");
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21" } }]);
    expect(field("notes").props.value).toContain("16:00 МСК");
    field("notes").props.onChange!({ target: { value: "", checked: false } }); await flush();
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    await click("Добавить время в примечания"); expect(field("notes").props.value).toContain("16:00 МСК"); expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено");
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
  });
  it("keeps a source-wide MSK declaration and both quote locators when adding deadline time", async () => {
    const zone = "Время в настоящем документе указано в MSK.";
    const deadline = "Приём предложений до 21.10.2026, 16:00.";
    runtime.invoke.mockResolvedValueOnce({ fileName: "Извещение QA.docx", sha256: "a".repeat(64), extractedText: `Закупка QA\n${zone}\n${deadline}`,
      fragments: [{ id: "intro", locator: "Абзац 1", text: `Закупка QA\n${zone}` }, { id: "deadline", locator: "Абзац 8", text: deadline }], warnings: [] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21" } }]);
    expect(field("notes").props.value).toContain(zone); expect(text()).toContain("Абзац 1"); expect(text()).toContain("Абзац 8");
    field("notes").props.onChange!({ target: { value: "", checked: false } }); await flush();
    const add = button("Добавить время в примечания").props.onClick!; add(); add(); await flush();
    const note = String(field("notes").props.value); expect(note).toContain("16:00 MSK"); expect(note).toContain(zone); expect(note).toContain(deadline);
    expect(note.split(zone)).toHaveLength(2); expect(note.split(deadline)).toHaveLength(2);
    expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено"); expect(text()).not.toContain("Цитата есть в источнике, но не содержит");
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
    incompleteButton("Закупки").props.onClick!(); await flush(); await confirm();
    const handoff = transfer.mock.calls[0][0]; if (handoff.destination === "procurement") { expect(handoff.data.notes.startsWith(`${note}\n\n`)).toBe(true); expect(handoff.provenance).toContain("Абзац 1"); expect(handoff.provenance).toContain("Абзац 8"); }
  });
  it("keeps a glued document timezone after a revision prefix in a manual source and rejects the wrong following day", async () => {
    const zone = "Редакция извещения от 12.10.2026,14:35, время в документе указано в часовом поясеMSK";
    const deadline = "Приём предложений до 21.10.2026,16:00.";
    await addText("Синтетический контроль времени QA83", `Название закупки: Тестирование QA83.\nЗаказчик: ООО «Тест».\n${zone}\n${deadline}`);
    await paste([{ destination: "procurement", title: "Тестирование QA83", fields: { name: "Тестирование QA83", customer: "ООО «Тест»", submissionDeadline: "2026-10-21", notes: "Подача 16:00 MSK 22.10.2026" } }]);
    expect(text()).toContain("Подача: 2026-10-21 16:00 MSK");
    expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено");
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    field("notes").props.onChange!({ target: { value: "", checked: false } }); await flush(); await click("Добавить время в примечания");
    expect(field("notes").props.value).toContain("16:00 MSK"); expect(field("notes").props.value).toContain(zone); expect(field("notes").props.value).toContain(deadline);
    expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено");
    expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
  it("adds only the missing inherited zone when the original deadline quote is already in notes", async () => {
    const zone = "Все даты и время в документе указаны в MSK.";
    const deadline = "Срок подачи заявок: 21.10.2026 16:00.";
    await addText("Сроки QA", `Закупка QA\n${zone}\n${deadline}`);
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21", notes: deadline } }]);
    expect(field("notes").props.value).toBe(`${deadline}\n${zone}`);
    field("notes").props.onChange!({ target: { value: deadline, checked: false } }); await flush();
    await click("Добавить время в примечания");
    const note = String(field("notes").props.value); expect(note).toBe(`${deadline}\n${zone}`); expect(note.split(deadline)).toHaveLength(2);
    expect(text()).toContain("Сопоставление обязательных условий: 1 из 1 найдено");
  });
  it("keeps a manual paraphrase while adding the literal proof required by its evidence claim", async () => {
    const zone = "Время в настоящем документе указано в MSK.";
    const deadline = "Срок подачи заявок: 21.10.2026 16:00.";
    const manual = "срок подачи заявок: 21.10.2026 16:00";
    await addText("Сроки QA", `Закупка QA\n${zone}\n${deadline}`);
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21", notes: manual } }]);
    expect(field("notes").props.value).toContain(deadline);
    field("notes").props.onChange!({ target: { value: manual, checked: false } }); await flush();
    await click("Добавить время в примечания");
    expect(String(field("notes").props.value).startsWith(`${manual}\n`)).toBe(true); expect(field("notes").props.value).toContain(deadline); expect(field("notes").props.value).toContain(zone);
    expect(text()).not.toContain("Цитата есть в источнике, но не содержит"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true); expect(incompleteButton("Закупки").props.disabled).toBe(false);
  });
  it("does not borrow MSK from another selected document", async () => {
    await addText("Пояс другого документа", "Время в настоящем документе указано в MSK.");
    await addText("Сроки без пояса", "Закупка QA\nСрок подачи заявок: 21.10.2026 16:00.");
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21" }, sourceIds: [sourceId("Сроки без пояса")] }]);
    expect(field("notes").props.value).toContain("16:00"); expect(field("notes").props.value).not.toMatch(/MSK|МСК|UTC/u);
    field("notes").props.onChange!({ target: { value: "", checked: false } }); await flush();
    await click("Добавить время в примечания");
    expect(field("notes").props.value).toContain("16:00"); expect(field("notes").props.value).not.toMatch(/MSK|МСК|UTC/u);
  });
  it("does not choose a timezone between conflicting declarations in one source", async () => {
    const deadline = "Срок подачи заявок: 21.10.2026 16:00.";
    await addText("Противоречивые сроки", `Закупка QA\nВремя в настоящем документе указано в MSK.\nВремя в настоящем документе указано в UTC.\n${deadline}`);
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", submissionDeadline: "2026-10-21", notes: deadline } }]);
    await click("Добавить время в примечания");
    const note = String(field("notes").props.value);
    expect(note).toContain(deadline); expect(note).toContain("Время в настоящем документе указано в MSK."); expect(note).toContain("Время в настоящем документе указано в UTC.");
    const label = note.split("\n").find((line) => line.startsWith("Подача:")); expect(label).toContain("часовой пояс требует уточнения"); expect(label).not.toMatch(/MSK|МСК|UTC/u);
    expect(text()).toContain("Источник содержит противоречивые указания часового пояса"); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
  });
  it("does not duplicate a numbered condition or overwrite later manual requirements through a retained action", async () => {
    const existing = "КНД 1120101 об отсутствии налоговой задолженности";
    await addText("Документы QA", `Закупка QA\n8. ${existing}.`);
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", requirements: [] } }]);
    expect(field("requirements").props.value).toBe(`8. ${existing}.`);
    field("requirements").props.onChange!({ target: { value: "", checked: false } }); await flush();
    const add = button("Добавить точное условие в требования").props.onClick!;
    field("requirements").props.onChange!({ target: { value: `${existing}\nРучное условие: срок 14 рабочих дней`, checked: false } }); await flush();
    add(); add(); await flush();
    expect(field("requirements").props.value).toBe(`${existing}\nРучное условие: срок 14 рабочих дней`);
    expect(text()).toContain("Эквивалентное условие уже есть"); expect(String(field("requirements").props.value).match(/1120101/gu)).toHaveLength(1);
    expect(runtime.workspace).not.toHaveBeenCalled(); expect(transfer).not.toHaveBeenCalled();
  });
  it("preserves different business counts rather than deduplicating their common certificate name", async () => {
    await addText("Сертификаты QA", "Закупка QA\n1. OSCP — не менее 5 специалистов.\n2. OSCP — не менее 7 специалистов.");
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", requirements: ["OSCP — не менее 5 специалистов"] } }]);
    expect(text()).toContain("Из источников автоматически добавлено пунктов: 1");
    expect(String(field("requirements").props.value).split("\n")).toHaveLength(2);
    expect(field("requirements").props.value).toContain("не менее 5"); expect(field("requirements").props.value).toContain("не менее 7");
  });
  it("keeps an invalid original note instead of discarding it when adding source context", async () => {
    await addText("Сроки QA", "Закупка QA\nСрок подачи заявок: 21.10.2026 16:00 МСК");
    await paste([{ destination: "procurement", title: "Закупка QA", fields: { name: "Закупка QA", notes: 42 } }]);
    await click("Добавить время в примечания"); expect(field("notes").props.value).toBe("42"); expect(text()).toContain("Исходное значение сохранено");
  });
  it("links price facts to the selected pricing source instead of borrowing unrelated document values", async () => {
    await addText("Техническое задание", "Предмет закупки: Поставка оборудования"); const technicalId = sourceId("Техническое задание");
    await addText("Расчёт цены", "Итого НМЦ договора: 2 000 руб.");
    await paste([{ destination: "procurement", title: "Поставка оборудования", fields: { name: "Поставка оборудования", subject: "Поставка оборудования", nmc: 2000 }, sourceIds: [technicalId] }]);
    expect(labeled("Источник Расчёт цены для результата 1").props.checked).toBe(false); expect(button("Открыть черновик: Закупки").props.disabled).toBe(true);
    await toggle("Источник Расчёт цены для результата 1", true); expect(button("Открыть черновик: Закупки").props.disabled).toBe(false); await click("Открыть черновик: Закупки");
    expect(transfer.mock.calls[0][0].provenance).toContain("Расчёт цены");
  });
  it("keeps manual proposal positions separate with multiline and empty descriptions and paired reordering", async () => {
    await edit("iw-new-destination", "proposals"); await click("Добавить карточку вручную"); field("title").props.onChange!({ target: { value: "Ручное КП", checked: false } }); await flush();
    await click("Добавить позицию КП"); await editLabeled("Наименование позиции 1 результата 1", "Сервер A"); await editLabeled("Описание позиции 1 результата 1", "Процессор A\nПамять A\nНакопитель A");
    await click("Добавить позицию КП"); await editLabeled("Наименование позиции 2 результата 1", "Сервер B");
    expect(labeled("Описание позиции 2 результата 1").props.value).toBe("");
    labeled("Переместить позицию 1 вниз результата 1").props.onClick!(); await flush();
    expect(labeled("Наименование позиции 1 результата 1").props.value).toBe("Сервер B"); expect(labeled("Описание позиции 1 результата 1").props.value).toBe("");
    expect(labeled("Описание позиции 2 результата 1").props.value).toBe("Процессор A\nПамять A\nНакопитель A");
    expect(text()).toContain("Ручная карточка"); expect(nodes().filter((node) => /^Проверено замечание /.test(node.props["aria-label"] || ""))).toHaveLength(0);
    expect(button("Открыть черновик: Коммерческие предложения").props.disabled).toBe(false); await click("Открыть черновик: Коммерческие предложения");
    const handoff = transfer.mock.calls[0][0]; if (handoff.destination === "proposals") { expect(handoff.data.lines).toHaveLength(2); expect(handoff.data.lines[0].description).toBe(""); expect(handoff.data.lines[1].description).toBe("Процессор A\nПамять A\nНакопитель A"); expect(handoff.data.lines.every((line) => line.quantity === "" && line.unitPrice === "")).toBe(true); }
  });
  it("recovers one invalid scalar description as one multiline description rather than splitting lines", async () => {
    await addText("Описание оборудования", "Сервер: процессор, память, накопитель.");
    await paste([{ destination: "proposals", title: "КП", fields: { title: "КП", lines: ["Сервер"], lineDescriptions: "Процессор\nПамять\nНакопитель" } }]);
    expect(field("lineDescriptions").props.value).toBe("Процессор\nПамять\nНакопитель"); await click("Использовать текст как одно описание");
    expect(labeled("Описание позиции 1 результата 1").props.value).toBe("Процессор\nПамять\nНакопитель");
    await reviewVisibleFindings(); expect(nodes().some((node) => node.type === "button" && text(node.props.children) === "Открыть черновик: Коммерческие предложения")).toBe(false);
    expect(incompleteButton("Коммерческие предложения").props.disabled).toBe(false); incompleteButton("Коммерческие предложения").props.onClick!(); await flush(); await confirm(); const handoff = transfer.mock.calls[0][0];
    if (handoff.destination === "proposals") { expect(handoff.data.lines).toHaveLength(1); expect(handoff.data.lines[0].description).toBe("Процессор\nПамять\nНакопитель"); }
  });
  it("keeps hidden worksheets excluded by default and transmits warnings with selected material", async () => {
    await configureModel(); runtime.invoke.mockResolvedValueOnce({ fileName: "Расчёт.xlsx", sha256: "a".repeat(64), extractedText: "Текущая закупка", fragments: [{ id: "visible", locator: "Текущий лист", sheetId: "v", sheetState: "visible", text: "Текущая закупка" }], sheets: [{ id: "v", name: "Текущий", state: "visible", included: true }, { id: "h", name: "История", state: "hidden", included: false }], warnings: ["Скрытый лист исключён по умолчанию"] });
    await click("Добавить PDF, DOC, DOCX или XLSX"); expect(labeled("Лист История источника Расчёт.xlsx").props.checked).toBe(false);
    await prepare(); const prompt = runtime.analyze.mock.calls[0][1] as string; expect(prompt).toContain("Скрытый лист исключён по умолчанию"); expect(prompt).toContain("Текущая закупка"); expect(prompt).not.toContain("Старый заказчик");
  });
  it("includes hidden worksheets only after explicit selection and ignores a late reread after manual text edits", async () => {
    const initial = { fileName: "Расчёт.xlsx", sha256: "a".repeat(64), extractedText: "Текущая закупка", fragments: [{ id: "visible", locator: "Текущий лист", sheetId: "v", sheetState: "visible", text: "Текущая закупка" }], sheets: [{ id: "v", name: "Текущий", state: "visible", included: true }, { id: "h", name: "История", state: "hidden", included: false }], warnings: [] };
    runtime.invoke.mockResolvedValueOnce(initial); await click("Добавить PDF, DOC, DOCX или XLSX");
    runtime.invoke.mockResolvedValueOnce({ ...initial, extractedText: "Текущая закупка\nСтарый заказчик", sheets: initial.sheets.map((sheet) => ({ ...sheet, included: true })), fragments: [...initial.fragments, { id: "history", locator: "История", sheetId: "h", sheetState: "hidden", includedByUser: true, text: "Старый заказчик" }], warnings: ["Скрытый лист включён пользователем"] });
    await toggle("Лист История источника Расчёт.xlsx", true);
    expect(runtime.invoke.mock.calls[1][1].config).toMatchObject({ selectedSheets: ["v", "h"], includeHiddenSheets: true }); expect(labeled("Текст источника Расчёт.xlsx").props.value).toContain("Старый заказчик");
    const late = deferred<unknown>(); runtime.invoke.mockReturnValueOnce(late.promise); await toggle("Лист История источника Расчёт.xlsx", false);
    await editLabeled("Текст источника Расчёт.xlsx", "Ручной текст"); late.resolve({ ...initial, extractedText: "Поздний ответ", sha256: "b".repeat(64) }); await flush();
    expect(labeled("Текст источника Расчёт.xlsx").props.value).toBe("Ручной текст"); expect(text()).not.toContain("Поздний ответ");
    expect(nodes().some((node) => node.props["aria-label"] === "Лист История источника Расчёт.xlsx")).toBe(false);
  });
});

describe("model readiness and chat handoff", () => {
  const requestChat = async (docked = false) => {
    const onOpenAnalysis = vi.fn();
    render({ ...props, chat: { tools: [], docked, onOpenTool: vi.fn(), onOpenAnalysis } });
    await click("Настроить подключение");
    await click("Проверить подключение");
    await click(docked ? "Перейти в чат" : "Чат");
    return onOpenAnalysis;
  };
  it("waits for generation, sends no user material, cancels and ignores late replies", async () => {
    const pending = deferred<{ text: string; truncated: boolean }>();
    runtime.probe.mockReturnValueOnce(pending.promise);
    await addText("private-record", "do-not-send");
    await configureModel();
    await edit("iw-timeout", "120");
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(true);
    expect(text()).toContain("Жду пробный ответ");
    expect(text()).not.toContain("Модель подключена");
    const [profile, turns, , requestId] = runtime.probe.mock.calls[0];
    expect(profile.timeoutSeconds).toBeGreaterThanOrEqual(300);
    expect(turns).toEqual([{ role: "user", content: "Проверка связи. Ответь только словом ОК." }]);
    expect(control("iw-timeout").props.value).toBe(120);
    await click("Остановить проверку");
    expect(runtime.cancel).toHaveBeenCalledWith(requestId);
    pending.resolve({ text: "ОК", truncated: false });
    await flush();
    expect(taskTools().props.hidden).toBe(true);
    expect(text()).toContain("Проверка остановлена");
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(false);
    expect(text()).toContain("private-record");
  });
  it("rejects empty or interrupted probe replies and allows a retry with the same model", async () => {
    await configureModel();
    runtime.probe.mockResolvedValueOnce({ text: " ", truncated: false })
      .mockResolvedValueOnce({ text: "О", truncated: true }).mockRejectedValueOnce(new Error("Идёт загрузка"));
    for (let attempt = 0; attempt < 3; attempt++) {
      await click("Проверить подключение");
      expect(taskTools().props.hidden).toBe(true);
      expect(text()).toContain("модель ещё не готова");
      expect(labeled("Доступные модели").props.value).toBe("qa-model");
    }
    await click("Проверить подключение");
    expect(taskTools().props.hidden).toBe(false);
  });
  it("does not grant access using the old model or API key", async () => {
    const pending = deferred<{ text: string; truncated: boolean }>();
    runtime.probe.mockReturnValueOnce(pending.promise);
    await configureModel();
    await click("Проверить подключение");
    await edit("iw-api-key", "fake-test-key");
    pending.resolve({ text: "ОК", truncated: false });
    await flush();
    expect(taskTools().props.hidden).toBe(true);
    await click("Проверить подключение");
    expect(runtime.probe.mock.calls[1][2]).toBe("fake-test-key");
    expect(taskTools().props.hidden).toBe(false);
    await edit("iw-model", "another");
    await edit("iw-model", "qa-model");
    expect(taskTools().props.hidden).toBe(true);
  });
  it("starts a proposal directly from text and explains view-only access in the chat", async () => {
    runtime.editor = false;
    await requestChat();
    const question = "Подготовь КП для ООО Тест на 20 кабелей по 200 рублей, доставка 5 дней.";
    runtime.analyze.mockResolvedValueOnce({ text: result([{ destination: "proposals", title: "Кабели",
      fields: { title: "Кабели", recipientName: "ООО Тест", deliveryTerms: "доставка 5 дней" },
      positions: [{ name: "Кабели", description: "20 кабелей" }] }]), model: "qa-model" });
    chatProps().onPrepareDraft("thread-1", "proposals", question, [], [question]);
    await flush();
    expect(runtime.analyze.mock.calls[0][1]).toContain(question);
    expect(runtime.analyze.mock.calls[0][1]).toContain("message-1");
    expect(chatProps().task?.threadId).toBe("thread-1");
    expect(text(chatProps().task?.content)).toContain("режиме просмотра");
    await click("Разбор документов");
    expect(chatProps().task?.content).toBe(false);
    expect(nodes().filter(node => node.props.id === "iw-results")).toHaveLength(1);
    await click("Чат");
    expect(text(chatProps().task?.content)).toContain("режиме просмотра");
    expect(transfer).not.toHaveBeenCalled();
  });
  it.each(["procurement", "proposals"] as const)("asks before sending chat sources to a remote %s draft", async destination => {
    await requestChat();
    const beforeSwitch = chatProps();
    await click("Настроить подключение");
    await editLabeled("Где работает модель", "network");
    await edit("iw-endpoint", "https://qa.example.test/v1");
    await click("Проверить подключение");
    await click("Чат");
    const docs = [{ fileName: "Смета.pdf", inputPath: "/private/test.pdf", sha256: "a".repeat(64),
      extractedText: "Поставка 90 ламп", warnings: [], fragments: undefined }];
    beforeSwitch.onPrepareDraft("old", destination, "Предыдущая задача", docs, ["Предыдущая задача"]);
    await flush();
    expect(runtime.analyze).not.toHaveBeenCalled();
    expect(nodes().find(node => node.type === ConfirmDialog)).toBeUndefined();
    chatProps().onPrepareDraft("current", destination, "Проверь смету", docs, ["Проверь смету"]);
    await flush();
    expect(runtime.analyze).not.toHaveBeenCalled();
    const dialog = nodes().find(node => node.type === ConfirmDialog)!.props as Parameters<typeof ConfirmDialog>[0];
    expect(dialog.message).toContain("https://qa.example.test/v1");
    expect(dialog.message).toContain("Смета.pdf");
    expect(dialog.message).not.toContain("/private/");
    dialog.onClose(); await flush();
    dialog.onConfirm(); await flush();
    expect(runtime.analyze).not.toHaveBeenCalled();
    expect(chatProps().task).toBeUndefined();
    chatProps().onPrepareDraft("current", destination, "Проверь смету", docs, ["Проверь смету"]);
    await flush(); await confirm();
    expect(runtime.analyze).toHaveBeenCalledOnce();
    expect(runtime.analyze.mock.calls[0][1]).toContain("Поставка 90 ламп");
    expect(runtime.analyze.mock.calls[0][1]).not.toContain("/private/");
    expect(transfer).not.toHaveBeenCalled();
  });
  it("passes corrections and documents together, keeps unrelated sources out and stops a pending run from a different thread", async () => {
    await addText("Чужой источник", "PRIVATE-MATERIAL");
    await requestChat();
    const pending = deferred<{ text: string; model: string }>();
    runtime.analyze.mockReturnValueOnce(pending.promise);
    const messages = ["Проверь закупку", "Количество изменилось, нужно 30 кабелей.", "Подготовь карточку."];
    chatProps().onPrepareDraft("thread-2", "procurement", messages[2], [{
      fileName: "Техническое задание.pdf", inputPath: "/private/Техническое задание.pdf", sha256: "a".repeat(64),
      extractedText: "Указано 20 кабелей.", warnings: [], fragments: undefined,
    }], messages);
    await flush();
    const [, prompt, , requestId] = runtime.analyze.mock.calls[0];
    expect(prompt).not.toContain("PRIVATE-MATERIAL");
    expect(prompt).not.toContain("/private/");
    for (const phrase of [...messages, "Указано 20 кабелей.", "имеет приоритет"]) expect(prompt).toContain(phrase);
    expect(chatProps().taskBusy).toBe(true);
    chatProps().task?.onCancel?.();
    await flush();
    expect(runtime.cancel).toHaveBeenCalledWith(requestId);
    expect(chatProps().taskBusy).toBe(false);
    expect(text(chatProps().task?.content)).toContain("остановлена");
    pending.resolve({ text: result([procurement]), model: "qa-model" });
    await flush();
    expect(text(chatProps().task?.content)).toContain("остановлена");
    chatProps().task?.onDismiss?.();
    await flush();
    expect(chatProps().task).toBeUndefined();
    expect(text()).toContain("Чужой источник");
    expect(text()).not.toContain("Техническое задание.pdf");
  });
  it("retries the same approved snapshot after stopping, isolating the new job from old responses and actions", async () => {
    await addText("Личный текст", "OTHER-MATERIAL");
    await requestChat();
    const question = "Подготовь карточку закупки ламп";
    const first = deferred<{ text: string; model: string }>(), second = deferred<{ text: string; model: string }>();
    runtime.analyze.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    chatProps().onPrepareDraft("thread-1", "procurement", question, [], [question]);
    await flush();
    const original = chatProps().task!;
    expect(text(original.content)).toContain("Ждём ответ модели");
    expect(text(original.content)).not.toContain("из 1");
    await click("Разбор документов");
    expect(text()).toContain("Ждём ответ модели");
    await click("Остановить запрос");
    await click("Чат");
    const retry = nodes(chatProps().task?.content).find(node => text(node) === "Повторить разбор")!;
    retry.props.onClick!(); await flush();
    const calls = runtime.analyze.mock.calls;
    expect(calls[0][1]).toBe(calls[1][1]);
    expect(calls[1][1]).toContain(question);
    expect(calls[1][1]).not.toContain("OTHER-MATERIAL");
    expect(calls[0][3]).not.toBe(calls[1][3]);
    original.onCancel!();
    first.resolve({ text: "Старый ответ", model: "qa-model" });
    await flush();
    expect(chatProps().taskBusy).toBe(true);
    expect(runtime.cancel).toHaveBeenCalledTimes(1);
    const jobs = holdPreparations();
    second.resolve({ text: result([procurement]), model: "qa-model" });
    await flush();
    expect(text(chatProps().task?.content)).toContain("Подготавливаем результат");
    expect(text(chatProps().task?.content)).not.toContain("Ждём ответ модели");
    jobs[0].onmessage!({ data: runResponsePreparation(jobs[0].request) });
    await flush();
    expect(chatProps().taskBusy).toBe(false);
    expect(text(chatProps().task?.content)).toContain("Проверка и распределение");
    expect(text(chatProps().task?.content)).not.toContain("Повторить разбор");
    retry.props.onClick!(); await flush();
    expect(runtime.analyze).toHaveBeenCalledTimes(2);
  });
  it("invalidates retry after an edit and never sends changed sources from a stale chat button", async () => {
    await requestChat();
    runtime.analyze.mockRejectedValueOnce(new Error("Нет связи с моделью"));
    chatProps().onPrepareDraft("thread-1", "procurement", "Закупка ламп", [], ["Закупка ламп"]);
    await flush();
    expect(text(chatProps().task?.content)).toContain("Нет связи с моделью");
    const retry = nodes(chatProps().task?.content).find(node => text(node) === "Повторить разбор")!;
    await click("Разбор документов");
    await editLabeled("Текст источника Ваши сообщения", "Другой текст");
    await click("Чат");
    expect(text(chatProps().task?.content)).not.toContain("Повторить разбор");
    retry.props.onClick!(); await flush();
    expect(runtime.analyze).toHaveBeenCalledTimes(1);
  });
  it("a delayed dismissal only belongs to the original chat and never clears another result", async () => {
    await requestChat();
    const first = "Закупка расходных материалов для ООО Альфа";
    const second = "Закупка оборудования для ООО Бета";
    runtime.analyze.mockResolvedValueOnce({ text: result([procurement]), model: "qa-model" });
    chatProps().onPrepareDraft("thread-1", "procurement", first, [], [first]);
    await flush();
    const oldTask = chatProps().task!;
    runtime.analyze.mockResolvedValueOnce({ text: result([{ ...procurement, fields: { ...procurement.fields, name: "Оборудование" } }]), model: "qa-model" });
    chatProps().onPrepareDraft("thread-2", "procurement", second, [], [second]);
    await flush();
    await confirm();
    oldTask.onDismiss?.();
    await flush();
    expect(chatProps().task?.threadId).toBe("thread-2");
    await click("Разбор документов");
    expect(field("name").props.value).toBe("Оборудование");
    expect(labeled("Текст источника Ваши сообщения").props.value).toBe(second);
    await click("Чат");
    chatProps().task?.onDismiss?.();
    await flush();
    await click("Разбор документов");
    expect(chatProps().task).toBeUndefined();
    expect(control("iw-response").props.value).toBe("");
    expect(text()).not.toContain("Ваши сообщения");
  });
  it("opens manual review for large attachments from the dock and sends nothing automatically", async () => {
    const open = await requestChat(true);
    chatProps().onAnalyzeDocuments!([{
      fileName: "Техническое задание.pdf", inputPath: "/private/document.pdf", sha256: "a".repeat(64),
      extractedText: "Текст".repeat(12000), warnings: [], fragments: undefined,
    }], ["Сверь сроки"]);
    await flush();
    expect(open).toHaveBeenCalledOnce();
    render({ ...props, chat: { ...props.chat!, docked: false } });
    await flush();
    expect(taskTools().props.hidden).toBe(false);
    expect(labeled("Отправить источник Техническое задание.pdf · часть 1 из 2").props.checked).toBe(true);
    expect(labeled("Отправить источник Техническое задание.pdf · часть 2 из 2").props.checked).toBe(false);
    expect(labeled("Отправить источник Ваши сообщения").props.checked).toBe(true);
    expect(runtime.analyze).not.toHaveBeenCalled();
  });
});
