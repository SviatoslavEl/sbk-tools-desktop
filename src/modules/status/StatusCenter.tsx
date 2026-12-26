import { fileSize } from "../../lib/fileSize";
import { ToolIcon } from "../../components/ToolIcon";
import { useCallback, useEffect, useRef, useState } from "react";
import { activityEvent, getActivities, markActivityErrorsRead, unreadErrors, type ActivityEntry } from "../../lib/activity";
import type { WorkspaceInfo } from "../../lib/storage";
import { readSharedBackupPolicy, type SharedBackupPolicySnapshot } from "../../lib/sharedWorkspace";
import { getWorkspaceHealth, type WorkspaceHealth } from "./health";
import { networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { editorStatus } from "../../lib/editorStatus";
import { backupSummary, describeBackupModules } from "./backupSummary";
import { Quality, type OpenQualityRecord } from "./Quality";
import "./status.css";

export function StatusCenter({ workspace, onSettings, onOpen: openRecord }: { workspace: WorkspaceInfo; onSettings: () => void; onOpen?: OpenQualityRecord }) {
  const network = useNetworkAccess();
  const [lastHealth, setHealth] = useState<WorkspaceHealth | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [activities, setActivities] = useState<ActivityEntry[]>(getActivities);
  const onOpen = useRef(activities);
  const [lastPolicy, setPolicy] = useState<SharedBackupPolicySnapshot | null>(null);
  const [policyError, setPolicyError] = useState("");
  const [interrupted, setInterrupted] = useState(false);
  const reconnecting = interrupted && network.phase === "connected";
  const health = reconnecting ? null : lastHealth;
  const policy = reconnecting ? null : lastPolicy;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const generation = useRef(0);
  const running = useRef(false);
  const refresh = useCallback(async () => {
    if (running.current || networkAccessIsPaused()) return;
    running.current = true; const token = generation.current; setLoading(true);
    try {
      const [next, backupPolicy] = await Promise.allSettled([getWorkspaceHealth(workspaceRef.current), readSharedBackupPolicy(workspace.root)]);
      if (token === generation.current && !networkAccessIsPaused()) {
        if (next.status === "fulfilled" && next.value.root === workspace.root) { setHealth(next.value); setError(""); }
        else setError(next.status === "rejected" ? String(next.reason) : "Получено состояние другой рабочей папки. Повторите проверку.");
        if (backupPolicy.status === "fulfilled") { setPolicy(backupPolicy.value); setPolicyError(""); }
        else { setPolicy(null); setPolicyError(String(backupPolicy.reason)); }
      }
    }
    catch (reason) { if (token === generation.current) setError(String(reason)); }
    finally {
      if (token === generation.current) {
        running.current = false;
        setLoading(false);
        if (!networkAccessIsPaused()) setInterrupted(false);
      }
    }
  }, [workspace.root]);
  useEffect(() => {
    if (network.phase !== "connected") {
      setLoading(false);
      setInterrupted(true);
      return;
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => {
      window.clearInterval(timer);
      generation.current++;
      running.current = false;
    };
  }, [refresh, network.phase]);
  useEffect(() => {
    const update = () => setActivities(getActivities());
    window.addEventListener(activityEvent, update);
    markActivityErrorsRead(onOpen.current);
    update();
    return () => window.removeEventListener(activityEvent, update);
  }, []);
  const latest = health?.backup.latest;
  const verification = health?.backup.verification;
  const receipt = verification?.receipt;
  const { full, stale, maxHours, warning } = backupSummary(health?.backup, policy, health?.editor.ownedByThisInstance ?? false);
  const editorUnknown = network.phase !== "connected" || !health || Boolean(error) || health.issues.some((issue) => issue.code === "editor-state-unknown" || issue.code === "root-unavailable");
  const editor = editorStatus(health ? { editor: health.editor.ownedByThisInstance, editorBusy: health.editor.busy, editorOwner: health.editor.owner ?? undefined, editorStateMessage: editorUnknown ? "Состояние неизвестно" : health.editor.message, writable: health.writable } : null);
  const backupsUnknown = network.phase !== "connected" || !health || Boolean(error) || health.issues.some((issue) => issue.code === "backup-list-unavailable" || issue.code === "root-unavailable" || issue.code === "preview");
  const folderUnknown = network.phase !== "connected" || !health || Boolean(error);
  const owner = health?.editor.owner;
  const ownerLabel = owner?.displayName?.trim() || owner?.userName?.trim() || (health?.editor.busy ? "Пользователь не определён" : "");
  const deviceLabel = !editor.device || !ownerLabel.toLocaleLowerCase().includes(editor.device.toLocaleLowerCase()) ? editor.deviceLabel : "";
  const sessionErrors = activities.filter((entry) => entry.status === "error").length;
  const unread = unreadErrors(activities).length;
  const sessionRunning = activities.filter((entry) => entry.status === "running").length;
  return <div className="module-stack status-center" data-workspace-viewer-allowed>
    <div className="status-toolbar"><p role="status">{network.phase !== "connected" ? "Связь с общей папкой приостановлена" : loading ? "Проверяем состояние…" : health ? `Проверено: ${new Date(health.checkedAt).toLocaleString("ru")}` : "Нет результатов проверки"}</p><button type="button" className="secondary" disabled={loading || network.phase !== "connected"} onClick={() => void refresh()}><ToolIcon name="status" width={16} height={16}/>Проверить сейчас</button><button type="button" className="secondary" onClick={onSettings}><ToolIcon name="settings" width={16} height={16}/>Настройки и резервные копии</button></div>
    {!reconnecting && error && <div className="notice error" role="alert"><strong>Свежая проверка не выполнена.</strong><span>{error}</span><span>Сведения ниже — последние полученные, не подтверждение текущего доступа.</span></div>}
    {health?.issues.map((issue) => <div key={issue.code} className={`notice ${issue.severity === "error" ? "error" : "warning"}`}>{issue.message}</div>)}
    <div className="status-grid">
      <section className="surface"><h2><ToolIcon name="folder" />Рабочая папка</h2><strong data-state={folderUnknown ? "unknown" : health.available ? "success" : "warning"}>{folderUnknown ? "Состояние неизвестно" : health.available ? "Доступна для чтения" : "Доступ не подтверждён"}</strong><p className="status-next-step">{folderUnknown || !health?.available ? "Проверьте связь с папкой в настройках." : "Можно просматривать последние полученные данные."}</p><details><summary>Путь и проверка доступа</summary><p className="status-path">{workspace.root}</p><p>Ответ папки: {!folderUnknown ? `${health.readLatencyMs} мс` : "—"}</p><p className="help-text">Чтение проверяется без записи. Права записи: {health?.writable ? "ранее подтверждены ОС" : "не подтверждены"}. Это не тест записи и не гарантия доступности сети.</p></details></section>
      <section className="surface"><h2><ToolIcon name="lock" />Редактирование базы</h2><strong data-state={editorUnknown ? "unknown" : health?.editor.ownedByThisInstance ? "success" : "neutral"}>{editorUnknown ? loading && !health ? "Проверяем…" : "Состояние неизвестно" : editor.label}</strong>{!editorUnknown && ownerLabel && <p className="status-owner">{ownerLabel}</p>}<p className="status-next-step">{editorUnknown ? "Обновите проверку перед сменой режима." : health?.editor.ownedByThisInstance ? "Изменения доступны в этом экземпляре." : health?.editor.busy ? "Для изменений обратитесь к текущему редактору." : "Включить режим редактора можно в настройках."}</p>{editor.detail && <p className="help-text">{editor.detail}</p>}<details><summary>Сведения о сеансе</summary>{editorUnknown && ownerLabel && <p>Последняя полученная запись: {ownerLabel}</p>}{deviceLabel && <p>{deviceLabel}</p>}{owner?.startedAt && <p>Сеанс с {new Date(owner.startedAt).toLocaleString("ru")}</p>}<p className="help-text">{health?.editor.message || workspace.accessMessage}</p></details></section>
      <section className="surface">
        <h2><ToolIcon name="archive" />Резервная копия</h2>
        <strong data-state={backupsUnknown ? "unknown" : latest && verification?.status === "verified" && !stale ? "success" : "warning"}>{backupsUnknown ? loading && !health ? "Проверяем…" : "Состояние неизвестно" : latest ? `Последний файл · ${new Date(latest.modifiedAt).toLocaleString("ru-RU")}` : "Копий не найдено"}</strong>
        <p className="status-next-step">{backupsUnknown ? "Обновите проверку, чтобы узнать состояние копий."
          : !latest ? "Создайте резервную копию в настройках."
          : receipt ? `Проверка редактором · ${new Date(receipt.checkedAt).toLocaleString("ru")} · ${verification?.status === "verified" ? "успешно" : "неполная копия"}`
          : "Целостность не подтверждена. Проверьте копию в настройках."}</p>
        {!backupsUnknown && receipt && <p>{receipt.check.modules.length} разделов · {receipt.check.files} файлов · вложений {receipt.check.attachments ?? "—"}</p>}
        {!backupsUnknown && receipt && verification?.status !== "verified" && <div role="alert" className="notice warning">{verification?.message}{!!receipt.check.missingLinks && ` Несовпадений — ${receipt.check.missingLinks}. ${describeBackupModules(Object.keys(receipt.check.missingByModule ?? {}), receipt.check.missingByModule)}`}</div>}
        {!backupsUnknown && full && <p>Последняя проверенная полная копия · снимок от {new Date(full.check.createdAt).toLocaleString("ru")}</p>}
        {!backupsUnknown && stale && <div className="notice warning" role="alert">Нет подтверждённой полной копии за {maxHours} ч. Обновление снимка базы её не заменяет.</div>}
        <details><summary>Файл, состав и ограничения проверки</summary>
          {latest && <><p className="status-path">{latest.fileName}</p><p>{fileSize(latest.sizeBytes)} · {latest.pinned === null ? "Закрепление неизвестно" : latest.pinned ? "Закреплена" : "Не закреплена"}</p></>}
          {receipt && <><p>Разделы и число записей · {describeBackupModules(receipt.check.modules, receipt.check.records)}</p><p>SHA-256 · {receipt.check.sha256}</p></>}
          {full && full.fileName !== latest?.fileName && <p>Полная копия · {full.fileName}. Проверена {new Date(full.checkedAt).toLocaleString("ru")}.</p>}
          <p className="help-text">{verification?.message || "Состояние проверки неизвестно"}</p>
          <p className="help-text">В архив не входят внешние файлы, незавершённые загрузки, локальные ключи и права доступа к рабочей папке.</p>
        </details>
      </section>
    </div>
    <Quality key={workspace.root} workspace={workspace} onOpen={openRecord} connected={network.phase==="connected"}/>
    <section className="surface status-backup-policy">
      <h2><ToolIcon name="archive"/>Автоматическое резервирование</h2>
      {!reconnecting && policyError ? <div className="notice error" role="alert">Политику не удалось прочитать. {policyError}. Новые автокопии и автоматическая ротация приостанавливаются до восстановления доступа.</div> : policy ? <>
        <strong>{network.phase !== "connected" ? "Приостановлено до восстановления связи" : policy.policy.backupHours > 0 ? `Каждые ${policy.policy.backupHours} ч` : "Выключено"}</strong>
        <p>{policy.source === "shared" ? "Общая политика папки" : "Только локальная настройка · общая политика не задана"} · {policy.policy.protection ? "Защита паролем" : "Без шифрования"}{health?.backup.mirrorEnabled && " · дополнительное хранение включено"}</p>
        <p>Последняя успешная автокопия · {policy.policy.lastSuccessAt ? new Date(policy.policy.lastSuccessAt).toLocaleString("ru") : "не зафиксирована"}.</p>
        {network.phase === "connected" && warning && <div className="notice warning" role="alert">{warning}</div>}
        {policy.policy.lastError && <div className="notice error" role="alert">Последняя ошибка · {policy.policy.lastError}</div>}
        <details><summary>Попытки и сроки хранения</summary>
          <p>Последняя попытка · {policy.policy.lastAttemptAt ? new Date(policy.policy.lastAttemptAt).toLocaleString("ru") : "нет данных"}.</p>
          <p className="help-text">В рабочей папке хранится до {policy.policy.retentionCount} незакреплённых копий за {policy.policy.retentionDays} дн. Закреплённые и последняя проверенная полная копия сохраняются. Настройки меняет редактор.</p>
        </details>
      </> : <p>{network.phase !== "connected" ? "Общая политика недоступна до восстановления связи." : "Читаем политику…"}</p>}
    </section>
    <section className="surface">
      <div className="inline-heading"><h2><ToolIcon name="status"/>Операции этого сеанса</h2>
        {unread > 0 && <button type="button" className="secondary small" onClick={() => markActivityErrorsRead(activities)}>Отметить прочитанными ({unread})</button>}
      </div>
      <p>{sessionRunning ? `Выполняется: ${sessionRunning} · ` : ""}{sessionErrors ? `Ошибок: ${sessionErrors} · ${unread ? "Новых: " + unread : "Все прочитаны"}` : activities.length ? "Ошибок не зафиксировано" : "Зафиксированных операций пока нет."}</p>{activities.length > 0 && <ol className="activity-list">{[...activities].reverse().map((entry) => <li key={entry.id}><span className={`status ${entry.status === "error" && !entry.read ? "danger" : entry.status === "success" ? "success" : "neutral"}`}>{entry.status === "running" ? "Выполняется" : entry.status === "success" ? "Завершено" : entry.read ? "Ошибка · прочитано" : "Новая ошибка"}</span><div><strong>{entry.label}</strong><small>{new Date(entry.startedAt).toLocaleTimeString("ru")}</small>{entry.message && <p>{entry.message}</p>}</div></li>)}</ol>}<details><summary>О журнале операций</summary><p className="help-text">Журнал находится только в памяти этого экземпляра и очищается при смене рабочей папки или перезапуске. Это не общий журнал действий сотрудников.</p></details></section>
  </div>;
}
