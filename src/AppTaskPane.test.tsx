import { GlobalSearch } from "./modules/search/GlobalSearch";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { isScheduledWorkspaceRefresh } from "./lib/workspaceRefresh";
import { Dialog } from "./components/Dialog";
import { Proposals } from "./modules/proposals/Proposals";
import { Settings } from "./modules/settings/Settings";
import { Calculator } from "./modules/calculator/Calculator";
import { ContractsRegistry } from "./modules/contracts/Contracts";
import { StaffRegistry } from "./modules/staff/Staff";
import { CounterpartiesRegistry } from "./modules/contracts/Counterparties";
import { ProcurementRegistry } from "./modules/procurement/Procurement";
import { createProposal as defaultProposal } from "./modules/proposals/defaults";
import { createTaskDocumentSession, reduceTaskDocumentSession, type TaskDocumentOrigin } from "./modules/intelligence/taskDocumentSession";
import { proposalTaskFingerprint, type ProposalTaskSessionChange } from "./modules/proposals/proposalTaskBridge";
import type { IntelligenceHandoff } from "./modules/intelligence/workbenchTypes";
import type { WorkspaceInfo } from "./lib/storage";

// Real App routing/hooks; native IO and child editors are controlled boundaries.
// Receiver lifecycle and data persistence have separate real-component tests.
const runtime = vi.hoisted(() => ({ cursor: 0, changed: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>, workspace: vi.fn(), phase: "connected",
  Workbench: function Workbench() { return null; },
}));
vi.mock("react", async (original) => {
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  return { ...await original<typeof import("react")>(), lazy: () => runtime.Workbench,
    useState: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial }; return [runtime.slots[index].value, (next: unknown) => { const value = typeof next === "function" ? next(runtime.slots[index].value) : next; if (!Object.is(value, runtime.slots[index].value)) { runtime.slots[index].value = value; runtime.changed = true; } }]; },
    useRef: (initial: unknown) => { const index = runtime.cursor++; if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } }; return runtime.slots[index].value; },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => { const index = runtime.cursor++, previous = runtime.slots[index]; if (previous && same(previous.deps, deps)) return; runtime.slots[index] = { ...previous, deps }; runtime.effects.push(() => { previous?.cleanup?.(); const cleanup = effect(); runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined; }); },
  };
});
vi.mock("./lib/networkDiagnostics", () => ({ useNetworkAccess: () => ({ phase: runtime.phase }), networkAccessIsPaused: () => runtime.phase !== "connected", startNetworkAccessMonitor: () => () => {}, subscribeNetworkDiagnosticsShortcut: () => () => {}, networkDiagnosticsShortcutLabel: "Test", openNetworkDiagnosticsEvent: "test-network", networkPausedMessage: "offline" }));
vi.mock("./lib/storage", () => ({ getWorkspaceInfo: runtime.workspace, getStartupStatus: vi.fn(), quitApplication: vi.fn(), reportStartupUiVisible: vi.fn(), retryWorkspaceInitialization: vi.fn(), setWorkspaceLocation: vi.fn(), workspaceAccessInvalidatedEvent: "test-invalidated" }));
vi.mock("./lib/sharedWorkspace", () => ({ accessTimerEvent: "test-timers", readAccessTimers: () => ({ refreshSeconds: 0 }) }));
vi.mock("./hooks/useAutomaticBackup", () => ({ useAutomaticBackup: () => {} }));
vi.mock("./hooks/useViewState", () => ({ setViewStateWorkspace: () => {} }));
vi.mock("./lib/activity", () => ({ clearActivities: () => {} }));
vi.mock("./lib/files", () => ({ chooseDirectory: vi.fn() }));
vi.mock("./lib/workspaceAccess", () => ({ ReadOnlyWorkspaceBoundary: () => null, WorkspaceAccessProvider: () => null }));
vi.mock("./modules/proposals/Proposals", () => ({ Proposals: () => null }));
vi.mock("./modules/settings/Settings", () => ({ Settings: () => null, About: () => null }));
vi.mock("./modules/calculator/Calculator", () => ({ Calculator: () => null }));
vi.mock("./modules/contracts/Contracts", () => ({ ContractsRegistry: () => null }));
vi.mock("./modules/contracts/Counterparties", () => ({ CounterpartiesRegistry: () => null }));
vi.mock("./modules/staff/Staff", () => ({ StaffRegistry: () => null }));
vi.mock("./modules/procurement/Procurement", () => ({ ProcurementRegistry: () => null }));
vi.mock("./modules/scanner/Scanner", () => ({ Scanner: () => null }));
vi.mock("./modules/archive/Archive", () => ({ Archive: () => null }));
vi.mock("./modules/dashboard/Dashboard", () => ({ Dashboard: () => null }));
vi.mock("./modules/tender-calendar/TenderCalendar", () => ({ TenderCalendar: () => null }));
vi.mock("./modules/search/GlobalSearch", () => ({ GlobalSearch: () => null }));
vi.mock("./modules/status/StatusCenter", () => ({ StatusCenter: () => null }));
vi.mock("./modules/status/StatusIndicator", () => ({ StatusIndicator: () => null }));
vi.mock("./modules/settings/NetworkDiagnosticsPanel", () => ({ NetworkDiagnosticsPanel: () => null, NetworkOfflineNotice: () => null }));
vi.mock("./components/AdministrationNotice", () => ({ AdministrationNotice: () => null }));

type Props = Record<string, unknown> & { children?: ReactNode; hidden?: boolean; onClick?: () => void };
let tree: ReactNode;
const workspace = (root = "/test/ProductData"): WorkspaceInfo => ({ root, portable: false, configured: true, writable: true, editor: true, editorBusy: true, accessControlled: false, accessMessage: "test", schemaVersion: 3, freeSpaceBytes: 100000 });
function render() { runtime.cursor = 0; runtime.changed = false; tree = App(); for (const effect of runtime.effects.splice(0)) effect(); }
async function flush() { for (let index = 0; index < 35; index++) { await Promise.resolve(); if (runtime.changed) render(); } }
function nodes(node: ReactNode = tree): ReactElement<Props>[] { if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null)); if (!isValidElement<Props>(node)) return []; return [node, ...nodes(node.props.children ?? null)]; }
function text(node: ReactNode): string { if (Array.isArray(node)) return node.map(text).join(""); if (isValidElement<Props>(node)) return text(node.props.children); return typeof node === "string" || typeof node === "number" ? String(node) : ""; }
function child<T>(component: unknown): ReactElement<NonNullable<T>> { const found = nodes().find((node) => node.type === component); if (!found) throw new Error("Missing component"); return found as unknown as ReactElement<NonNullable<T>>; }
const workbench = () => child<Parameters<typeof import("./modules/intelligence/IntelligenceWorkbench").IntelligenceWorkbench>[0]>(runtime.Workbench);
const proposal = () => child<Parameters<typeof Proposals>[0]>(Proposals);
const pageTitles = () => nodes().filter((node) => node.type === "h1").map((node) => text(node.props.children));
function pageSubtitle() { const heading = nodes().find((node) => node.props.className === "topbar-heading"); return nodes(heading).filter((node) => node.type === "p").map((node) => text(node.props.children)); }
async function openHelp(title: string) {
  const button = nodes().find((node) => node.type === "button" && node.props["aria-label"] === `Открыть справку: ${title}`);
  expect(button).toBeDefined();
  (button!.props.onClick! as (event: { currentTarget: { focus: () => void } }) => void)({ currentTarget: { focus: vi.fn() } }); await flush();
  return child<Parameters<typeof Dialog>[0]>(Dialog);
}
function wrapper(component: unknown) { return nodes().find((node) => Array.isArray(node.props.children) ? node.props.children.some((value) => isValidElement(value) && value.type === component) : isValidElement(node.props.children) && node.props.children.type === component)!; }
async function navigate(label: string) { const node = nodes().find((entry) => entry.type === "button" && text(entry.props.children) === label); if (!node?.props.onClick) throw new Error(`Missing navigation ${label}`); node.props.onClick(); await flush(); }
function handoff(resultId = "resultA", root = "/test/ProductData"): Extract<IntelligenceHandoff, { destination: "proposals" }> {
  const taskOrigin: TaskDocumentOrigin = { taskId: "taskA", resultId, workspaceRoot: root, sourceSnapshotKey: `sha256:${"a".repeat(64)}`, baseResultRevision: 1 };
  return { id: `handoff-${resultId}`, workspaceRoot: root, provenance: "test", destination: "proposals", taskOrigin, data: defaultProposal() };
}
function accepted(request: ReturnType<typeof handoff>): ProposalTaskSessionChange {
  const origin = request.taskOrigin!; let session = createTaskDocumentSession(origin, proposalTaskFingerprint(request.data));
  const attempt = { origin, workspaceRoot: origin.workspaceRoot, attempt: 1, snapshot: session.current };
  session = reduceTaskDocumentSession(session, { type: "queued", operation: "open", ...attempt });
  session = reduceTaskDocumentSession(session, { type: "accepted", ...attempt });
  return { session, data: request.data, writeId: "writeA" };
}

beforeEach(() => {
  runtime.slots = []; runtime.effects = []; runtime.phase = "connected"; runtime.workspace.mockResolvedValue(workspace());
  const storage = new Map([["sbk-tools:last-tool", "intelligence"]]);
  const events = new EventTarget();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("window", { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events), setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {} });
  vi.stubGlobal("document", { querySelector: () => null });
});
afterEach(() => { for (const slot of runtime.slots) slot.cleanup?.(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Workspace navigation", () => {
  it("keeps the bid workflow, directories and contract controls together in the sidebar and chat", async () => {
    render(); await flush();
    const sidebar = () => nodes().find((node) => node.type === "aside")!;
    const items = (group: ReactNode) => nodes(group).filter((node) => node.type === "button");
    const groups = nodes(sidebar()).filter((node) => node.props.role === "group");
    expect(groups.map((group) => [group.props["aria-label"], items(group).map((button) => text(button))])).toEqual([
      ["Обзор", ["Главная", "ИИ-помощник"]],
      ["Подготовка заявки", ["Закупки", "Калькулятор", "Коммерческие предложения", "Сканер документов"]],
      ["Справочники", ["Контрагенты", "Кадры"]],
      ["Исполнение", ["Реестр договоров", "Контроль оплат"]],
    ]);
    const service = nodes(sidebar()).find((node) => node.props.className === "settings-nav")!;
    expect(items(service).map((button) => text(button))).toEqual(["Центр состояния", "Архив", "Настройки", "О программе"]);
    const tools = [...groups, service].flatMap(items);
    for (const button of tools) {
      expect(button.props.title).toBe(text(button));
      expect(button.props["aria-label"]).toBe(text(button));
    }
    const names = tools.map((button) => text(button));
    expect(new Set(names).size).toBe(14);
    expect(workbench().props.chat?.tools.map(({ label }) => label)).toEqual(names.filter((label) => label !== "ИИ-помощник"));
    items(sidebar()).find((button) => button.props["aria-label"] === "Свернуть навигацию")!.props.onClick!();
    await flush();
    await navigate("Реестр договоров");
    expect(items(sidebar()).filter((button) => button.props["aria-current"] === "page").map((button) => button.props.title)).toEqual(["Реестр договоров"]);
    expect(localStorage.getItem("sbk-tools:sidebar-collapsed")).toBe("true");
  });
});

describe("App settings navigation", () => {
  it.each(["devices", "settings:devices"])("restores %s inside settings with its own help and no separate sidebar button", async (saved) => {
    localStorage.setItem("sbk-tools:last-tool", saved);
    render(); await flush();
    const settings = () => child<Parameters<typeof Settings>[0]>(Settings);
    expect(pageTitles()).toEqual(["Настройки"]);
    expect(settings().props.section).toBe("devices");
    const sidebar = nodes().find((node) => node.type === "aside")!;
    expect(text(sidebar)).not.toContain("Мои устройства");
    expect(nodes(sidebar).find((node) => node.props["aria-current"] === "page")?.props["aria-label"]).toBe("Настройки");
    const help = await openHelp("Настройки");
    expect(text(help.props.children)).toContain("RustDesk");
    expect(text(help.props.children)).toContain("EnotDesk");
    expect(text(help.props.children)).toContain("Совместная работа");
    expect(text(help.props.children)).not.toMatch(/MeshCentral|(?:СБК|SBK)\s*Remote/i);
    help.props.onClose(); await flush();
    settings().props.onSectionChange!("backups"); await flush();
    expect(localStorage.getItem("sbk-tools:last-tool")).toBe("settings");
    settings().props.onSectionChange!("devices"); await flush();
    expect(localStorage.getItem("sbk-tools:last-tool")).toBe("settings:devices");
    await navigate("Главная"); await navigate("Настройки");
    expect(settings().props.section).toBe("workspace");
  });
});

describe("App task document routing", () => {
  beforeEach(async () => { render(); await flush(); });

  it("uses scheduled ticks for lists without duplicating the running access monitor", async () => {
    const ticks: Array<() => void> = [];
    const timer = vi.spyOn(window, "setInterval").mockImplementation((callback, ms) => {
      if (ms === 15_000 && typeof callback === "function") ticks.push(() => callback());
      return 1;
    });
    const events: boolean[] = [];
    window.addEventListener("sbk-workspace-refresh", event => events.push(isScheduledWorkspaceRefresh(event)));
    window.dispatchEvent(new CustomEvent("test-timers", { detail: { refreshSeconds: 15 } })); await flush();
    expect(ticks).toHaveLength(1);
    runtime.workspace.mockClear();
    ticks[0](); await flush();
    expect(events).toEqual([true]);
    expect(runtime.workspace).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("focus")); await flush();
    window.dispatchEvent(new Event("sbk-workspace-refresh")); await flush();
    expect(events).toEqual([true, false]);
    expect(runtime.workspace).toHaveBeenCalledTimes(2);
    timer.mockRestore();
  });

  it("opens an origin-bound proposal inside AI, with one stable receiver and no invented acceptance", async () => {
    expect(pageTitles()).toEqual(["ИИ-помощник"]);
    const initialWorkbench = workbench(); const request = handoff(); initialWorkbench.props.onTransfer(request); await flush();
    expect(pageTitles()).toEqual(["Коммерческое предложение"]); expect(pageSubtitle()).toEqual(["Документ текущей задачи"]);
    expect(nodes().find((node) => node.type === "main")?.props.className).toBe("workspace is-task-document");
    expect(nodes().some((node) => node.type === "button" && text(node.props.children) === "ИИ-помощник")).toBe(true);
    expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(1);
    expect(proposal().props.handoff?.taskOrigin).toEqual(request.taskOrigin);
    expect(proposal().props.presentation).toBe("ai-task"); expect(proposal().props.active).toBe(true);
    expect(workbench().key).toBe(initialWorkbench.key); expect(workbench().props.active).toBe(false);
    expect(workbench().props.taskDocumentSessions).toEqual([]);
    expect(text(tree)).toContain("Открываем выбранный результат задачи");
    const receiverKey = wrapper(Proposals).key;
    proposal().props.onHandoffConsumed!(); await flush();
    expect(workbench().props.taskDocumentSessions).toEqual([]);
    proposal().props.onTaskSessionChange!(accepted(request)); await flush();
    expect(text(tree)).not.toContain("Открываем выбранный результат задачи");
    expect(workbench().props.taskDocumentSessions).toHaveLength(1);
    proposal().props.onReturnToTask!(); await flush();
    expect(pageTitles()).toEqual(["ИИ-помощник"]); expect(pageSubtitle()).toEqual(["Документы, анализ и подготовка карточек для всех разделов"]);
    expect(nodes().find((node) => node.type === "main")?.props.className).toBe("workspace");
    expect(workbench().props.active).toBe(true); expect(proposal().props.active).toBe(false);
    expect(wrapper(Proposals).key).toBe(receiverKey); expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(1);
    expect(wrapper(Proposals).props.hidden).toBe(true);
  });

  it("keeps task session projections while visiting other tools and reuses the same receiver", async () => {
    const request = handoff(); workbench().props.onTransfer(request); await flush();
    proposal().props.onTaskSessionChange!(accepted(request)); await flush(); const receiverKey = wrapper(Proposals).key;
    await navigate("Кадры"); expect(proposal().props.active).toBe(false); expect(pageTitles()).toEqual(["Кадры"]);
    await navigate("ИИ-помощник"); expect(proposal().props.presentation).toBe("ai-task"); expect(proposal().props.active).toBe(true);
    expect(pageTitles()).toEqual(["Коммерческое предложение"]); expect(pageSubtitle()).toEqual(["Документ текущей задачи"]);
    expect(wrapper(Proposals).key).toBe(receiverKey); expect(workbench().props.taskDocumentSessions).toHaveLength(1);
    proposal().props.onReturnToTask!(); await flush(); workbench().props.onTransfer(request); await flush();
    expect(pageTitles()).toEqual(["Коммерческое предложение"]);
    expect(wrapper(Proposals).key).toBe(receiverKey); expect(text(tree)).not.toContain("Открываем выбранный результат задачи");
  });

  it("uses the visible document context for help and restores workbench help after returning", async () => {
    const initial = await openHelp("ИИ-помощник");
    expect(initial.props.title).toBe("Справка: ИИ-помощник"); expect(text(initial.props.children)).toContain("Добавьте материал и задачу");
    initial.props.onClose(); await flush();
    const request = handoff(); workbench().props.onTransfer(request); await flush();
    const documentHelp = await openHelp("Коммерческое предложение");
    expect(documentHelp.props.title).toBe("Справка: Коммерческое предложение");
    expect(text(documentHelp.props.children)).toContain("Создавайте предложение по шагам");
    expect(text(documentHelp.props.children)).not.toContain("Добавьте материал и задачу");
    expect(workbench().props.taskDocumentSessions).toEqual([]); expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(1);
    documentHelp.props.onClose(); await flush(); proposal().props.onTaskSessionChange!(accepted(request)); await flush();
    proposal().props.onReturnToTask!(); await flush();
    const returned = await openHelp("ИИ-помощник");
    expect(returned.props.title).toBe("Справка: ИИ-помощник"); expect(text(returned.props.children)).toContain("Добавьте материал и задачу");
    expect(text(returned.props.children)).not.toContain("Создавайте предложение по шагам");
  });

  it("keeps the proposal heading while B is pending without replacing or acknowledging owned A", async () => {
    const first = handoff(); first.data.title = "Принятый документ A"; workbench().props.onTransfer(first); await flush();
    const owned = accepted(first); proposal().props.onTaskSessionChange!(owned); await flush(); const receiverKey = wrapper(Proposals).key;
    const next = handoff("resultB"); next.data.title = "Ещё не принятый документ B"; workbench().props.onTransfer(next); await flush();
    expect(pageTitles()).toEqual(["Коммерческое предложение"]); expect(pageSubtitle()).toEqual(["Документ текущей задачи"]);
    expect(workbench().props.taskDocumentSessions).toEqual([owned.session]); expect(proposal().props.handoff?.id).toBe(next.id);
    expect(wrapper(Proposals).key).toBe(receiverKey); expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(1);
    expect(text(tree)).toContain("Открываем выбранный результат задачи");
    proposal().props.onHandoffConsumed!(); await flush(); expect(workbench().props.taskDocumentSessions).toEqual([owned.session]);
  });

  it("does not let consumed A clear a later B handoff", async () => {
    workbench().props.onTransfer(handoff()); await flush(); const consumedA = proposal().props.onHandoffConsumed!;
    workbench().props.onTransfer(handoff("resultB")); await flush(); consumedA(); await flush();
    expect(proposal().props.handoff?.id).toBe("handoff-resultB");
  });

  it("publishes local invalidation immediately without a native metadata call or new authority", async () => {
    const request = handoff(); workbench().props.onTransfer(request); await flush();
    const opened = accepted(request); proposal().props.onTaskSessionChange!(opened); await flush();
    const metadataCalls = runtime.workspace.mock.calls.length;
    const data = { ...request.data, title: "Локальная правка" };
    const session = reduceTaskDocumentSession(opened.session, { type: "changed", origin: opened.session.origin, workspaceRoot: request.workspaceRoot, previous: opened.session.current, next: { revision: 2, fingerprint: proposalTaskFingerprint(data) } });
    proposal().props.onTaskLocalChange!({ ...opened, session, data }); await flush();
    const current = workbench().props.taskDocumentSessions![0];
    expect(current.current.revision).toBe(2); expect(current.accepted).toEqual(opened.session.accepted);
    expect(current.saved).toBeUndefined(); expect(current.exports).toEqual({});
    expect(runtime.workspace.mock.calls).toHaveLength(metadataCalls);
  });

  it.each([
    ["contracts", ContractsRegistry], ["staff", StaffRegistry],
    ["counterparties", CounterpartiesRegistry], ["procurement", ProcurementRegistry],
  ] as const)("preserves the existing %s receiver route", async (destination, component) => {
    // App routes an opaque DTO; the destination's component tests validate it.
    const request = { ...handoff(), destination, taskOrigin: undefined } as unknown as IntelligenceHandoff;
    workbench().props.onTransfer(request); await flush();
    expect(child<{ intelligenceHandoff: IntelligenceHandoff }>(component).props.intelligenceHandoff).toBe(request);
    expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(0);
    expect(workbench().props.active).toBe(false);
  });

  it("does not route a handoff when edit access was revoked", async () => {
    await navigate("Настройки"); child<Parameters<typeof Settings>[0]>(Settings).props.onWorkspaceChange({ ...workspace(), editor: false }); await flush();
    expect(() => workbench().props.onTransfer(handoff())).toThrow(/режим редактора/);
    expect(nodes().filter((node) => node.type === Proposals)).toHaveLength(0);
  });

  it.each(["focus", "sbk-workspace-refresh"])("ignores a delayed %s response after the editor has signed out", async (event) => {
    await navigate("Настройки");
    const settings = () => child<Parameters<typeof Settings>[0]>(Settings).props;
    let reply!: (value: WorkspaceInfo) => void;
    runtime.workspace.mockImplementationOnce(() => new Promise<WorkspaceInfo>((resolve) => { reply = resolve; }));
    window.dispatchEvent(new Event(event));
    settings().onWorkspaceChange({ ...workspace(), editor: false, editorBusy: false });
    await flush();
    reply(workspace());
    await flush();
    expect(settings().workspace.editor).toBe(false);
    expect(() => workbench().props.onTransfer(handoff())).toThrow(/режим редактора/);
  });

  it("blocks writes immediately on a refused mutation and preserves the mounted tool on a failed status probe", async () => {
    await navigate("Настройки");
    const settings = () => child<Parameters<typeof Settings>[0]>(Settings).props;
    let fail!: (cause: Error) => void;
    runtime.workspace.mockImplementationOnce(() => new Promise<WorkspaceInfo>((_, reject) => { fail = reject; }));
    window.dispatchEvent(new Event("test-invalidated"));
    await flush();
    expect(settings().workspace.editor).toBe(false);
    fail(new Error("synthetic read failure"));
    await flush();
    expect(settings().workspace.editor).toBe(false);
    expect(settings().workspace.root).toBe(workspace().root);
    expect(settings().workspace.editorStateMessage).toContain("только просмотр");
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(settings().workspace.editor).toBe(true);
  });

  it("keeps legacy calculator and origin-less proposal routes in the ordinary registry", async () => {
    const request = handoff(); delete request.taskOrigin; workbench().props.onTransfer(request); await flush();
    expect(proposal().props.presentation).toBe("registry"); expect(proposal().props.active).toBe(true);
    await navigate("Калькулятор"); child<Parameters<typeof Calculator>[0]>(Calculator).props.onCreateProposal!(defaultProposal()); await flush();
    expect(proposal().props.presentation).toBe("registry"); expect(proposal().props.handoff?.taskOrigin).toBeUndefined();
  });

  it("rejects wrong-root origins and clears task projections on workspace change", async () => {
    const wrong = handoff(); wrong.taskOrigin = { ...wrong.taskOrigin!, workspaceRoot: "/other/ProductData" };
    expect(() => workbench().props.onTransfer(wrong)).toThrow(/Происхождение/);
    const request = handoff(); workbench().props.onTransfer(request); await flush(); const late = proposal().props.onTaskSessionChange!;
    await navigate("Настройки"); child<Parameters<typeof Settings>[0]>(Settings).props.onWorkspaceChange(workspace("/other/ProductData")); await flush();
    late(accepted(request)); await flush(); await navigate("ИИ-помощник");
    expect(workbench().props.taskDocumentSessions).toEqual([]); expect(proposal().props.active).toBe(false); expect(proposal().props.handoff).toBeUndefined();
  });
});

describe("global search shortcuts", () => {
  function press(patch: Partial<KeyboardEvent> = {}, prevented = false) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      ctrlKey: true, metaKey: false, key: "k", code: "KeyK", ...patch,
    });
    if (prevented) event.preventDefault();
    window.dispatchEvent(event);
    return event;
  }
  it.each([
    { key: "k" }, { key: "л" }, { key: "Л", ctrlKey: false, metaKey: true },
    { key: "л", code: "" }, { key: "K", ctrlKey: false, metaKey: true },
  ])("opens search with Ctrl or Command on either layout %j", async keys => {
    render(); await flush();
    const event = press(keys); await flush();
    expect(event.defaultPrevented).toBe(true);
    expect(nodes().filter(node => node.type === GlobalSearch)).toHaveLength(1);
  });
  it.each([{ altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true },
    { ctrlKey: false }, { key: "я", code: "KeyZ" }])("ignores unrelated input %j", async keys => {
    render(); await flush();
    expect(press(keys).defaultPrevented).toBe(false); await flush();
    expect(nodes().some(node => node.type === GlobalSearch)).toBe(false);
  });
  it("respects earlier handlers and dialogs", async () => {
    render(); await flush();
    press({}, true); await flush();
    expect(nodes().some(node => node.type === GlobalSearch)).toBe(false);
    vi.stubGlobal("document", { querySelector: () => ({}) });
    expect(press().defaultPrevented).toBe(false); await flush();
    expect(nodes().some(node => node.type === GlobalSearch)).toBe(false);
  });
});
