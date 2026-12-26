import { DashboardIcon } from "./DashboardIcon";
import { useState } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import { taskPeriods, type DashboardTask, type DashboardTool, type TaskPeriod } from "./tasks";

export function TaskBoard({
  tasks,
  loading,
  errors,
  partialPayments,
  onNavigate,
}: {
  tasks: DashboardTask[];
  loading: boolean;
  errors: boolean;
  partialPayments?: boolean;
  onNavigate?: (tool: DashboardTool, id: string) => void;
}) {
  const [period, choose] = useState<TaskPeriod | "all">("all");
  const [limit, more] = useState(6);
  const items = tasks.filter((t) => period === "all" || period === t.period);
  const periods = taskPeriods.map(([value, label]) => ({
    value,
    label,
    count: tasks.filter((t) => t.period === value).length,
  }));
  const tabs = [{ value: "all" as const, label: "Все", count: tasks.length }, ...periods];
  return (
    <section className="surface dashboard-task-queue" aria-busy={loading} aria-label="Рабочая очередь">
      <div className="home-section-head">
        <h2>
          <DashboardIcon name="queue" size={19} />
          Рабочая очередь
        </h2>
        {!loading && !errors && tasks.length > 0 && (
          <div className="home-deadline-band" aria-hidden="true">
            {periods.map(({ value, count }) => (
              <span key={value} className={value} style={{ width: (count / tasks.length) * 100 + "%" }} />
            ))}
          </div>
        )}
      </div>
      {(tasks.length > 0 || period !== "all") && (
        <div className="home-filters" role="group" aria-label="Сроки задач">
          {tabs.map(({ label, value, count }) => (
            <button
              type="button"
              className={value}
              key={value}
              onClick={() => {
                choose(value);
                more(6);
              }}
              aria-pressed={period === value}
            >
              {value !== "all" && <i />}
              {label} <strong>{loading || errors ? "—" : count}</strong>
            </button>
          ))}
        </div>
      )}
      {loading && (
        <p className="empty-inline" role="status">
          Обновляем данные…
        </p>
      )}
      {!loading && errors && <p className="empty-inline">Проверьте доступ к данным</p>}
      <ul className="home-tasks">
        {items.slice(0, limit).map((task) => (
          <li key={task.id}>
            <button
              type="button"
              className={"dashboard-task " + task.period}
              disabled={!onNavigate}
              onClick={() => onNavigate?.(task.tool, task.recordId)}
              aria-label={task.action + " — " + task.title}
            >
              <span className="home-task-icon">
                <ToolIcon name={task.tool} width={17} height={17} />
              </span>
              <span className="home-task-subject">
                <strong>
                  {task.tool === "payments" && task.days < 0
                    ? task.action.replace(", просрочка " + Math.abs(task.days) + " дн.", "")
                    : task.action}
                </strong>
                <small>
                  <span>{task.title}</span>
                  <span className="home-responsible" title={"Ответственный: " + (task.responsible || "не указан")}>
                    <DashboardIcon name="owner" size={13} />
                    {task.responsible || "Ответственный не указан"}
                  </span>
                </small>
              </span>
              <span className="dashboard-task-date">
                <time dateTime={task.date}>{task.date.split("-").reverse().join(".")}</time>
                <small>
                  {task.days < 0
                    ? "Просрочено на " + Math.abs(task.days) + " дн."
                    : task.days === 0
                      ? (task.period === "overdue" ? "Срок истёк" : "Сегодня")
                      : "Через " + task.days + " дн."}
                </small>
              </span>
              <ToolIcon name="chevron-right" width={15} height={15} />
            </button>
          </li>
        ))}
      </ul>
      {items.length > limit && (
        <button type="button" className="home-more" onClick={() => more(limit + 20)}>
          Показать ещё · {items.length - limit} <ToolIcon name="chevron-right" width={16} height={16} />
        </button>
      )}
      {!loading && !errors && !items.length && (
        <p className="empty-inline home-tasks-clear" role="status">
          {!partialPayments && <ToolIcon name="check" width={17} height={17} />}
          {partialPayments
            ? "По доступным данным задач на этот срок нет."
            : period === "all"
              ? "Нет событий с наступившим сроком или сроком в ближайшие 7 дней."
              : "В этой группе нет задач."}
        </p>
      )}
    </section>
  );
}
