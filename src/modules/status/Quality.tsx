import { ToolIcon } from "../../components/ToolIcon";
import { useEffect, useRef, useState } from "react";
import type { WorkspaceInfo } from "../../lib/storage";
import { isScheduledWorkspaceRefresh } from "../../lib/workspaceRefresh";
import {
  decisionFor,
  filterFindings,
  moduleLabels,
  reviewChanged,
  type ReviewLedger,
  type Finding,
  type QualityFilters,
  type QualityTool,
} from "./qualityReview";
import { inspectQuality, storeQualityDecision, todayLocal, type QualityReport } from "./qualityService";

export type OpenQualityRecord = (tool: QualityTool, id?: string, field?: "deadline") => void;
interface Props {
  workspace: WorkspaceInfo;
  connected: boolean;
  onOpen?: OpenQualityRecord;
}
interface Edit {
  item: Finding;
  baseline: ReviewLedger[string] | undefined;
  kind: "confirmed" | "rejected" | "deferred" | "reopen";
  reason: string;
  until: string;
}
const pageSize = 10;
const unique = (items: string[]) => [...new Set(items)].sort((a, b) => a.localeCompare(b, "ru"));
const filterLabels = { tool: "Раздел", level: "Важность", entity: "Юрлицо", owner: "Ответственный", bid: "Закупка" };
const states = {
  pending: "Нужна проверка",
  confirmed: "Подтверждено",
  rejected: "Отклонено",
  deferred: "Отложено",
  all: "Все решения",
};

export function Quality({ workspace, connected, onOpen }: Props) {
  const running = useRef<AbortController | null>(null);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [stale, setStale] = useState("");
  const [progress, setProgress] = useState("");
  const [info, setInfo] = useState("");
  const [error, setError] = useState("");
  const [filters, setFilters] = useState<QualityFilters>({});
  const [state, setState] = useState<keyof typeof states>("pending");
  const [edit, setEdit] = useState<Edit | null>(null);
  const [page, setPage] = useState(0);
  const editorForm = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (edit) editorForm.current?.scrollIntoView({ block: "nearest" });
  }, [edit?.item.id]);
  const root = workspace.root;
  useEffect(
    () => () => {
      running.current?.abort();
      running.current = null;
    },
    [root],
  );
  useEffect(() => {
    if (!report) return;
    if (!connected) setStale("Потеряно соединение с папкой.");
    const refresh = (event: Event) => {
      if (!isScheduledWorkspaceRefresh(event)) setStale("Получен сигнал об обновлении данных.");
    };
    window.addEventListener("sbk-workspace-refresh", refresh);
    const timer = window.setTimeout(() => setStale("Прошло пять минут с момента проверки."), 300_000);
    return () => {
      window.removeEventListener("sbk-workspace-refresh", refresh);
      window.clearTimeout(timer);
    };
  }, [report, connected]);

  const run = async (change?: Edit) => {
    if (running.current || !connected || (change && (cannotSave || conflict || !report))) return;
    const controller = new AbortController();
    running.current = controller;
    setError("");
    setInfo("");
    setProgress("Сверяем данные…");
    const step = (title: string) => {
      if (running.current === controller) setProgress(title);
    };
    try {
      if (change && report) {
        const { item, kind, reason, until } = change;
        const decision =
          kind === "deferred"
            ? { kind, until }
            : kind === "rejected"
              ? { kind, reason: reason.trim() }
              : kind === "reopen"
                ? null
                : { kind };
        const result = await storeQualityDecision(root, report.ledger, item, decision, controller.signal, step);
        if (running.current !== controller) return;
        setReport(result.report);
        setStale("");
        if (result.conflict) {
          setError("Решение не записано. Ваш ввод сохранён ниже.");
          return;
        }
        setEdit(null);
        setInfo("Решение сохранено для проверенной версии. Карточка и разрешения не изменились.");
      } else {
        const next = await inspectQuality(root, controller.signal, step);
        if (running.current !== controller) return;
        setReport(next);
        setStale("");
        setPage(0);
      }
    } catch (reason) {
      if (running.current !== controller) return;
      if (controller.signal.aborted) setInfo("Проверка отменена. Данные не изменены.");
      else setError(reason instanceof Error ? reason.message : String(reason));
      if (report && !change) setStale("Обновить результаты не удалось.");
    } finally {
      if (running.current === controller) {
        running.current = null;
        setProgress("");
      }
    }
  };

  const today = todayLocal();
  const items = report?.findings ?? [];
  const status = (item: Finding) => decisionFor(report?.ledger ?? {}, item, today);
  const selected = filterFindings(items, filters).filter(
    (item) => state === "all" || (status(item)?.kind ?? "pending") === state,
  );
  const pending = items.filter((item) => !status(item)).length;
  const pages = Math.max(1, Math.ceil(selected.length / pageSize));
  const index = Math.min(page, pages - 1);
  const options: Record<keyof QualityFilters, [string, string][]> = {
    tool: Object.entries(moduleLabels),
    level: unique(items.map((i) => i.level)).map((v) => [v, v]),
    entity: unique(items.flatMap((i) => i.entities)).map((v) => [v, v]),
    owner: unique(items.flatMap((i) => i.owners)).map((v) => [v, v]),
    bid: [...new Map(items.flatMap((i) => i.bids.map((b) => [b.id, b.name] as const))).entries()],
  };
  const changed = edit && report?.findings.find((f) => f.id === edit.item.id);
  const currentDecision = changed ? status(changed) : undefined;
  const latestDecision = edit ? report?.ledger[edit.item.id] : undefined;
  const conflict = edit && (!changed || reviewChanged(edit.item, changed, edit.baseline, latestDecision));
  const readOnly = !workspace.editor || !!progress || !connected;
  const cannotSave = readOnly || !!stale || (edit?.kind === "reopen" && !currentDecision);
  const showActions = (item: Finding) =>
    setEdit({ item, baseline: report?.ledger[item.id], kind: status(item) ? "reopen" : "confirmed", reason: "", until: "" });

  return (
    <section className="surface quality-report" aria-label="Что проверить">
      <div className="quality-actions">
        <h2><ToolIcon name="search" />Что проверить</h2>
        <button type="button" className="secondary" disabled={!connected || !!progress} onClick={() => void run()}>
          {report ? "Обновить проверку" : "Проверить данные"}
        </button>
        {progress && progress !== "Сохраняем решение…" && (
          <button type="button" className="secondary small" onClick={() => running.current?.abort()}>
            Отменить проверку
          </button>
        )}
      </div>
      <p className="help-text">
        Договоры, кадры, контрагенты и связанные закупки. Проверка запускается вручную и не изменяет карточки.
      </p>
      {!connected && <p role="status">Для проверки нужен доступ к рабочей папке.</p>}
      {progress && (
        <p role="status" aria-live="polite">
          {progress}
        </p>
      )}
      {info && <p role="status">{info}</p>}
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {report && (
        <>
          <p>
            Проверено {new Date(report.checkedAt).toLocaleString("ru-RU")} · карточек {report.records} · требуют решения{" "}
            {pending} из {items.length}
          </p>
          <p className="help-text">
            {report.filesChecked
              ? `Путей к файлам — ${report.paths}. Проверены наличие и размер. Подпись и содержание требуют сверки с оригиналом.`
              : "В режиме предпросмотра проверить наличие файлов на диске нельзя."}
          </p>
          {stale && (
            <div className="notice warning" role="alert">
              {stale} Могли измениться суммы, состав команды, приложенные документы и допуск к закупкам. Обновите
              проверку.
            </div>
          )}
          {!workspace.editor && <p className="help-text">Режим просмотра. Для сохранения решения нужен редактор.</p>}
          {edit && (
            <div ref={editorForm} className="quality-editor">
              <strong>
                {edit.item.title} · {edit.item.field}
              </strong>
              <p>
                Решение относится только к этому замечанию. Исправление данных и разрешение на раскрытие оформляются в
                карточке.
              </p>
              {conflict && (
                <div className="notice warning" role="alert">
                  {changed ? (
                    <>
                      <span>Изменились данные или решение. Сверьте изменения перед сохранением.</span>
                      {(changed.value !== edit.item.value || changed.source !== edit.item.source) && (
                        <span>Было «{edit.item.value} · {edit.item.source}». Сейчас «{changed.value} · {changed.source}».</span>
                      )}
                      <span>
                        Текущее решение · {currentDecision ? states[currentDecision.kind] : states.pending}
                        {currentDecision?.kind === "deferred" && ` до ${currentDecision.until}`}
                        {currentDecision?.kind === "rejected" && ` · ${currentDecision.reason}`}
                      </span>
                    </>
                  ) : "Замечание больше не обнаружено. Закройте форму кнопкой «Отмена»."}
                </div>
              )}
              <label>
                Решение
                <select
                  value={edit.kind}
                  disabled={readOnly}
                  onChange={(e) => setEdit({ ...edit, kind: e.target.value as Edit["kind"] })}
                >
                  <option value="confirmed">Подтвердить исправление</option>
                  <option value="rejected">Отклонить с причиной</option>
                  <option value="deferred">Отложить до даты</option>
                  {(currentDecision || edit.kind === "reopen") && <option value="reopen">Вернуть на проверку</option>}
                </select>
              </label>
              {edit.kind === "rejected" && (
                <label>
                  Причина отклонения
                  <textarea
                    required
                    maxLength={500}
                    disabled={readOnly}
                    value={edit.reason}
                    onChange={(e) => setEdit({ ...edit, reason: e.target.value })}
                  />
                </label>
              )}
              {edit.kind === "deferred" && (
                <label>
                  Вернуться к проверке
                  <input
                    type="date"
                    disabled={readOnly}
                    required
                    value={edit.until}
                    onChange={(e) => setEdit({ ...edit, until: e.target.value })}
                  />
                </label>
              )}
              <div className="quality-actions">
                {conflict && changed && (
                  <button
                    className="secondary"
                    type="button"
                    disabled={cannotSave}
                    onClick={() => {
                      setEdit({ ...edit, item: changed, baseline: latestDecision });
                      setError("");
                    }}
                  >
                    Применить ввод к свежей версии
                  </button>
                )}
                <button type="button" disabled={cannotSave || !!conflict} onClick={() => void run(edit)}>
                  Сохранить решение
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!!progress}
                  onClick={() => {
                    setEdit(null);
                    setError("");
                  }}
                >
                  Отмена
                </button>
              </div>
            </div>
          )}
          {items.length > 0 && (
            <>
              <div className="quality-filters">
                {(Object.keys(options) as (keyof QualityFilters)[]).map((k) => (
                  <label key={k}>
                    {filterLabels[k]}
                    <select
                      value={filters[k] ?? ""}
                      onChange={(e) => {
                        setPage(0);
                        setFilters({ ...filters, [k]: e.target.value });
                      }}
                    >
                      <option value="">Все</option>
                      {filters[k] && !options[k].some(([v]) => v === filters[k]) && (
                        <option value={filters[k]}>Больше нет в выборке</option>
                      )}
                      {options[k].map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <label>
                  Решения
                  <select
                    value={state}
                    onChange={(e) => {
                      setPage(0);
                      setState(e.target.value as keyof typeof states);
                    }}
                  >
                    {Object.entries(states).map(([v, label]) => (
                      <option key={v} value={v}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="quality-actions">
                <span>
                  Найдено {selected.length} из {items.length}
                </span>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => {
                    setState("all");
                    setFilters({});
                    setPage(0);
                  }}
                >
                  Сбросить фильтры
                </button>
              </div>
            </>
          )}
          {!items.length ? (
            <p>По проверенным правилам замечаний нет.</p>
          ) : !selected.length ? (
            <p>Замечаний с такими фильтрами нет. Проверьте раздел и состояние решения.</p>
          ) : (
            <ol className="quality-findings">
              {selected.slice(index * pageSize, (index + 1) * pageSize).map((item) => {
                const decision = status(item);
                return (
                  <li key={item.id}>
                    <div className="quality-actions">
                      <span className={`status ${item.level === "Критично" ? "danger" : "neutral"}`}>{item.level}</span>
                      <span>
                        {moduleLabels[item.tool]} · {item.field}
                      </span>
                      <strong>{item.title}</strong>
                    </div>
                    <dl>
                      <div>
                        <dt>В карточке</dt>
                        <dd>{item.value}</dd>
                      </div>
                      <div>
                        <dt>Источник или расхождение</dt>
                        <dd>{item.source}</dd>
                      </div>
                      <div>
                        <dt>Влияние на заявку</dt>
                        <dd>{item.impact}</dd>
                      </div>
                      <div>
                        <dt>Что сделать</dt>
                        <dd>{item.action}</dd>
                      </div>
                    </dl>
                    {(item.entities.length > 0 || item.owners.length > 0) && (
                      <p className="help-text">{[...item.entities, ...item.owners].join(" · ")}</p>
                    )}
                    {decision && (
                      <p>
                        {states[decision.kind]} · {decision.at}
                        {decision.kind === "deferred" && ` до ${decision.until}`}
                        {decision.kind === "rejected" && ` · ${decision.reason}`}
                      </p>
                    )}
                    <div className="quality-actions">
                      {onOpen && (
                        <button
                          type="button"
                          className="secondary small"
                          disabled={!!progress}
                          onClick={() => item.tool==="procurement"&&item.field==="Срок подачи" ? onOpen(item.tool,item.recordId,"deadline"):onOpen(item.tool, item.recordId)}
                        >
                          Открыть карточку
                        </button>
                      )}
                      {workspace.editor && (
                        <button
                          type="button"
                          className="secondary small"
                          disabled={cannotSave || !!edit}
                          onClick={() => showActions(item)}
                        >
                          {decision ? "Изменить решение" : "Принять решение"}
                        </button>
                      )}
                      {onOpen &&
                        item.tool !== "procurement" &&
                        item.bids.map((b) => (
                          <button
                            type="button"
                            className="secondary small"
                            key={b.id}
                            disabled={!!progress}
                            onClick={() => onOpen("procurement", b.id)}
                          >
                            {b.name}
                          </button>
                        ))}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {pages > 1 && (
            <div className="quality-actions">
              <button type="button" className="secondary small" disabled={!index} onClick={() => setPage(index - 1)}>
                Назад
              </button>
              Страница {index + 1} из {pages}
              <button
                type="button"
                className="secondary small"
                disabled={index + 1 >= pages}
                onClick={() => setPage(index + 1)}
              >
                Далее
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
