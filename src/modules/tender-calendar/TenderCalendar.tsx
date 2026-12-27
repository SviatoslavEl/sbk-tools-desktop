import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/Dialog";
import { DrawerBackdrop } from "../../components/DrawerBackdrop";
import { useRecords } from "../../hooks/useRecords";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import type { StoredRecord } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import type { ProcurementData } from "../procurement/types";
import type { StaffData } from "../staff/types";
import {
  complexityHours, allocatedHours,
  daysTo,
  recommendStaff,
  scheduleRisks,
  staffLoad,
} from "./domain";
import {
  assignmentRoles,
  emptyAssignment,
  emptyMilestone,
  emptyTenderSchedule,
  preparationStatuses,
  tenderComplexities,
  type TenderScheduleData,
} from "./types";

type View = "calendar" | "distribution" | "load";

import { calendarDate } from "../procurement/deadlines";

const useCommitEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const monthLabel = (value: Date) =>
  value.toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
const dateKey = (value: Date) =>
  `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
const plusDays = (date: string, days: number) => {
  const value = new Date(`${date}T12:00:00`);
  value.setDate(value.getDate() + days);
  return dateKey(value);
};
export const suggestedInternalDeadline = (
  start: string,
  deadline: string,
  now = new Date(),
) => {
  const effectiveStart = start || dateKey(now);
  const proposed = plusDays(deadline, -2);
  return proposed < effectiveStart ? effectiveStart : proposed;
};

function monthCells(month: Date): Array<{ date: string; current: boolean }> {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const mondayOffset = (first.getDay() + 6) % 7;
  const start = new Date(first);
  start.setDate(1 - mondayOffset);
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    return {
      date: dateKey(date),
      current: date.getMonth() === month.getMonth(),
    };
  });
}

export function TenderCalendar() {
  const workspaceAccess = useWorkspaceAccess();
  const readOnly = !workspaceAccess.editor;
  const schedules = useRecords<TenderScheduleData>("tender-calendar");
  const procurements = useRecords<ProcurementData>("procurement");
  const staff = useRecords<StaffData>("staff");
  const [view, setView] = useState<View>("calendar");
  const toolbar = useRef<HTMLDivElement>(null);
  const previousTop = useRef<number | null>(null);
  const [minHeight, setMinHeight] = useState<number>();
  const changeView = (next: View) => {
    if (next === view) return;
    const bar = toolbar.current;
    const section = bar?.parentElement;
    const pane = bar?.closest(".tool-content");
    if (bar && section && pane) {
      previousTop.current = bar.getBoundingClientRect().top;
      // Preserve only the part already visible, excluding all content below the viewport.
      const below = Math.max(0, pane.scrollHeight - pane.clientHeight - pane.scrollTop);
      setMinHeight(next === "calendar" || !pane.scrollTop ? undefined : Math.max(0, section.offsetHeight - below));
    }
    setView(next);
  };
  useCommitEffect(() => {
    const bar = toolbar.current;
    const pane = bar?.closest(".tool-content");
    if (bar && pane && previousTop.current !== null) {
      // Switching tabs also hides or restores the editor hint above the toolbar.
      pane.scrollTop += bar.getBoundingClientRect().top - previousTop.current;
      previousTop.current = null;
    }
    if (!minHeight) return;
    const reset = () => setMinHeight(undefined);
    window.addEventListener("resize", reset);
    return () => window.removeEventListener("resize", reset);
  }, [view, minHeight]);
  const [expandedDay, setExpandedDay] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const scheduleDay = (date: string) => {
    if (readOnly) return;
    setSelectedDate(date);
    setEditing("new");
  };
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [editing, setEditing] = useState<
    StoredRecord<TenderScheduleData> | "new" | null
  >(null);
  const [archiving, setArchiving] =
    useState<StoredRecord<TenderScheduleData> | null>(null);
  const pendingArchive = useRef(archiving);
  pendingArchive.current = readOnly ? null : archiving;
  useEffect(() => {
    if (readOnly) setArchiving(null);
  }, [readOnly]);
  const zones = new Map(procurements.records.map(r=>[r.id,r.payload.timeZone]));
  const values = schedules.records.map(({payload:s}) => s.timeZone || !s.procurementId ? s : {...s,timeZone:zones.get(s.procurementId)});
  // Snapshot refresh and inherited time zones can replace the payload object.
  // Exclude the open plan by its stable ID, including during conflict resolution.
  const currentId = editing && editing !== "new" ? editing.id : undefined;
  const otherSchedules = currentId
    ? values.filter((_, index) => schedules.records[index].id !== currentId)
    : values;
  const staffName = (id: string) =>
    staff.records.find((record) => record.id === id)?.payload.fullName ||
    "Не назначен";
  const active = values.filter(
    (item) => !["Подана", "Приостановлена"].includes(item.status),
  );
  const urgent = active.filter((item) => {
    const days = daysTo(item.internalDeadline || item.submissionDeadline, new Date(), item.timeZone);
    return days != null && days <= 5;
  });
  const rangeStart = dateKey(
    new Date(month.getFullYear(), month.getMonth(), 1),
  );
  const rangeEnd = dateKey(
    new Date(month.getFullYear(), month.getMonth() + 1, 0),
  );
  const loads = staff.records
    .map((record) => ({
      record,
      load: staffLoad(record.id, values, rangeStart, rangeEnd),
    }))
    .filter((row) => row.load.plannedHours > 0)
    .sort((a, b) => b.load.loadPercent - a.load.loadPercent);
  const overloaded = loads.filter(
    (row) => row.load.loadPercent > 100 || row.load.conflicts.length,
  ).length;
  const cells = useMemo(() => monthCells(month), [month]);
  const sources = [
    { name: "Календарь", data: schedules },
    { name: "Закупки", data: procurements },
    { name: "Сотрудники", data: staff },
  ];
  const loading = sources.some(({ data }) => data.loading);
  const errors = sources.filter(({ data }) => data.error);
  const create = () => { setSelectedDate(""); setEditing("new"); };

  return (<>
    {!readOnly && view === "calendar" && (
      <p className="help-text">Чтобы назначить закупку, дважды щёлкните по дню или выберите его и нажмите Enter.</p>
    )}
    <div className="module-stack tender-calendar-module" style={{ minHeight, alignContent: "start" }}>
      <div className="stats-row calendar-stats">
        <div className="stat">
          <span>Активных заявок</span>
          <strong>{active.length}</strong>
        </div>
        <div className="stat">
          <span>Срок ≤ 5 дней</span>
          <strong>{urgent.length}</strong>
        </div>
        <div className="stat">
          <span>Перегружено сотрудников</span>
          <strong>{overloaded}</strong>
        </div>
        <div className="stat">
          <span>Без менеджера</span>
          <strong>
            {
              active.filter(
                (item) =>
                  !item.assignments.some((entry) =>
                    ["Руководитель заявки", "Менеджер"].includes(entry.role),
                  ),
              ).length
            }
          </strong>
        </div>
      </div>
      {readOnly && (
        <div className="notice warning">
          <strong>Режим просмотра</strong>
          <span>{workspaceAccess.message}</span>
        </div>
      )}
      <div className="surface calendar-toolbar" ref={toolbar}>
        <div className="chart-tabs">
          <button
            className={view === "calendar" ? "active" : ""}
            type="button"
            onClick={() => changeView("calendar")}
          >
            Календарь
          </button>
          <button
            className={view === "distribution" ? "active" : ""}
            type="button"
            onClick={() => changeView("distribution")}
          >
            Распределение
          </button>
          <button
            className={view === "load" ? "active" : ""}
            type="button"
            onClick={() => changeView("load")}
          >
            Загрузка специалистов
          </button>
        </div>
        <div className="calendar-actions">
          <button
            className="secondary small"
            type="button"
            aria-label="Предыдущий месяц"
            title="Предыдущий месяц"
            onClick={() =>
              setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))
            }
          >
            ‹
          </button>
          <strong>{monthLabel(month)}</strong>
          <button
            className="secondary small"
            type="button"
            aria-label="Следующий месяц"
            title="Следующий месяц"
            onClick={() =>
              setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))
            }
          >
            ›
          </button>
          {!readOnly && (
            <button
              className="primary"
              type="button"
              onClick={create}
            >
              Запланировать заявку
            </button>
          )}
        </div>
      </div>

      {loading && <div role="status">Загружаем календарь и связанные данные…</div>}
      {errors.map(({ name, data }) => (
        <div className="notice error" role="alert" key={name}>
          <span>{name}. Не удалось загрузить данные. {data.error}</span>
          <button type="button" className="secondary small" onClick={() => void data.reload()}>
            Повторить загрузку
          </button>
        </div>
      ))}
      {view === "calendar" && (
        <div className="surface tender-calendar">
          <div className="calendar-weekdays">
            {["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div className="calendar-grid">
            {cells.map((cell) => {
              const events = schedules.records.filter(
                ({ payload }) =>
                  payload.preparationStart <= cell.date &&
                  payload.submissionDeadline >= cell.date,
              );
              return (
                <div
                  key={cell.date}
                  tabIndex={0}
                  aria-label={`День ${cell.date}${readOnly ? "" : ": назначить закупку двойным щелчком или Enter"}`}
                  onDoubleClick={(event) => { if (!(event.target as HTMLElement).closest("button")) scheduleDay(cell.date); }}
                  onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); scheduleDay(cell.date); } }}
                  className={`calendar-day ${cell.current ? "" : "outside"} ${cell.date === dateKey(new Date()) ? "today" : ""}`}
                >
                  <time>{Number(cell.date.slice(-2))}</time>
                  <div>
                    {events.slice(0, expandedDay === cell.date ? events.length : 4).map((record) => {
                      const item = record.payload;
                      const isDeadline = item.submissionDeadline === cell.date;
                      return (
                        <button
                          key={record.id}
                          disabled={readOnly}
                          className={`calendar-event complexity-${tenderComplexities.indexOf(item.complexity) + 1} ${isDeadline ? "deadline" : ""}`}
                          type="button"
                          title={`${item.procurementTitle} · ${item.complexity} · ${item.status}`}
                          onClick={() => setEditing(record)}
                        >
                          <span>
                            {isDeadline ? "Подача · " : ""}
                            {item.procurementTitle}
                          </span>
                          <small>
                            {staffName(
                              item.assignments.find(
                                (entry) => entry.role === "Руководитель заявки",
                              )?.staffId || "",
                            )}
                          </small>
                        </button>
                      );
                    })}
                    {events.length > 4 && (
                      <button type="button" className="link-button more-events"
                        aria-expanded={expandedDay === cell.date}
                        onClick={() => setExpandedDay(expandedDay === cell.date ? "" : cell.date)}>
                        {expandedDay === cell.date ? "Свернуть" : `+ ещё ${events.length - 4}`}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {view === "distribution" && (
        <div className="surface table-surface">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Закупка</th>
                  <th>Сложность</th>
                  <th>Руководитель</th>
                  <th>Команда</th>
                  <th>Распределено</th>
                  <th>Внутренний срок</th>
                  <th>Статус</th>
                  <th>Риски</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {schedules.records.map((record,index) => {
                  const item = values[index];
                  const planned = allocatedHours(item);
                  const risks = scheduleRisks(item, values);
                  return (
                    <tr key={record.id}>
                      <td>
                        <button
                          className="link-button"
                          disabled={readOnly}
                          type="button"
                          onClick={() => setEditing(record)}
                        >
                          <strong>{item.procurementTitle}</strong>
                          <small>{item.customer}</small>
                        </button>
                      </td>
                      <td>
                        <span
                          className={`status ${item.complexity === "Экспертная" || item.complexity === "Высокая" ? "warning" : "neutral"}`}
                        >
                          {item.complexity}
                        </span>
                      </td>
                      <td>
                        {staffName(
                          item.assignments.find(
                            (entry) => entry.role === "Руководитель заявки",
                          )?.staffId || "",
                        )}
                      </td>
                      <td>
                        {
                          new Set(
                            item.assignments
                              .map((entry) => entry.staffId)
                              .filter(Boolean),
                          ).size
                        }
                      </td>
                      <td>
                        <div className="completion load-completion">
                          <span
                            style={{
                              width: `${Math.min(100, (planned / Math.max(1, item.estimatedHours)) * 100)}%`,
                            }}
                          />
                          <small>
                            {planned} / {item.estimatedHours} ч.
                          </small>
                        </div>
                      </td>
                      <td>
                        {item.internalDeadline || item.submissionDeadline}
                      </td>
                      <td>{item.status}</td>
                      <td>
                        {risks.length ? (
                          <span
                            className="status danger"
                            title={risks.join("\n")}
                          >
                            {risks.length} риска
                          </span>
                        ) : (
                          <span className="status success">В норме</span>
                        )}
                      </td>
                      <td>
                        <button
                          className="icon-button danger"
                          disabled={readOnly}
                          type="button"
                          aria-label={`Архивировать ${item.procurementTitle}`}
                          onClick={() => setArchiving(record)}
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!loading && !errors.length && !schedules.records.length && (
            readOnly ? <div className="empty-inline">Календарь пока пуст</div> : <EmptyCalendar onCreate={create} />
          )}
        </div>
      )}

      {view === "load" && (
        <div className="surface">
          <div className="surface-title">
            <h2>Загрузка специалистов за {monthLabel(month)}</h2>
            <span>Норма: 8 часов в рабочий день</span>
          </div>
          <div className="surface-body workload-list">
            {loads.map(({ record, load }) => (
              <div className="workload-row" key={record.id}>
                <div>
                  <strong>{record.payload.fullName}</strong>
                  <small>
                    {record.payload.role} ·{" "}
                    {record.payload.qualification || "квалификация не указана"}
                  </small>
                </div>
                <div className="workload-track">
                  <i
                    className={
                      load.loadPercent > 100
                        ? "over"
                        : load.loadPercent > 80
                          ? "busy"
                          : ""
                    }
                    style={{ width: `${Math.min(100, load.loadPercent)}%` }}
                  />
                </div>
                <strong className={load.loadPercent > 100 ? "danger" : ""}>
                  {Math.round(load.loadPercent)}%
                </strong>
                <small>
                  {Math.round(load.plannedHours)} из {load.capacityHours} ч.
                </small>
                {load.conflicts.length > 0 && (
                  <span
                    className="status danger"
                    title={load.conflicts.join("\n")}
                  >
                    {load.conflicts.length} перегрузок
                  </span>
                )}
              </div>
            ))}
            {!loading && !errors.length && !loads.length && (
              <div className="empty-inline">
                В этом месяце нагрузка ещё не распределена.
              </div>
            )}
          </div>
        </div>
      )}

      {editing && (
        <ScheduleEditor
          key={editing === "new" ? `new-${selectedDate}` : editing.id}
          initialDate={selectedDate}
          record={editing === "new" ? undefined : editing}
          procurements={procurements.records}
          staff={staff.records}
          allSchedules={otherSchedules}
          readOnly={readOnly}
          unavailable={schedules.loading || Boolean(schedules.error)}
          onClose={() => setEditing(null)}
          onSave={async (item, id) => {
            const expected = editing === "new" ? undefined : editing.updatedAt;
            const saved = await schedules.save(item.procurementTitle, item, id, expected);
            setEditing(saved);
          }}
        />
      )}
      {!readOnly && archiving && (
        <ConfirmDialog
          title="Убрать заявку из календаря?"
          message={archiving.payload.procurementTitle}
          confirmLabel="В архив"
          onClose={() => setArchiving(null)}
          onConfirm={async () => {
            if (pendingArchive.current !== archiving) return;
            await schedules.archive(archiving.id);
            setArchiving(null);
          }}
        />
      )}
    </div>
  </>);
}

function EmptyCalendar({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="empty-state">
      <span className="empty-icon">▦</span>
      <h2>Календарь пока пуст</h2>
      <p>
        Добавьте закупку, оцените сложность и распределите часы между
        сотрудниками.
      </p>
      <button className="primary" type="button" onClick={onCreate}>
        Запланировать заявку
      </button>
    </div>
  );
}

export function ScheduleEditor({
  record,
  readOnly = false,
  unavailable = false,
  initialDate = "",
  procurements,
  staff,
  allSchedules,
  onSave,
  onClose,
}: {
  record?: StoredRecord<TenderScheduleData>;
  readOnly?: boolean;
  unavailable?: boolean;
  initialDate?: string;
  procurements: StoredRecord<ProcurementData>[];
  staff: StoredRecord<StaffData>[];
  allSchedules: TenderScheduleData[];
  onSave: (item: TenderScheduleData, id?: string) => Promise<void>;
  onClose: () => void;
}) {
  const [item, setItem] = useState<TenderScheduleData>(
    record
      ? {
          ...emptyTenderSchedule(),
          ...structuredClone(record.payload),
          timeZone: record.payload.timeZone || procurements.find(p => p.id === record.payload.procurementId)?.payload.timeZone,
          source: record.payload.procurementId ? "procurement" : "manual",
        }
      : { ...emptyTenderSchedule(), ...(initialDate ? { preparationStart: initialDate, internalDeadline: initialDate, submissionDeadline: initialDate } : {}) },
  );
  const [savedSnapshot, setSavedSnapshot] = useState(() => JSON.stringify(item));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const access = useRef({ blocked: false });
  if (access.current.blocked !== (readOnly || unavailable)) access.current = { blocked: readOnly || unavailable };
  const session = access.current;
  const startChosen = useRef(Boolean(initialDate || record));
  const { requestClose, confirmation: discardConfirmation } = useUnsavedChanges(
    JSON.stringify(item) !== savedSnapshot, () => { if (!inFlight.current) onClose(); },
  );
  const update = <K extends keyof TenderScheduleData>(
    key: K,
    value: TenderScheduleData[K],
  ) => setItem((current) => ({ ...current, [key]: value }));
  const recommendations = recommendStaff(staff, allSchedules, item);
  const staffName = (id: string) =>
    staff.find((entry) => entry.id === id)?.payload.fullName || "";
  const chooseSource = (source: TenderScheduleData["source"], id = "") => {
    const bid = procurements.find((entry) => entry.id === id)?.payload;
    const deadline = bid?.submissionDeadline || (source === "manual" ? initialDate : "");
    const today = calendarDate(new Date(), bid?.timeZone);
    const preparationStart = startChosen.current ? item.preparationStart : today;
    setItem((current) => ({
      ...current,
      source,
      procurementId: bid ? id : "",
      procurementTitle: bid?.name || "",
      customer: bid?.customer || "",
      timeZone: bid?.timeZone,
      preparationStart,
      submissionDeadline: deadline,
      internalDeadline: deadline ? suggestedInternalDeadline(preparationStart || today, deadline) : "",
      requiredSkills: [...new Set((bid?.requirements || []).map((entry) => entry.category).filter(Boolean))],
    }));
  };
  const save = async () => {
    if (inFlight.current || session.blocked || access.current !== session) return;
    if (item.source === "procurement" && !item.procurementId)
      return setError("Выберите закупку из реестра.");
    if (!item.procurementTitle.trim())
      return setError("Укажите название заявки.");
    if (
      item.procurementId &&
      allSchedules.some((entry) => entry.procurementId === item.procurementId)
    )
      return setError("Эта закупка уже добавлена в календарь.");
    if (!item.submissionDeadline) return setError("Укажите срок подачи.");
    const preparationStart =
      item.preparationStart || calendarDate(new Date(),item.timeZone);
    const ready = {
      ...item,
      requiredSkills: item.requiredSkills.map(skill => skill.trim()).filter(Boolean),
      preparationStart,
      internalDeadline:
        item.internalDeadline ||
        suggestedInternalDeadline(preparationStart, item.submissionDeadline),
    };
    if (
      [ready.preparationStart, ready.internalDeadline, ready.submissionDeadline].some(date => daysTo(date) == null)
    ) return setError("Проверьте даты подготовки и подачи.");
    if (
      ready.preparationStart > ready.internalDeadline ||
      ready.internalDeadline > ready.submissionDeadline
    )
      return setError(
        "Даты должны идти в порядке: начало → внутренний срок → подача.",
      );
    if (!Number.isFinite(item.estimatedHours) || item.estimatedHours < 1)
      return setError("Укажите трудоёмкость от 1 часа.");
    if (
      item.assignments.some(
        (entry) =>
          !entry.staffId ||
          daysTo(entry.startDate) == null ||
          daysTo(entry.endDate) == null ||
          entry.startDate > entry.endDate ||
          !Number.isFinite(entry.plannedHours) ||
          entry.plannedHours < 1,
      )
    )
      return setError("Проверьте сотрудника, даты и часы во всех назначениях.");
    if (item.milestones.some(entry => !entry.title.trim() || daysTo(entry.dueDate) == null))
      return setError("Укажите название и срок каждой контрольной точки.");
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      await onSave(ready, record?.id);
      setItem(ready);
      setSavedSnapshot(JSON.stringify(ready));
    } catch (reason) {
      setError(`Не удалось сохранить план. ${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  const risks = scheduleRisks(item, [...allSchedules, item]);

  return (<>
    <DrawerBackdrop onClose={requestClose}>
    <aside
      className="detail-drawer schedule-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="План подготовки заявки"
    >
      <header>
        <div>
          <h2>{record ? item.procurementTitle : "Новая заявка в календаре"}</h2>
          <p>Распределение подготовки, сроки и загрузка команды</p>
        </div>
        <button className="icon-button" type="button" disabled={saving} aria-label="Закрыть план подготовки" title="Закрыть" onClick={requestClose}>
          ×
        </button>
      </header>
      <div className="drawer-body schedule-editor">
        {readOnly && <div className="notice warning" role="status">Только просмотр. Введённые данные останутся в форме до её закрытия.</div>}
        {unavailable && <div className="notice warning" role="status">Сохранение станет доступно после загрузки календаря.</div>}
        {risks.length > 0 && (
          <div className="notice warning">
            <strong>Требует внимания</strong>
            {risks.map((risk) => (
              <span key={risk}>{risk}</span>
            ))}
          </div>
        )}
        <fieldset className="schedule-editor" disabled={saving || readOnly}
          style={{ margin: 0, border: 0, padding: 0, minWidth: 0 }}>
        <h3>Заявка и срок</h3>
        <div className="form-grid">
          <label className="wide">
            Способ добавления
            <select
              value={item.source}
              disabled={Boolean(record)}
              onChange={(event) => chooseSource(event.target.value as TenderScheduleData["source"])}
            >
              <option value="manual">Вручную, минимальная карточка</option>
              <option value="procurement">Из реестра закупок</option>
            </select>
          </label>
          {item.source === "procurement" ? (
            <label className="wide">
              Закупка *
              <select
                value={item.procurementId}
                disabled={Boolean(record)}
                onChange={(event) => chooseSource("procurement", event.target.value)}
              >
                <option value="">Выберите закупку…</option>
                {procurements
                  .filter(
                    (entry) =>
                      Boolean(record) ||
                      !allSchedules.some(
                        (schedule) => schedule.procurementId === entry.id,
                      ),
                  )
                  .map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.payload.name} · {entry.payload.customer}
                    </option>
                  ))}
              </select>
            </label>
          ) : (
            <>
              <label className="wide">
                Название заявки *
                <input
                  value={item.procurementTitle}
                  onChange={(event) =>
                    update("procurementTitle", event.target.value)
                  }
                  placeholder="Например, аудит информационной безопасности"
                />
              </label>
              <label className="wide">
                Заказчик
                <input
                  value={item.customer}
                  onChange={(event) => update("customer", event.target.value)}
                />
              </label>
            </>
          )}
          <label>
            Срок подачи *
            <input
              type="date"
              value={item.submissionDeadline}
              onChange={(event) => {
                const deadline = event.target.value;
                setItem((current) => ({
                  ...current,
                  submissionDeadline: deadline,
                  internalDeadline:
                    current.internalDeadline ||
                    (deadline
                      ? suggestedInternalDeadline(
                          current.preparationStart || calendarDate(new Date(), current.timeZone),
                          deadline,
                        )
                      : ""),
                }));
              }}
            />
          </label>
          <label>
            Начало подготовки
            <input
              type="date"
              value={item.preparationStart}
              onChange={(event) => {
                startChosen.current = true;
                update("preparationStart", event.target.value);
              }}
            />
          </label>
          <label>
            Внутренний срок
            <input
              type="date"
              value={item.internalDeadline}
              onChange={(event) =>
                update("internalDeadline", event.target.value)
              }
            />
          </label>
          <label>
            Сложность
            <select
              value={item.complexity}
              onChange={(event) => {
                const complexity = event.target
                  .value as TenderScheduleData["complexity"];
                setItem((current) => ({
                  ...current,
                  complexity,
                  estimatedHours: complexityHours[complexity],
                }));
              }}
            >
              {tenderComplexities.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Приоритет
            <select
              value={item.priority}
              onChange={(event) =>
                update(
                  "priority",
                  event.target.value as TenderScheduleData["priority"],
                )
              }
            >
              <option>Обычный</option>
              <option>Высокий</option>
              <option>Критический</option>
            </select>
          </label>
          <label>
            Статус
            <select
              value={item.status}
              onChange={(event) =>
                update(
                  "status",
                  event.target.value as TenderScheduleData["status"],
                )
              }
            >
              {preparationStatuses.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Оценка трудоёмкости, ч.
            <GroupedNumberInput
              min="1"
              value={item.estimatedHours}
              onValueChange={(numberText) =>
                update("estimatedHours", Number(numberText))
              }
            />
          </label>
          <label className="wide">
            Требуемые навыки
            <input
              value={item.requiredSkills.join(",")}
              onChange={(event) => update("requiredSkills", event.target.value.split(","))}
              placeholder="44-ФЗ, сметы, банковские гарантии"
            />
          </label>
        </div>
        <h3>Команда и распределение часов</h3>
        <div className="recommendation-panel">
          <strong>Рекомендуемые сотрудники</strong>
          {recommendations.slice(0, 5).map((entry) => (
            <span key={entry.staffId}>
              <b>{staffName(entry.staffId)}</b>
              <i>{entry.score} баллов</i>
              <small>{entry.reason}</small>
            </span>
          ))}
        </div>
        <button
          className="secondary"
          type="button"
          onClick={() =>
            update("assignments", [
              ...item.assignments,
              {
                ...emptyAssignment(),
                startDate: item.preparationStart,
                endDate: item.internalDeadline,
              },
            ])
          }
        >
          Добавить назначение
        </button>
        {item.assignments.map((assignment) => {
          const score = recommendations.find(
            (entry) => entry.staffId === assignment.staffId,
          );
          return (
            <div
              className="surface compact-card assignment-card"
              key={assignment.id}
            >
              <div className="form-grid">
                <label>
                  Сотрудник
                  <select
                    value={assignment.staffId}
                    onChange={(event) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? { ...entry, staffId: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  >
                    <option value="">Выберите…</option>
                    {recommendations.map((entry) => (
                      <option value={entry.staffId} key={entry.staffId}>
                        {staffName(entry.staffId)} · {entry.score} баллов
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Роль
                  <select
                    value={assignment.role}
                    onChange={(event) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? {
                                ...entry,
                                role: event.target.value as typeof entry.role,
                              }
                            : entry,
                        ),
                      )
                    }
                  >
                    {assignmentRoles.map((role) => (
                      <option key={role}>{role}</option>
                    ))}
                  </select>
                </label>
                <label className="checkbox-row">
                  <input type="checkbox" checked={!!assignment.allowWeekends}
                    onChange={e=>update("assignments",item.assignments.map(a=>a.id===assignment.id ? {...a, allowWeekends:e.target.checked} : a))}/>
                  Разрешить работу в выходные
                </label>
                <label>
                  Часы
                  <GroupedNumberInput
                    min="1"
                    value={assignment.plannedHours}
                    onValueChange={(numberText) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? {
                                ...entry,
                                plannedHours: Number(numberText),
                              }
                            : entry,
                        ),
                      )
                    }
                  />
                </label>
                <label>
                  С
                  <input
                    type="date"
                    value={assignment.startDate}
                    onChange={(event) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? { ...entry, startDate: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  />
                </label>
                <label>
                  По
                  <input
                    type="date"
                    value={assignment.endDate}
                    onChange={(event) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? { ...entry, endDate: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  />
                </label>
                <label>
                  Комментарий
                  <input
                    value={assignment.comment}
                    onChange={(event) =>
                      update(
                        "assignments",
                        item.assignments.map((entry) =>
                          entry.id === assignment.id
                            ? { ...entry, comment: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  />
                </label>
              </div>
              <div className="assignment-footer">
                <span
                  className={`status ${score && score.score >= 70 ? "success" : "warning"}`}
                >
                  {score
                    ? `${score.qualification}% квалификация · ${Math.round(score.load)}% загрузка до назначения`
                    : "Оценка недоступна"}
                </span>
                <button
                  className="secondary small danger"
                  type="button"
                  onClick={() =>
                    update(
                      "assignments",
                      item.assignments.filter(
                        (entry) => entry.id !== assignment.id,
                      ),
                    )
                  }
                >
                  Удалить
                </button>
              </div>
            </div>
          );
        })}
        <h3>Контрольные точки</h3>
        <button
          className="secondary"
          type="button"
          onClick={() =>
            update("milestones", [
              ...item.milestones,
              { ...emptyMilestone(), dueDate: item.internalDeadline },
            ])
          }
        >
          Добавить контрольную точку
        </button>
        {item.milestones.map((milestone) => (
          <div className="milestone-row" key={milestone.id}>
            <input
              type="checkbox"
              aria-label={`Выполнено: ${milestone.title || "контрольная точка"}`}
              checked={milestone.done}
              onChange={(event) =>
                update(
                  "milestones",
                  item.milestones.map((entry) =>
                    entry.id === milestone.id
                      ? { ...entry, done: event.target.checked }
                      : entry,
                  ),
                )
              }
            />
            <input
              aria-label="Контрольная точка"
              value={milestone.title}
              placeholder="Проверить обеспечение заявки"
              onChange={(event) =>
                update(
                  "milestones",
                  item.milestones.map((entry) =>
                    entry.id === milestone.id
                      ? { ...entry, title: event.target.value }
                      : entry,
                  ),
                )
              }
            />
            <input
              aria-label="Срок контрольной точки"
              type="date"
              value={milestone.dueDate}
              onChange={(event) =>
                update(
                  "milestones",
                  item.milestones.map((entry) =>
                    entry.id === milestone.id
                      ? { ...entry, dueDate: event.target.value }
                      : entry,
                  ),
                )
              }
            />
            <select
              aria-label="Ответственный"
              value={milestone.responsibleStaffId}
              onChange={(event) =>
                update(
                  "milestones",
                  item.milestones.map((entry) =>
                    entry.id === milestone.id
                      ? { ...entry, responsibleStaffId: event.target.value }
                      : entry,
                  ),
                )
              }
            >
              <option value="">Ответственный…</option>
              {staff.map((entry) => (
                <option value={entry.id} key={entry.id}>
                  {entry.payload.fullName}
                </option>
              ))}
            </select>
            <button
              className="icon-button danger"
              type="button"
              aria-label={`Удалить контрольную точку ${milestone.title || "без названия"}`}
              onClick={() =>
                update(
                  "milestones",
                  item.milestones.filter((entry) => entry.id !== milestone.id),
                )
              }
            >
              ×
            </button>
          </div>
        ))}
        <label>
          Примечания
          <textarea
            rows={4}
            value={item.notes}
            onChange={(event) => update("notes", event.target.value)}
          />
        </label>
        </fieldset>
      </div>
      <footer>
        {error ? <span role="alert" className="danger">{error}</span> : <span className="drawer-completeness">
          Распределено{" "}
          {allocatedHours(item)}{" "}
          из {item.estimatedHours} ч.
        </span>}
        <button className="secondary" type="button" disabled={saving} onClick={requestClose}>
          Закрыть
        </button>
        <button className="primary" type="button" disabled={readOnly || saving || unavailable} onClick={() => void save()}>
          {saving ? "Сохраняем…" : "Сохранить план"}
        </button>
      </footer>
    </aside>
    </DrawerBackdrop>
    {discardConfirmation}
  </>
  );
}
