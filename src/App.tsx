import { lazy, Suspense, useEffect, useRef, useState } from "react";
import "./App.css";
import { CollaborationProvider, SessionStrip } from "./modules/collaboration/Collaboration";
import { Dialog } from "./components/Dialog";
import { NetworkDiagnosticsPanel, NetworkOfflineNotice } from "./modules/settings/NetworkDiagnosticsPanel";
import { networkAccessIsPaused, networkDiagnosticsShortcutLabel, networkPausedMessage, openNetworkDiagnosticsEvent, startNetworkAccessMonitor, subscribeNetworkDiagnosticsShortcut, useNetworkAccess } from "./lib/networkDiagnostics";
import { AdministrationNotice } from "./components/AdministrationNotice";
import { ToolIcon } from "./components/ToolIcon";
import { ChatToolContext, type ChatScan } from "./modules/intelligence/chatToolBridge";
import { GlobalSearch } from "./modules/search/GlobalSearch";
import { StatusCenter } from "./modules/status/StatusCenter";
import { StatusIndicator } from "./modules/status/StatusIndicator";
import { Proposals, type ProposalHandoff } from "./modules/proposals/Proposals";
import type { ProposalTaskSessionChange } from "./modules/proposals/proposalTaskBridge";
import { createTaskPaneState, projectTaskPaneState, reduceTaskPaneState } from "./modules/intelligence/taskPaneState";
import { createTaskDocumentOrigin, isTaskDocumentOrigin } from "./modules/intelligence/taskDocumentSession";
import type { IntelligenceHandoff } from "./modules/intelligence/workbenchTypes";
import type { ProposalData } from "./modules/proposals/types";
import { serviceTools, toolGroups, toolOrder, type ToolId } from "./lib/toolNavigation";
import { clearActivities } from "./lib/activity";
import { setViewStateWorkspace } from "./hooks/useViewState";
import { isScheduledWorkspaceRefresh, scheduledWorkspaceRefresh } from "./lib/workspaceRefresh";
import { useAutomaticBackup } from "./hooks/useAutomaticBackup";
import { editorStatus, unavailableWorkspaceInfo } from "./lib/editorStatus";
import { Archive } from "./modules/archive/Archive";
import { Calculator } from "./modules/calculator/Calculator";
import { ContractsRegistry } from "./modules/contracts/Contracts";
import { CounterpartiesRegistry } from "./modules/contracts/Counterparties";
import { Scanner } from "./modules/scanner/Scanner";
import { IntelligenceOcrRouter, type IntelligenceOcrRequest, type IntelligenceOcrReturn } from "./modules/scanner/intelligenceOcrBridge";
import { About, Settings, type SettingsSection } from "./modules/settings/Settings";
import { StaffRegistry } from "./modules/staff/Staff";
import { Dashboard } from "./modules/dashboard/Dashboard";
import { LayoutButton } from "./modules/dashboard/LayoutButton";
import { readDashboardLayout } from "./modules/dashboard/layout";
import { ProcurementRegistry } from "./modules/procurement/Procurement";
import { TenderCalendar } from "./modules/tender-calendar/TenderCalendar";
import { chooseDirectory } from "./lib/files";
import {
  getStartupStatus,
  getWorkspaceInfo,
  quitApplication,
  reportStartupUiVisible,
  retryWorkspaceInitialization,
  setWorkspaceLocation,
  workspaceAccessInvalidatedEvent,
  type StartupStatus,
  type WorkspaceInfo,
} from "./lib/storage";
import {
  accessTimerEvent,
  readAccessTimers,
  type AccessTimers,
} from "./lib/sharedWorkspace";
import {
  ReadOnlyWorkspaceBoundary,
  WorkspaceAccessProvider,
} from "./lib/workspaceAccess";

const Payments = lazy(async () => ({default:(await import("./modules/payments/Payments")).Payments}));
const IntelligenceWorkbench = lazy(async () => ({ default: (await import("./modules/intelligence/IntelligenceWorkbench")).IntelligenceWorkbench }));

const installedFastStart =
  import.meta.env.VITE_SBK_INSTALLED_FAST_START === "true";

const toolTitles: Record<ToolId, [string, string]> = {
  dashboard: ["Главная", "Сроки, риски и готовность рабочих данных"],
  procurement: [
    "Закупки",
    "Требования, расчёты, команда, документы и переторжка",
  ],
  calculator: [
    "Калькулятор",
    "Цена, дополнительные расходы, прибыль и сценарии",
  ],
  scanner: [
    "Сканер документов",
    "Обработка, объединение и конвертация файлов",
  ],
  payments: ["Контроль оплат","Этапы, приёмка и поступления по договорам"],
  contracts: [
    "Реестр договоров",
    "Исполнение, оплаты и акты по договорам",
  ],
  counterparties: [
    "Контрагенты",
    "Быстрый поиск компаний и лиц, принимающих решения",
  ],
  staff: ["Кадры", "Люди, основания сотрудничества и подтверждающие документы"],
  proposals: ["Коммерческие предложения", "Состав, стоимость, условия и клиентские документы"],
  intelligence: ["ИИ-помощник", "Документы, анализ и подготовка карточек для всех разделов"],
  status: ["Центр состояния", "Рабочая папка, редактор, резервные копии и операции"],
  archive: ["Архив", "Восстановление и окончательное удаление записей"],
  settings: ["Настройки", "Рабочая папка, устройства, интерфейс и резервные копии"],
  about: ["О программе", "Версия, приватность и лицензии компонентов"],
};

const chatTools = toolOrder
  .filter((id) => id !== "intelligence")
  .map((id) => ({ id, label: toolTitles[id][0] }));

const helpText: Record<ToolId | "devices", string> = {
  dashboard:
    "Нажмите «Настроить» в верхней панели. Включите нужные блоки, раскройте название блока для выбора карточек. Меняйте порядок перетаскиванием или стрелками и нажмите «Сохранить». Настройки остаются в вашем профиле на этом компьютере.",
  procurement:
    "Карточка закупки хранит только явно добавленные снимки расчётов, опыта и команды. Исходные реестры автоматически не связываются.",
  calculator:
    "Введите себестоимость и выберите режим расчёта. Дополнительные расходы можно задавать суммой или процентом от выбранной базы. Косвенные расходы считаются от положительной прибыли до их вычета. Выберите график и нажмите «В PDF», чтобы сохранить его с данными.",
  scanner:
    "Выберите документ и пресет, сохраните новый PDF. Исходный файл останется без изменений. Для печати нажмите «Печать» у готового файла и выберите принтер.",
  payments: "Задайте дату и период. Нажмите на показатель, чтобы открыть его состав. Сводку и выбранный график можно сохранить в PDF. Сначала сверьте старые суммы. Платёж без договора остаётся в очереди «На сверку».",
  contracts:
    "Стадия исполнения, состояние оплаты и состояние актов — независимые поля. Двойной щелчок по строке открывает карточку.",
  counterparties:
    "Отдельный справочник внутренних компаний и внешних контрагентов. Поиск работает по реквизитам, контактам, ФИО и должностям лиц, принимающих решения.",
  staff:
    "Основание сотрудничества хранится отдельно от должности и статуса. Дипломы, сертификаты и договоры добавляются повторяемыми записями.",
  archive:
    "Архивные расчёты, договоры и кадровые карточки можно восстановить. Окончательное удаление также удаляет историю и связанные файлы.",
  proposals: "Создавайте предложение по шагам. Данные сторон и цены сохраняются снимком; изменения справочника не меняют готовое КП. Внутренние заметки не включаются в клиентский документ.",
  intelligence: "Добавьте материал и задачу, выберите подключение к модели. Проверьте ответ, отметьте нужные поля и откройте новую карточку в нужном разделе. Карточка сохраняется обычной кнопкой после проверки. Ключ подключения хранится только до закрытия программы.",
  devices: "Для разовой помощи через EnotDesk укажите адрес сервера и подтвердите подключение на Windows. Для RustDesk на Windows выберите RustDesk.exe. На Mac настройте сервер и сохраните ID компьютера. Закрытие СБК не завершает работу внешнего приложения RustDesk. Для обсуждения карточек и задач откройте «Совместная работа». Выберите общую папку или подключение через интернет, создайте сеанс и передайте приглашение коллеге лично.",
  status: "Центр состояния только читает сведения. Он не перехватывает редактора и не снимает блокировки. Состояние сетевой папки проверяется отдельно от наличия резервной копии.",
  settings:
    "Резервная копия включает базы и вложения. Перед восстановлением приложение автоматически создаёт страховочную копию текущих данных.",
  about:
    "Основные инструменты работают локально. Передача результатов между разделами выполняется по вашему выбору. ИИ получает только материал, который вы явно отправили выбранному подключению.",
};

function App() {
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  // A slow reply from the share must not re-enable editing after a newer
  // access check, a failed write or a confirmed mode change.
  const accessRevision = useRef(0);
  const acceptSettingsAccess = (next: WorkspaceInfo) => {
    if (networkAccessIsPaused()) return;
    accessRevision.current++;
    setWorkspace(next);
  };
  const network = useNetworkAccess();
  const networkPaused = network.phase !== "connected";
  const [showNetworkDiagnostics, setShowNetworkDiagnostics] = useState(false);
  useEffect(startNetworkAccessMonitor, []);
  useEffect(() => {
    const open = () => setShowNetworkDiagnostics(true);
    window.addEventListener(openNetworkDiagnosticsEvent, open);
    const removeShortcut = subscribeNetworkDiagnosticsShortcut(window, open);
    return () => { window.removeEventListener(openNetworkDiagnosticsEvent, open); removeShortcut(); };
  }, []);
  useEffect(() => {
    if (!networkPaused) return;
    accessRevision.current++;
    setWorkspace((value) => value ? { ...value, editor: false, writable: false, accessMessage: networkPausedMessage } : value);
  }, [networkPaused]);
  const [startup, setStartup] = useState<StartupStatus>({
    stage: "Запускаем СБК Инструменты",
    stageIndex: 0,
    ready: false,
    failed: false,
    needsWorkspace: false,
  });
  const [workspaceError, setWorkspaceError] = useState("");
  const [workspaceReady, setWorkspaceReady] = useState("");
  const accessMonitorActive = useRef(false);
  const [accessTimers, setAccessTimers] =
    useState<AccessTimers>(readAccessTimers);
  useEffect(() => {
    if (installedFastStart) void reportStartupUiVisible();
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const refreshWorkspace = (event?: Event) => {
      // Once started, the access monitor already checks this folder every
      // three seconds. A slow list refresh must not enqueue another check.
      if (accessMonitorActive.current && isScheduledWorkspaceRefresh(event)) return;
      window.clearTimeout(timer);
      if (networkAccessIsPaused()) return;
      const request = ++accessRevision.current;
      const current = () => !stopped && !networkAccessIsPaused() && request === accessRevision.current;
      if (event?.type === workspaceAccessInvalidatedEvent) {
        setWorkspace((value) => value ? unavailableWorkspaceInfo(value) : value);
      }
      const failed = (reason: unknown) => {
        if (!current()) return;
        setWorkspace((value) => value ? unavailableWorkspaceInfo(value) : value);
        setWorkspaceError(String(reason));
        if (installedFastStart && !accessMonitorActive.current)
          timer = window.setTimeout(refreshWorkspace, 500);
      };
      if (!installedFastStart) {
        void getWorkspaceInfo()
          .then((value) => {
            if (current()) { setWorkspace(value); setWorkspaceError(""); }
          })
          .catch(failed);
        return;
      }
      void getStartupStatus()
        .then(async (status) => {
          if (!current()) return;
          setStartup(status);
          if (status.ready) {
            const value = await getWorkspaceInfo();
            if (!current()) return;
            setWorkspace(value);
            setWorkspaceError("");
            return;
          }
          setWorkspace(null);
          if (!status.failed)
            timer = window.setTimeout(refreshWorkspace, 140);
        })
        .catch(failed);
    };
    refreshWorkspace();
    window.addEventListener("sbk-workspace-refresh", refreshWorkspace);
    window.addEventListener(workspaceAccessInvalidatedEvent, refreshWorkspace);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("sbk-workspace-refresh", refreshWorkspace);
      window.removeEventListener(
        workspaceAccessInvalidatedEvent,
        refreshWorkspace,
      );
    };
  }, []);
  useEffect(() => {
    if (workspace?.root) setAccessTimers(readAccessTimers(workspace.root));
  }, [workspace?.root]);
  useEffect(() => {
    if (!workspace?.root || networkPaused) return;
    let stopped = false;
    let running = false;
    const refreshAccess = async () => {
      if (running || networkAccessIsPaused()) return;
      running = true;
      const request = ++accessRevision.current;
      const current = () => !stopped && !networkAccessIsPaused() && request === accessRevision.current;
      try {
        const next = await getWorkspaceInfo();
        if (current()) {
          setWorkspace(next);
          setWorkspaceError("");
        }
      } catch {
        if (current()) setWorkspace((value) => value ? unavailableWorkspaceInfo(value) : value);
      } finally {
        running = false;
      }
    };
    accessMonitorActive.current = true;
    const timer = window.setInterval(() => void refreshAccess(), 3000);
    window.addEventListener("focus", refreshAccess);
    return () => {
      stopped = true;
      accessMonitorActive.current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshAccess);
    };
  }, [workspace?.root, networkPaused]);
  useEffect(() => {
    if (workspace) window.dispatchEvent(new CustomEvent("sbk-workspace-access-status", { detail: workspace }));
  }, [workspace]);
  useEffect(() => {
    const update = (event: Event) =>
      setAccessTimers(
        (event as CustomEvent<AccessTimers>).detail || readAccessTimers(),
      );
    window.addEventListener(accessTimerEvent, update);
    return () => window.removeEventListener(accessTimerEvent, update);
  }, []);
  useEffect(() => {
    if (accessTimers.refreshSeconds <= 0 || networkPaused) return;
    const timer = window.setInterval(
      () => window.dispatchEvent(scheduledWorkspaceRefresh()),
      accessTimers.refreshSeconds * 1000,
    );
    return () => window.clearInterval(timer);
  }, [accessTimers.refreshSeconds, networkPaused]);
  useAutomaticBackup(workspace, setWorkspace);
  const chooseFirstWorkspace = async () => {
    const selected = await chooseDirectory(
      "Выберите рабочую папку СБК Инструменты",
    );
    if (!selected) return;
    try {
      const root = await setWorkspaceLocation(selected, installedFastStart);
      setWorkspaceError("");
      if (installedFastStart) {
        setStartup({
          stage: "Проверяем рабочую папку",
          stageIndex: 1,
          ready: false,
          failed: false,
          needsWorkspace: false,
        });
        window.dispatchEvent(new Event("sbk-workspace-refresh"));
      } else {
        setWorkspaceReady(root);
      }
    } catch (reason) {
      setWorkspaceError(String(reason));
    }
  };
  const retryStartup = async () => {
    setWorkspaceError("");
    try {
      setStartup(await retryWorkspaceInitialization());
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
    } catch (reason) {
      setWorkspaceError(String(reason));
    }
  };
  const [{ tool: activeTool, section }, setNavigation] = useState<{ tool: ToolId; section?: SettingsSection }>(() => {
    const saved = localStorage.getItem("sbk-tools:last-tool");
    if (saved === "devices" || saved === "settings:devices") return { tool: "settings", section: "devices" };
    return { tool: saved && Object.prototype.hasOwnProperty.call(toolTitles, saved) ? saved as ToolId : "dashboard" };
  });
  const [homeLayout, setHomeLayout] = useState(readDashboardLayout);
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem("sbk-tools:sidebar-collapsed") === "true",
  );
  const [scannerOpened, setScannerOpened] = useState(activeTool === "scanner");
  const [calculatorOpened, setCalculatorOpened] = useState(activeTool === "calculator");
  const [proposalsOpened, setProposalsOpened] = useState(activeTool === "proposals");
  const [intelligenceOpened, setIntelligenceOpened] = useState(activeTool === "intelligence");
  const [chatDocked, setChatDocked] = useState(false);
  const [narrowPane, setNarrowPane] = useState<"chat" | "tool">("tool");
  const [intelligenceHandoff, setIntelligenceHandoff] = useState<IntelligenceHandoff | undefined>();
  const [chatScan, setChatScan] = useState<(ChatScan & { id: string; workspaceRoot: string })>();
  const currentChatScan = !networkPaused && chatScan?.workspaceRoot === workspace?.root ? chatScan : undefined;
  const chatScanId = useRef<string | undefined>(undefined);
  chatScanId.current = currentChatScan?.id;
  useEffect(() => {
    if (chatScan && !currentChatScan) setChatScan(undefined);
  }, [chatScan, currentChatScan]);
  const intelligenceOcrRouter = useRef(new IntelligenceOcrRouter());
  const intelligenceOcrRoot = useRef(workspace?.root || "");
  intelligenceOcrRoot.current = workspace?.root || "";
  intelligenceOcrRouter.current.updateContext(intelligenceOcrRoot.current, networkPaused);
  const [, refreshIntelligenceOcr] = useState(0);
  const intelligenceOcrRequest = intelligenceOcrRouter.current.request;
  const intelligenceOcrReturn = intelligenceOcrRouter.current.result;
  const [proposalHandoff, setProposalHandoff] = useState<ProposalHandoff | undefined>();
  const [taskPane, setTaskPane] = useState(() => createTaskPaneState(workspace?.root || null));
  const taskPaneView = projectTaskPaneState(taskPane);
  const taskDocumentVisible = activeTool === "intelligence" && taskPane.workspaceRoot === workspace?.root && taskPaneView.visibility === "document";
  const intelligenceOnly = activeTool === "intelligence" && !taskDocumentVisible;
  const chatBesideTool = chatDocked && !intelligenceOnly;
  const [showHelp, setShowHelp] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [openRecord, setOpenRecord] = useState<{ tool: ToolId; id: string; field?: "deadline" } | null>(null);
  const toolNavRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = toolNavRef.current;
    const current = nav?.querySelector<HTMLButtonElement>('[aria-current="page"]');
    if (!nav || !current) return;
    const reveal = () => {
      if (nav.scrollHeight <= nav.clientHeight) return;
      const link = current.getBoundingClientRect();
      const bounds = nav.getBoundingClientRect();
      if (link.top < bounds.top || link.bottom > bounds.bottom) {
        current.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [activeTool, collapsed, workspace?.root, workspace?.configured]);
  const contentRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const taskDocumentRef = useRef<HTMLDivElement>(null);
  const previouslyShowingTaskDocument = useRef(false);
  useEffect(() => {
    if (taskDocumentVisible) taskDocumentRef.current?.focus({ preventScroll: true });
    else if (previouslyShowingTaskDocument.current && activeTool === "intelligence") layoutRef.current?.focus({ preventScroll: true });
    previouslyShowingTaskDocument.current = taskDocumentVisible;
  }, [taskDocumentVisible, activeTool]);
  useEffect(() => { setChatDocked(false); setNarrowPane("tool"); setOpenRecord(null); setShowSearch(false); setProposalHandoff(undefined); setIntelligenceHandoff(undefined); setTaskPane((current) => reduceTaskPaneState(current, { type: "workspace-changed", workspaceRoot: workspace?.root || null })); clearActivities(); setViewStateWorkspace(workspace?.root || ""); }, [workspace?.root]);
  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector('[role="dialog"]')) { event.preventDefault(); setShowSearch(true); }
    };
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, []);
  useEffect(() => { contentRef.current?.scrollTo(0, 0); }, [activeTool, section]);
  const recordOpened = () => setOpenRecord(null);
  const selectTool = (tool: ToolId, recordId?: string, field?: "deadline") => {
    if (tool === "scanner") setScannerOpened(true);
    if (tool === "calculator") setCalculatorOpened(true);
    if (tool === "proposals") {
      setProposalsOpened(true);
      setTaskPane((current) => reduceTaskPaneState(current, { type: "return-results" }));
    }
    if (tool === "intelligence") setIntelligenceOpened(true);
    setOpenRecord(recordId ? { tool, id: recordId, field } : null);
    setNavigation({ tool });
    localStorage.setItem("sbk-tools:last-tool", tool);
  };
  const selectSettingsSection = (section: SettingsSection) => {
    setNavigation({ tool: "settings", section });
    localStorage.setItem("sbk-tools:last-tool", section === "devices" ? "settings:devices" : "settings");
  };
  const openChatTool = (id: string) => {
    const target = chatTools.find((tool) => tool.id === id);
    if (!target) return;
    setChatDocked(true);
    setNarrowPane("tool");
    selectTool(target.id);
    layoutRef.current?.focus({ preventScroll: true });
  };
  const openChatScanner = (request: ChatScan) => {
    if (!workspace?.root || intelligenceOcrRoot.current !== workspace.root || networkAccessIsPaused()) {
      throw new Error("Рабочая папка недоступна. Проверьте подключение и повторите.");
    }
    if (chatScanId.current || intelligenceOcrRouter.current.request) {
      throw new Error("В сканере уже есть запрос. Завершите его или отвяжите документ в сканере.");
    }
    if (intelligenceOcrRouter.current.result) throw new Error("Дождитесь загрузки результата в разборе документов.");
    setChatScan({ ...request, workspaceRoot: workspace.root, id: crypto.randomUUID() });
    openChatTool("scanner");
  };
  const returnChatScan = async (result: IntelligenceOcrReturn) => {
    const current = () => currentChatScan && result.id === currentChatScan.id && result.id === chatScanId.current
      && currentChatScan.workspaceRoot === intelligenceOcrRoot.current && !networkAccessIsPaused();
    if (!currentChatScan || !current()) throw new Error("Запрос из чата устарел. Откройте исходный документ заново.");
    await currentChatScan.onReturnFile(currentChatScan.threadId, {
      name: result.outputPath.split(/[\\/]/u).pop() || "Документ.pdf", path: result.outputPath, sha256: result.sha256,
    });
    if (!current()) return;
    setChatScan(undefined);
    selectTool("intelligence");
  };
  const openChatAnalysis = () => {
    setChatDocked(true);
    setNarrowPane("tool");
    setTaskPane((current) => reduceTaskPaneState(current, { type: "return-results" }));
    selectTool("intelligence");
  };
  const updateCollapsed = (value: boolean) => {
    setCollapsed(value);
    localStorage.setItem("sbk-tools:sidebar-collapsed", String(value));
  };
  const [title, subtitle] = taskDocumentVisible
    ? ["Коммерческое предложение", "Документ текущей задачи"]
    : section === "devices"
      ? ["Настройки", "Совместная работа и удалённый доступ"]
      : toolTitles[activeTool];
  const chatLabel = chatBesideTool ? "Свернуть чат" : "Чат с ИИ";
  const currentHelpText = helpText[taskDocumentVisible ? "proposals" : section === "devices" ? "devices" : activeTool];
  const createProposal = (data: ProposalData) => { setProposalHandoff({id:crypto.randomUUID(),data}); selectTool("proposals"); };
  const intelligenceConsumed = () => setIntelligenceHandoff(undefined);
  const transferIntelligence = (handoff: IntelligenceHandoff) => {
    if (!workspace || handoff.workspaceRoot !== workspace.root || !workspace.editor || networkPaused) throw new Error("Для передачи данных подключите рабочую папку и войдите в режим редактора.");
    if (handoff.destination === "proposals" && handoff.taskOrigin) {
      if (!isTaskDocumentOrigin(handoff.taskOrigin) || handoff.taskOrigin.workspaceRoot !== workspace.root) throw new Error("Происхождение документа не совпадает с текущей рабочей папкой. Повторите открытие результата.");
      const taskOrigin = createTaskDocumentOrigin(handoff.taskOrigin);
      setProposalHandoff({ id: handoff.id, data: handoff.data, taskOrigin });
      setTaskPane((current) => reduceTaskPaneState(current, { type: "request", origin: taskOrigin }));
      setProposalsOpened(true);
      selectTool("intelligence");
      return;
    }
    if (handoff.destination === "proposals") setProposalHandoff({ id: handoff.id, data: handoff.data });
    else setIntelligenceHandoff(handoff);
    selectTool(handoff.destination);
  };
  const returnToIntelligenceResults = () => setTaskPane((current) => reduceTaskPaneState(current, { type: "return-results" }));
  // Proposals owns the editable data and observes the backend workspace before
  // issuing this receipt. App holds only a read-only routing/progress snapshot;
  // transport consumption is deliberately not editor/save/export acceptance.
  const proposalTaskChanged = (change: ProposalTaskSessionChange) => {
    if (!workspace || change.session.origin.workspaceRoot !== workspace.root) return;
    setTaskPane((current) => reduceTaskPaneState(current, { type: "receiver-change", workspaceRoot: workspace.root, change }));
  };
  // Local edits can invalidate an older file immediately without a network
  // permission probe. This separate channel cannot create an acceptance,
  // persistence/export receipt, or any new authority in the task controller.
  const proposalTaskLocalChanged = (change: ProposalTaskSessionChange) => {
    if (!workspace || change.session.origin.workspaceRoot !== workspace.root) return;
    setTaskPane((current) => reduceTaskPaneState(current, { type: "local-change", change }));
  };
  const recognizeIntelligenceFile = (request: IntelligenceOcrRequest) => {
    if (intelligenceOcrRoot.current !== workspace?.root) throw new Error("Рабочая папка изменилась. Повторите запрос OCR в окне ИИ.");
    intelligenceOcrRouter.current.updateContext(intelligenceOcrRoot.current, networkAccessIsPaused());
    if (chatScanId.current) throw new Error("Завершите распознавание в сканере или отвяжите документ от чата.");
    intelligenceOcrRouter.current.begin(request);
    refreshIntelligenceOcr((value) => value + 1);
    selectTool("scanner");
  };
  const returnIntelligenceOcr = (result: IntelligenceOcrReturn) => {
    if (intelligenceOcrRoot.current !== workspace?.root) throw new Error("Рабочая папка изменилась. Повторите запрос OCR в окне ИИ.");
    intelligenceOcrRouter.current.updateContext(intelligenceOcrRoot.current, networkAccessIsPaused());
    intelligenceOcrRouter.current.finish(result);
    refreshIntelligenceOcr((value) => value + 1);
    selectTool("intelligence");
  };
  const consumeIntelligenceOcr = () => {
    if (!intelligenceOcrReturn || intelligenceOcrRoot.current !== workspace?.root || intelligenceOcrRouter.current.result?.id !== intelligenceOcrReturn.id) return;
    intelligenceOcrRouter.current.consume();
    refreshIntelligenceOcr((value) => value + 1);
  };

  if (!installedFastStart && !workspace)
    return (
      <div className="startup-screen">
        <div className="startup-card">
          <img className="brand-mark large" src="/sbk-tools.svg" alt="" />
          <h1>Подготавливаем рабочее пространство</h1>
          <details className="startup-diagnostics"><summary>Локальная диагностика запуска</summary><NetworkDiagnosticsPanel /></details>
          <p>
            {workspaceError ||
              "Проверяем папку данных, доступ редактора и встроенные модули…"}
          </p>
          {!workspaceError && (
            <>
              <div className="startup-progress" aria-hidden="true">
                <span />
              </div>
              <div className="startup-steps">
                <span>Рабочая папка</span>
                <span>Базы</span>
                <span>Модули</span>
              </div>
            </>
          )}
        </div>
      </div>
    );
  if (installedFastStart && (!workspace || !startup.ready))
    return (
      <div className="startup-screen">
        <div className="startup-card">
          <img className="brand-mark large" src="/sbk-tools.svg" alt="" />
          <h1>
            {startup.needsWorkspace
              ? "Где будем работать?"
              : startup.failed || workspaceError
                ? "Не удалось завершить запуск"
                : "Запускаем СБК Инструменты"}
          </h1>
          <details className="startup-diagnostics"><summary>Локальная диагностика запуска</summary><NetworkDiagnosticsPanel /></details>
          {startup.needsWorkspace && (
            <p>
              Выберите постоянную папку для баз, документов и резервных копий.
              Существующие данные не перемещаются и не удаляются.
            </p>
          )}
          {(startup.failed || workspaceError) ? (
            <>
              <div className="notice error" role="alert">
                <strong>{startup.stage}</strong>
                <span>{workspaceError || startup.error}</span>
              </div>
              <div className="startup-actions">
                <button
                  className="primary"
                  type="button"
                  onClick={() => void retryStartup()}
                >
                  Повторить
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void chooseFirstWorkspace()}
                >
                  Выбрать другую папку
                </button>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => void quitApplication()}
                >
                  Закрыть
                </button>
              </div>
            </>
          ) : (
            <>
              <p aria-live="polite">{startup.stage}</p>
              <div className="startup-progress" aria-hidden="true">
                <span />
              </div>
              <div
                className="startup-steps staged"
                aria-label="Этапы запуска"
              >
                {[
                  "Запускаем СБК Инструменты",
                  "Проверяем рабочую папку",
                  "Открываем базы данных",
                  "Готовим модули",
                  "Готово",
                ].map((step, index) => (
                  <span
                    className={index <= startup.stageIndex ? "active" : ""}
                    key={step}
                  >
                    {step}
                  </span>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    );
  if (!workspace)
    return (
      <div className="startup-screen">
        <div className="startup-card">
          <img className="brand-mark large" src="/sbk-tools.svg" alt="" />
          <h1>Запускаем СБК Инструменты</h1>
          <p>Ожидаем готовность рабочей папки…</p>
          <div className="startup-progress" aria-hidden="true">
            <span />
          </div>
        </div>
      </div>
    );
  if (!workspace.configured)
    return (
      <div className="startup-screen">
        <div className="startup-card">
          <img className="brand-mark large" src="/sbk-tools.svg" alt="" />
          <h1>Где будем работать?</h1>
          <p>
            Выберите постоянную папку. В ней появится каталог{" "}
            <strong>ProductData</strong> с отдельными базами договоров, кадров и
            календаря, а также папками вложений и экспорта.
          </p>
          {workspace.warning && (
            <div className="notice warning">
              <strong>Рабочая папка недоступна</strong>
              <span>{workspace.warning}</span>
            </div>
          )}
          {workspaceError && (
            <div className="notice error">{workspaceError}</div>
          )}
          {workspaceReady ? (
            <>
              <div className="notice success">
                <strong>Рабочая папка создана</strong>
                <span>{workspaceReady}</span>
              </div>
              <p>
                Чтобы открыть новые базы, приложение сейчас закроется. Запустите
                его ещё раз.
              </p>
              <button
                className="primary"
                type="button"
                onClick={() => void quitApplication()}
              >
                Закрыть приложение
              </button>
            </>
          ) : (
            <>
              <button
                className="primary"
                type="button"
                onClick={() => void chooseFirstWorkspace()}
              >
                Выбрать папку
              </button>
              <p className="help-text">
                Папку можно разместить в Документах, общей рабочей папке или на
                USB-накопителе. Права администратора не нужны.
              </p>
            </>
          )}
        </div>
      </div>
    );
  const access = editorStatus(workspace);
  const accessLabel = networkPaused ? "Связь приостановлена" : workspace.editor ? "Режим редактора" : access.unknown ? "Доступ не подтверждён" : "Режим просмотра";
  const navButton = (id: ToolId) => {
    const label = toolTitles[id][0];
    return (
      <button key={id} type="button" aria-label={label} title={label}
        aria-current={activeTool === id ? "page" : undefined}
        className={activeTool === id ? "active" : ""} onClick={() => selectTool(id)}>
        <span className="nav-icon" aria-hidden="true"><ToolIcon name={id} /></span>
        <span className="nav-label">{label}</span>
        {id === "status" && <StatusIndicator />}
      </button>
    );
  };
  const workspaceName = workspace.root.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ");
  return (
    <WorkspaceAccessProvider
      editor={!networkPaused && workspace.editor}
      message={networkPaused ? networkPausedMessage : workspace.accessMessage}
    >
      <CollaborationProvider key={workspace.root}>
      <div className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}>
        <a className="skip-link" href="#main-content">Перейти к рабочей области</a>
        <aside className="sidebar" aria-label="Инструменты">
          <div className="brand">
            <img className="brand-mark" src="/sbk-tools.svg" alt="" />
            <strong className="brand-text">СБК Инструменты</strong>
            <button
              className="collapse-button"
              type="button"
              aria-label={
                collapsed ? "Развернуть навигацию" : "Свернуть навигацию"
              }
              title={collapsed ? "Развернуть навигацию" : "Свернуть навигацию"}
              aria-expanded={!collapsed}
              onClick={() => updateCollapsed(!collapsed)}
            >
              <ToolIcon name={collapsed ? "chevron-right" : "chevron-left"} />
            </button>
          </div>
          <nav ref={toolNavRef} className="tool-nav" aria-label="Рабочие инструменты">
            {toolGroups.map(({ title, ids }, index) => (
              <div key={title} className="tool-group" role="group" aria-label={title}>
                {index > 0 && <p className="nav-caption">{title}</p>}
                {ids.map(navButton)}
              </div>
            ))}
          </nav>
          <nav className="settings-nav" aria-label="Система">
            {serviceTools.map(navButton)}
          </nav>
          <button className="sidebar-workspace" type="button" title={`Рабочая папка: ${workspace.root}`} aria-label="Открыть настройки рабочей папки" onClick={() => selectTool("settings")}>
            <span className={`workspace-dot ${networkPaused || access.unknown ? "is-unknown" : workspace.editor ? "is-editor" : "is-viewer"}`} aria-hidden="true" />
            <span className="nav-label"><strong>{workspaceName}</strong><small>{accessLabel}</small></span>
            <ToolIcon name="folder" />
          </button>
        </aside>
        <main className={`workspace${taskDocumentVisible ? " is-task-document" : ""}`}>
          <header className="topbar">
            <div className="topbar-heading">
              <span className="page-symbol" data-tool={activeTool} aria-hidden="true"><ToolIcon name={activeTool} /></span>
              <h1 title={subtitle}>{title}</h1>
              <p>{subtitle}</p>
            </div>
            <div className="topbar-actions">
            {activeTool === "dashboard" && <LayoutButton layout={homeLayout} onApply={setHomeLayout} />}
            <button className="secondary global-search-button" type="button" aria-label="Глобальный поиск" aria-keyshortcuts="Control+k Meta+k" title="Поиск по рабочей папке (Ctrl/⌘ K)" onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setShowSearch(true);
            }}><ToolIcon name="search" /><span>Поиск</span>
              <kbd aria-hidden="true">{typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
            </button>
            {!intelligenceOnly && <button className="secondary workspace-chat-button" type="button" aria-label={chatLabel} title={chatLabel} aria-expanded={chatBesideTool} onClick={() => {
              setIntelligenceOpened(true);
              setNarrowPane("chat");
              setChatDocked(!chatBesideTool);
            }}><ToolIcon name="intelligence" /><span>{chatLabel}</span></button>}
            <button className="secondary network-diagnostics-button" type="button" aria-label="Связь и диагностика" title={`Связь с общей базой и локальная диагностика (${networkDiagnosticsShortcutLabel})`} aria-keyshortcuts="Control+Shift+D Meta+Shift+D" onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setShowNetworkDiagnostics(true);
            }}><ToolIcon name="connection" /><span>Связь</span></button>
            <button className={`workspace-access-chip ${networkPaused ? "is-unknown" : workspace.editor ? "is-editor" : access.unknown ? "is-unknown" : "is-viewer"}`} type="button" onClick={() => selectTool("settings")} title={workspace.accessMessage} aria-label={`${accessLabel}. Открыть настройки доступа`}>
              <ToolIcon name={workspace.editor ? "check" : "lock"} />
              <span><strong>{accessLabel}</strong>{networkPaused ? <small>Данные не обновляются</small> : !workspace.editor && access.occupied && !access.unknown && <small>{workspace.editorOwner ? `Сеанс закреплён: ${access.text}` : "Сеанс занят: имя не подтверждено"}</small>}</span>
            </button>
            <button
              className="help-button"
              type="button"
              aria-label={`Открыть справку: ${title}`}
              title="Открыть справку"
              onClick={(event) => {
                event.currentTarget.focus();
                setShowHelp(true);
              }}
            >
              <ToolIcon name="help" />
            </button>
            </div>
          </header>
          <SessionStrip current={activeTool} onOpen={selectTool} onSettings={() => selectSettingsSection("devices")} />
          <div ref={layoutRef} id="main-content" tabIndex={-1}
            className={`workspace-content-layout${intelligenceOnly ? " is-chat-only" : ""}${chatBesideTool ? " has-chat" : ""}`}
            data-narrow-pane={narrowPane}>
            {chatBesideTool && <div className="workspace-chat-switch" role="group" aria-label="Область работы">
              <button type="button" className="secondary" aria-pressed={narrowPane === "tool"} onClick={() => setNarrowPane("tool")}>Инструмент</button>
              <button type="button" className="secondary" aria-pressed={narrowPane === "chat"} onClick={() => setNarrowPane("chat")}>Чат с ИИ</button>
            </div>}
            {intelligenceOpened && <div className="workspace-chat-pane" hidden={!intelligenceOnly && !chatBesideTool} key={`intelligence-${workspace.root}`}>
              <ReadOnlyWorkspaceBoundary allowMutations>
                <Suspense fallback={<p className="notice" role="status">Открываем ИИ-помощника…</p>}>
                  <ChatToolContext.Provider value={{
                    openScanner: openChatScanner,
                    openRecord: (tool, id) => {
                      if (networkAccessIsPaused() || workspace.root !== intelligenceOcrRoot.current) return;
                      setChatDocked(true);
                      setNarrowPane("tool");
                      selectTool(tool, id);
                    },
                  }}>
                  <IntelligenceWorkbench active={intelligenceOnly || chatBesideTool} workspaceRoot={workspace.root} onTransfer={transferIntelligence}
                    onRecognizeFile={recognizeIntelligenceFile} ocrReturn={intelligenceOcrReturn} onOcrReturnConsumed={consumeIntelligenceOcr}
                    onSettings={() => selectTool("settings")} taskDocumentSessions={taskPane.receivers.map((entry) => entry.session)}
                    chat={{ docked: chatBesideTool, tools: chatTools, onOpenTool: openChatTool, onOpenAnalysis: openChatAnalysis }} />
                  </ChatToolContext.Provider>
                </Suspense>
              </ReadOnlyWorkspaceBoundary>
            </div>}
            <div ref={contentRef} className={`tool-content workspace-tool-pane ${["contracts", "staff", "counterparties", "procurement"].includes(activeTool) ? "registry-content" : ""}`} hidden={intelligenceOnly}>
            <NetworkOfflineNotice />
            {scannerOpened && <div hidden={activeTool !== "scanner"} key={`scanner-${workspace.root}`}>
              <ReadOnlyWorkspaceBoundary allowMutations>
                <Scanner active={activeTool === "scanner"}
                  intelligenceOcrRequest={currentChatScan ? { id: currentChatScan.id, inputPath: currentChatScan.inputPath, fromChat: true, expectedSha256: currentChatScan.expectedSha256 } : intelligenceOcrRequest}
                  onIntelligenceOcrReady={currentChatScan ? returnChatScan : returnIntelligenceOcr}
                  onDismissOcrRequest={(id) => {
                    if (chatScanId.current === id) setChatScan(undefined);
                    else if (intelligenceOcrRouter.current.request?.id === id) {
                      intelligenceOcrRouter.current.consume();
                      refreshIntelligenceOcr((value) => value + 1);
                    }
                  }} />
              </ReadOnlyWorkspaceBoundary>
            </div>}
            <ReadOnlyWorkspaceBoundary>
              {activeTool === "dashboard" && (
                <Dashboard onOpenBackups={() => selectSettingsSection("backups")} onNavigate={selectTool} layout={homeLayout} calendar={
                  <section className="dashboard-calendar" aria-label="Календарь тендеров">
                    <h2>Календарь тендеров</h2>
                    <p className="help-text">Дважды щёлкните по дню, чтобы назначить закупку. С клавиатуры — Enter на выбранном дне.</p>
                    <TenderCalendar />
                  </section>
                } />
              )}
              {activeTool === "procurement" && <ProcurementRegistry key={`procurement-${workspace.root}`} onCreateProposal={createProposal} intelligenceHandoff={intelligenceHandoff?.destination === "procurement" ? intelligenceHandoff : undefined} onIntelligenceHandoffConsumed={intelligenceConsumed} openField={openRecord?.field} openRecordId={openRecord?.tool === "procurement" ? openRecord.id : undefined} onRecordOpened={recordOpened} />}
              {calculatorOpened && <div hidden={activeTool !== "calculator"} key={`calculator-${workspace.root}`}><Calculator onCreateProposal={createProposal} active={activeTool === "calculator"} openRecordId={openRecord?.tool === "calculator" ? openRecord.id : undefined} onRecordOpened={recordOpened} /></div>}
              {proposalsOpened && <div ref={taskDocumentRef} tabIndex={-1} role={taskDocumentVisible ? "region" : undefined} aria-label={taskDocumentVisible ? "КП текущей задачи" : undefined} hidden={activeTool !== "proposals" && !taskDocumentVisible} key={`proposals-${workspace.root}`}>
                {taskDocumentVisible && taskPaneView.pendingOrigin && <p className="notice" role="status">Открываем выбранный результат задачи. Если уже есть несохранённые правки, сначала выберите, что с ними сделать.</p>}
                <Proposals active={activeTool === "proposals" || taskDocumentVisible} handoff={proposalHandoff} presentation={taskDocumentVisible ? "ai-task" : "registry"} onReturnToTask={returnToIntelligenceResults} onTaskSessionChange={proposalTaskChanged} onTaskLocalChange={proposalTaskLocalChanged} onHandoffConsumed={() => setProposalHandoff((current) => current?.id === proposalHandoff?.id ? undefined : current)} openRecordId={openRecord?.tool === "proposals" ? openRecord.id : undefined} onRecordOpened={recordOpened} />
              </div>}
              {activeTool === "payments" && <Suspense fallback={<p role="status">Открываем контроль оплат…</p>}><Payments key={workspace.root} root={workspace.root} openId={openRecord?.tool==="payments"?openRecord.id:undefined} onOpened={recordOpened} onContract={id=>selectTool("contracts",id)}/></Suspense>}
              {activeTool === "contracts" && <ContractsRegistry onPayments={id=>selectTool("payments",id)} key={`contracts-${workspace.root}`} intelligenceHandoff={intelligenceHandoff?.destination === "contracts" ? intelligenceHandoff : undefined} onIntelligenceHandoffConsumed={intelligenceConsumed} openRecordId={openRecord?.tool === "contracts" ? openRecord.id : undefined} onRecordOpened={recordOpened} />}
              {activeTool === "counterparties" && <CounterpartiesRegistry onPayments={id=>selectTool("payments",id)} key={`counterparties-${workspace.root}`} intelligenceHandoff={intelligenceHandoff?.destination === "counterparties" ? intelligenceHandoff : undefined} onIntelligenceHandoffConsumed={intelligenceConsumed} openRecordId={openRecord?.tool === "counterparties" ? openRecord.id : undefined} onRecordOpened={recordOpened} />}
              {activeTool === "staff" && <StaffRegistry key={`staff-${workspace.root}`} intelligenceHandoff={intelligenceHandoff?.destination === "staff" ? intelligenceHandoff : undefined} onIntelligenceHandoffConsumed={intelligenceConsumed} openRecordId={openRecord?.tool === "staff" ? openRecord.id : undefined} onRecordOpened={recordOpened} />}
              {activeTool === "archive" && <Archive key={workspace.root} />}
              {activeTool === "status" && <StatusCenter onOpen={selectTool} key={`status-${workspace.root}`} workspace={workspace} onSettings={() => selectTool("settings")} />}
              {activeTool === "settings" && (
                <Settings section={section ?? "workspace"} onSectionChange={selectSettingsSection}
                  collapsed={collapsed} onCollapsed={updateCollapsed} workspace={workspace} onWorkspaceChange={acceptSettingsAccess} onOpenIntelligence={() => selectTool("intelligence")} />
              )}
              {activeTool === "about" && <About />}
            </ReadOnlyWorkspaceBoundary>
            </div>
          </div>
        </main>
        <AdministrationNotice key={`notice-${workspace.root}`} message={workspace.administrationNotice} />
        {showNetworkDiagnostics && <div data-network-offline-allowed><Dialog title="Связь и диагностика" width="620px" onClose={() => setShowNetworkDiagnostics(false)}><div className="dialog-body" data-network-offline-allowed><NetworkDiagnosticsPanel ownerConfigured={workspace.ownerConfigured} /></div></Dialog></div>}
        {showSearch && <GlobalSearch key={`search-${workspace.root}`} onClose={() => setShowSearch(false)} onNavigate={selectTool} />}
        {showHelp && (
          <Dialog
            title={`Справка: ${title}`}
            onClose={() => setShowHelp(false)}
            width="560px"
          >
            <div className="dialog-body">
              <p>{currentHelpText}</p>
              <p className="help-text">
                Передача данных между разделами выполняется только по вашему выбору.
              </p>
            </div>
            <footer className="dialog-actions">
              <button
                className="primary"
                type="button"
                onClick={() => setShowHelp(false)}
              >
                Понятно
              </button>
            </footer>
          </Dialog>
        )}
      </div>
      </CollaborationProvider>
    </WorkspaceAccessProvider>
  );
}

export default App;
