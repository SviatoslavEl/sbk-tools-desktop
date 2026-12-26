import { DashboardIcon } from "./DashboardIcon";
import { calculatePayments } from "../payments/engine";
import { todayIso } from "../payments/calendar";
import { formatMoney } from "../payments/money";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { useRecords } from "../../hooks/useRecords";
import { getWorkspaceInfo, readDraft, type WorkspaceInfo } from "../../lib/storage";
import { watchWorkspaceRead } from "../../lib/workspaceRefresh";
import { calculate } from "../calculator/engine";
import type { CalculatorData } from "../calculator/types";
import type { ContractData } from "../contracts/types";
import { calendarDaysUntil, submissionPending } from "../procurement/deadlines";
import type { ProcurementData } from "../procurement/types";
import { documentExpiry } from "../staff/requirements";
import { currentStaffDocuments, type StaffData } from "../staff/types";
import { ToolIcon } from "../../components/ToolIcon";
import { PaymentPulse, paymentPulseMeasures } from "./PaymentPulse";
import { TaskBoard } from "./TaskBoard";
import { buildTaskQueue, type DashboardTool } from "./tasks";
import { prepareAfterDashboardPaint } from "../scanner/previewWarmup";
import {
  alertTitles,
  dashboardSources,
  itemTitles,
  shortcutLinks,
  standardLayout,
  type BlockId,
  type DashboardLayout,
} from "./layout";
import "./dashboard.css";

const date = (value: string) => (value ? new Date(`${value}T00:00:00`).toLocaleDateString("ru-RU") : "—");

interface DashboardProps {
  layout?: DashboardLayout;
  calendar?: ReactNode;
  onOpenBackups?: () => void;
  onNavigate?: (tool: DashboardTool | "status" | (typeof shortcutLinks)[number][0], recordId?: string) => void;
}

export function Dashboard({ onNavigate, onOpenBackups, layout = standardLayout, calendar }: DashboardProps) {
  const sources = dashboardSources(layout);
  const visible = layout.order.filter((id) => !layout.hidden.includes(id));
  const alertVisible = (key: keyof typeof alertTitles) =>
    visible.includes("alerts") && layout.items.alerts.includes(key);
  useEffect(prepareAfterDashboardPaint, []);
  const procurements = useRecords<ProcurementData>("procurement", sources.procurements);
  const contracts = useRecords<ContractData>("contract-experience", sources.contracts);
  const staff = useRecords<StaffData>("staff", sources.staff);
  const calculations = useRecords<CalculatorData>("calculator", sources.calculations);
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [draftError, setDraftError] = useState("");
  useEffect(() => {
    if (!sources.workspace) {
      setWorkspace(null);
      setWorkspaceError("");
      return;
    }
    return watchWorkspaceRead(
      getWorkspaceInfo,
      (value) => {
        setWorkspace(value);
        setWorkspaceError("");
      },
      () => setWorkspaceError("Не удалось обновить сведения о рабочей папке."),
    );
  }, [sources.workspace]);
  useEffect(() => {
    if (!sources.draft) {
      setHasDraft(false);
      setDraftError("");
      return;
    }
    return watchWorkspaceRead(
      () => readDraft<CalculatorData>("calculator", "new"),
      (draft) => {
        setHasDraft(Boolean(draft));
        setDraftError("");
      },
      () => setDraftError("Не удалось проверить локальный черновик расчёта."),
    );
  }, [sources.draft]);
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const refreshDate = () => setToday(new Date());
    const timer = window.setInterval(refreshDate, 60_000);
    window.addEventListener("focus", refreshDate);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshDate);
    };
  }, []);
  const day = todayIso(contracts.ledger?.timeZone, today);
  const receipts = useMemo(
    () =>
      sources.receipts
        ? calculatePayments(contracts.records, contracts.ledger?.operations ?? [], {
            date: day,
            from: day.slice(0, 8) + "01",
            to: day,
          })
        : undefined,
    [sources.receipts, day, contracts.records, contracts.ledger],
  );
  const tasks = visible.includes("tasks")
    ? buildTaskQueue(
        procurements.records,
        contracts.records,
        staff.records,
        today,
        receipts?.contracts,
        contracts.ledger?.timeZone,
      )
    : [];
  const overdue = receipts?.contracts.filter((c) => !c.excluded && c.overdue > 0) ?? [];
  const unsignedActs = !alertVisible("acts")
    ? []
    : contracts.records.filter(
        (record) =>
          !["Не требуются", "Подписаны полностью"].includes(record.payload.actsStatus) &&
          ["Выполнен", "Закрыт"].includes(record.payload.stage),
      );
  const endingContracts = !alertVisible("ending")
    ? []
    : contracts.records
        .filter((record) => !["Закрыт", "Выполнен", "Расторгнут"].includes(record.payload.stage))
        .map((record) => ({ record, days: calendarDaysUntil(record.payload.endDate, today) }))
        .filter((row) => row.days != null && row.days >= 0 && row.days <= 30);
  const expiringDocuments = !alertVisible("documents")
    ? []
    : staff.records
        .filter((record) => record.payload.status !== "Сотрудничество завершено")
        .flatMap((record) =>
          currentStaffDocuments(record.payload.documents).map((document) => ({
            record,
            document,
            category: documentExpiry(document, 60, today),
          })),
        )
        .filter((row) => ["expired", "expiring"].includes(row.category));
  const pendingProcurements = !alertVisible("requirements")
    ? []
    : procurements.records.filter((record) => submissionPending(record.payload));
  const needsEvidence = (status: string) => !["Подтверждено", "Неприменимо"].includes(status);
  const openRequirements = pendingProcurements.reduce(
    (sum, record) =>
      sum + record.payload.requirements.filter((requirement) => needsEvidence(requirement.status)).length,
    0,
  );
  const showLosses = alertVisible("losses");
  const lossCalculations = useMemo(
    () =>
      !showLosses
        ? []
        : calculations.records.filter((record) => {
            try {
              return calculate(record.payload).profit < 0;
            } catch {
              return false;
            }
          }),
    [showLosses, calculations.records],
  );
  const alerts: Array<{
    id: keyof typeof alertTitles;
    count: number;
    tool: DashboardTool;
    rows: Array<{ title: string; recordId?: string }>;
  }> = [
    {
      id: "overdue",
      count: overdue.length,
      tool: "payments",
      rows: overdue.map((c) => ({
        title: [c.record.payload.number, date(c.firstOverdue || ""), formatMoney(c.overdue, c.currency)].join(" · "),
        recordId: c.id,
      })),
    },
    {
      id: "acts",
      count: unsignedActs.length,
      tool: "contracts",
      rows: unsignedActs.map((record) => ({ title: record.payload.number, recordId: record.id })),
    },
    {
      id: "ending",
      count: endingContracts.length,
      tool: "contracts",
      rows: endingContracts.map(({ record, days }) => ({
        title: `${record.payload.number}: ${days} дн.`,
        recordId: record.id,
      })),
    },
    {
      id: "documents",
      count: expiringDocuments.length,
      tool: "staff",
      rows: expiringDocuments.map(({ record, document }) => ({
        title: `${record.payload.fullName}: ${document.name || document.type}`,
        recordId: record.id,
      })),
    },
    {
      id: "requirements",
      count: openRequirements,
      tool: "procurement",
      rows: pendingProcurements
        .filter((record) => record.payload.requirements.some((requirement) => needsEvidence(requirement.status)))
        .map((record) => ({ title: record.payload.name, recordId: record.id })),
    },
    {
      id: "losses",
      count: lossCalculations.length,
      tool: "calculator",
      rows: lossCalculations.map((record) => ({ title: record.title, recordId: record.id })),
    },
    {
      id: "draft",
      count: hasDraft ? 1 : 0,
      tool: "calculator",
      rows: hasDraft ? [{ title: "Продолжить локальный черновик калькулятора" }] : [],
    },
  ];
  const cards = alerts
    .filter((card) => alertVisible(card.id))
    .map((card) => ({ ...card, title: alertTitles[card.id] }));
  const stores = [procurements, contracts, staff, calculations];
  const loading = stores.some((store) => store.loading);
  const offline = networkAccessIsPaused();
  const partialPayments = (visible.includes("tasks") || alertVisible("overdue")) &&
    receipts?.totals.some((total) => total.checked < total.count);
  const showPayments = visible.includes("payments") && paymentPulseMeasures(layout.items.payments).length > 0;
  const clearCards = cards.filter((card) => !card.count && !(partialPayments && card.id === "overdue"));
  const errors = [
    offline && stores.some((store) => store.stale) && "Нет связи с рабочей папкой.",
    sources.workspace && workspaceError,
    sources.draft && draftError,
    procurements.error,
    contracts.error,
    staff.error,
    calculations.error,
  ].filter(Boolean);
  const stats = (
    [
      { tool: "procurement", store: procurements },
      { tool: "contracts", store: contracts },
      { tool: "staff", store: staff },
      { tool: "calculator", store: calculations },
    ] as const
  ).filter(({ tool }) => layout.items.registries.includes(tool));
  const shortcuts = !visible.includes("shortcuts")
    ? []
    : shortcutLinks.filter(([tool]) => layout.items.shortcuts.includes(tool));

  const blocks: Record<BlockId, ReactNode> = {
    payments: showPayments && receipts && (
      <PaymentPulse
        visibleMeasures={layout.items.payments}
        receipts={receipts}
        loading={contracts.loading}
        error={!!contracts.error || (offline && contracts.stale)}
        go={onNavigate ? (id) => onNavigate("payments", id) : undefined}
      />
    ),
    tasks: (
      <TaskBoard
        tasks={tasks}
        loading={loading}
        errors={!!errors.length}
        partialPayments={partialPayments}
        onNavigate={onNavigate}
      />
    ),
    registries: (
      <div className="home-side">
        <h2>
          <ToolIcon name="dashboard" width={17} height={17} />
          Реестры
        </h2>
        <section className="dashboard-stats" aria-label="Реестры рабочей папки">
          {stats.map(({ tool, store }) => (
            <button
              type="button"
              className={"dashboard-stat " + tool}
              key={tool}
              onClick={() => onNavigate?.(tool)}
              disabled={!onNavigate}
              aria-label={`Открыть: ${itemTitles.registries[tool]}`}
            >
              <span className="dashboard-stat-icon">
                <ToolIcon name={tool} />
              </span>
              <span>
                <small>{itemTitles.registries[tool]}</small>
                <strong>{store.loading || store.error || (offline && store.stale) ? "—" : store.records.length}</strong>
              </span>
              <ToolIcon name="arrow-right" />
            </button>
          ))}
        </section>
      </div>
    ),
    shortcuts: onNavigate && (
      <div className="home-side">
        <h2>
          <DashboardIcon name="actions" size={18} />
          Быстрые действия
        </h2>
        <section className="dashboard-shortcuts" aria-label="Быстрые действия">
          {shortcuts.map(([tool, label, text]) => (
            <button type="button" key={tool} className={"dashboard-shortcut " + tool} onClick={() => onNavigate(tool)}>
              <span className="dashboard-shortcut-icon">
                <ToolIcon name={tool} />
              </span>
              <span>
                <strong>{label}</strong>
                <small>{text}</small>
              </span>
              <ToolIcon name="arrow-right" />
            </button>
          ))}
        </section>
      </div>
    ),
    alerts: (
      <>
        {loading && !cards.some((card) => card.count) && (
          <p role="status" className="help-text">
            Обновляем напоминания…
          </p>
        )}
        {cards.some((card) => card.count > 0) && (
          <>
            <div className="dashboard-section-heading">
              <h2>
                <DashboardIcon name="warning" size={18} />
                Требует внимания
              </h2>
            </div>
            <div className="dashboard-grid" aria-busy={loading}>
              {cards
                .filter((card) => card.count > 0)
                .map(({ title, count, rows, tool }) => (
                  <section className="surface dashboard-card has-alert" key={title}>
                    <div className="surface-title">
                      <h2>
                        <ToolIcon name={tool} width={16} height={16} />
                        {title}
                      </h2>
                      <span className={`status ${loading || errors.length ? "neutral" : "warning"}`}>
                        {loading || errors.length ? "—" : count}
                      </span>
                    </div>
                    <div className="surface-body">
                      <ul className="dashboard-list">
                        {rows.slice(0, 6).map((row, index) => (
                          <li key={`${index}-${row.recordId}`}>
                            <button
                              type="button"
                              className="link-button"
                              disabled={!onNavigate}
                              onClick={() => onNavigate?.(tool, row.recordId)}
                            >
                              {row.title}
                            </button>
                          </li>
                        ))}
                      </ul>
                      {rows.length > 6 && (
                        <button
                          type="button"
                          className="link-button"
                          disabled={!onNavigate}
                          onClick={() => onNavigate?.(tool)}
                        >
                          Открыть раздел — ещё {rows.length - 6}
                        </button>
                      )}
                    </div>
                  </section>
                ))}
            </div>
          </>
        )}
        {!loading && !errors.length && clearCards.length > 0 && (
          <details className="dashboard-clear-summary">
            <summary>
              <ToolIcon name="check" width={15} height={15} />
              Без событий: {clearCards.length} из {cards.length}{" "}
              <ToolIcon name="chevron-right" width={14} height={14} />
            </summary>
            <p>{clearCards.map((card) => card.title).join(" · ")}</p>
          </details>
        )}
      </>
    ),
    storage: (
      <details className="surface dashboard-storage">
        <summary>
          <ToolIcon name="folder" width={17} height={17} />
          Хранилище и резервные копии <ToolIcon name="chevron-right" width={16} height={16} />
        </summary>
        <div className="surface-body">
          <div className="metric-grid">
            <div>
              <span>Свободное место</span>
              <strong>
                {workspace && Number.isFinite(workspace.freeSpaceBytes)
                  ? `${(workspace.freeSpaceBytes / 1024 / 1024 / 1024).toFixed(1)} ГБ`
                  : "—"}
              </strong>
            </div>
            <div>
              <span>Режим</span>
              <strong>{workspace ? (workspace.portable ? "Переносимый" : "Выбранная папка") : "—"}</strong>
            </div>
          </div>
          <div className="button-row">
            {onNavigate && (
              <button type="button" className="link-button" onClick={() => onNavigate("status")}>
                Состояние резервных копий
              </button>
            )}
            {onOpenBackups ? (
              <button type="button" className="secondary" onClick={onOpenBackups}>
                Управление резервными копиями
              </button>
            ) : (
              <p className="help-text">Управление копиями доступно в настройках.</p>
            )}
          </div>
        </div>
      </details>
    ),
    calendar,
  };

  // Keep the compact columns when these panels are neighbours. DOM and tab
  // order always follow the user's list, including on narrow screens.
  const order = visible.filter((id) => blocks[id]);
  const rows: ReactNode[] = [];
  const isTile = (id: BlockId) => id === "registries" || id === "shortcuts";
  const render = (id: BlockId) => <Fragment key={id}>{blocks[id]}</Fragment>;
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    const next = order[i + 1];
    if (id === "tasks" && tasks.length >= 3 && isTile(next) && shortcuts.length <= 4) {
      const tiles = [order[++i]];
      if (isTile(order[i + 1])) tiles.push(order[++i]);
      rows.push(
        <div className="home-work" key="work">
          {render(id)}
          <aside className="home-stack">{tiles.map(render)}</aside>
        </div>,
      );
    } else if (isTile(id) && isTile(next) && shortcuts.length <= 3) {
      rows.push(
        <div className="home-pair" key="pair">
          {render(id)}
          {render(next)}
        </div>,
      );
      i++;
    } else {
      rows.push(render(id));
    }
  }
  return (
    <div className="module-stack dashboard-module">
      {errors.length > 0 && (
        <div className="notice error" role="alert">
          {[...new Set(errors)].join(" ")} Данные могут быть неполными. Отсутствие событий не подтверждено.
        </div>
      )}
      {partialPayments && !showPayments && !loading && !errors.length && (
        <p className="help-text" role="status">
          Есть несверенные договоры. Список задач и просрочек может быть неполным.
        </p>
      )}
      {rows}
    </div>
  );
}
