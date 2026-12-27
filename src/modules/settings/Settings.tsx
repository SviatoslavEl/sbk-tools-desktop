import { writeClipboardText } from "../../lib/clipboard";
import { confirmAction } from "../../lib/confirmAction";
import { formatRussianCount } from "../../lib/russianCount";
import { fileSize } from "../../lib/fileSize";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { DeviceHub } from "../collaboration/Collaboration";
import { useRecords } from "../../hooks/useRecords";
import packageInfo from "../../../package.json";
import { chooseDirectory, chooseOpenPath } from "../../lib/files";
import {
  auditAttachments,
  createBackup,
  createEncryptedBackup,
  deleteBackup,
  getWorkspaceInfo,
  listBackups,
  pruneHistory,
  restoreBackup,
  restoreEncryptedBackup,
  rotateBackups,
  setBackupPinned,
  setBackupSessionPassword,
  setWorkspaceLocation,
  setWorkspaceAccessPassword,
  switchWorkspaceMode,
  verifyBackup,
  verifyEncryptedBackup,
  type BackupInfo,
  type BackupListItem,
  type WorkspaceInfo,
} from "../../lib/storage";
import {
  readAccessTimers,
  readSharedBackupPolicy,
  saveAccessTimers,
  saveSharedBackupPolicy,
  type AccessTimers,
  type SharedBackupPolicySnapshot,
} from "../../lib/sharedWorkspace";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { workspacePasswordError, workspacePasswordHint } from "./passwordPolicy";
import { BackupActivity, type BackupTask } from "./BackupActivity";
import { OwnerPanel } from "./OwnerPanel";
import { editorStatus, unavailableWorkspaceInfo } from "../../lib/editorStatus";
import { applicationBuild } from "../../lib/buildInfo";
import "./settings.css";

const releaseConfirmed = "Ваш сеанс редактора завершён.";

const sections = [
  ["workspace", "Рабочая папка", "folder"],
  ["devices", "Мои устройства", "devices"],
  ["backups", "Резервные копии", "archive"],
  ["interface", "Интерфейс", "dashboard"],
  ["advanced", "Обслуживание", "status"],
] as const;
export type SettingsSection = (typeof sections)[number][0];

interface AppSettings {
  expiryDays: 30 | 60 | 90;
  collapsedSidebar: boolean;
  historyLimit: 25 | 50 | 100 | 200;
}

export function Settings({
  section: controlledSection,
  onSectionChange,
  collapsed,
  onCollapsed,
  workspace,
  onWorkspaceChange: setWorkspace,
  onOpenIntelligence,
}: {
  section?: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
  collapsed: boolean;
  onCollapsed: (value: boolean) => void;
  workspace: WorkspaceInfo;
  onWorkspaceChange: (value: WorkspaceInfo) => void;
  onOpenIntelligence?: () => void;
}) {
  const workspaceAccess = useWorkspaceAccess();
  const store = useRecords<AppSettings>("settings");
  const [accessBusy, setAccessBusy] = useState(false);
  const [localSection, setLocalSection] = useState<SettingsSection>("workspace");
  const section = controlledSection ?? localSection;
  const setSection = onSectionChange ?? setLocalSection;
  const devicesVisible = section === "devices";
  const [backupTask, setBackupTask] = useState<BackupTask | null>(null);
  const [backupLoading, setBackupLoading] = useState(true);
  const [backupError, setBackupError] = useState("");
  const [verificationMessage, setVerificationMessage] = useState("");
  const [verification, setVerification] = useState<{ path: string; at: string; viewer: boolean } | null>(null);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const maintenanceOperation = useRef(false);
  const accessOperation = useRef(false);
  const [ownerPanelExpanded, setOwnerPanelExpanded] = useState(false);
  const ownerPanelRef = useRef<HTMLDivElement | null>(null);
  const editor = editorStatus(workspace);
  const openOwnerPanel = () => {
    setOwnerPanelExpanded(true);
    ownerPanelRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    ownerPanelRef.current?.querySelector<HTMLButtonElement>(".owner-panel-toggle")?.focus({ preventScroll: true });
  };
  useEffect(() => setOwnerPanelExpanded(false), [workspace.root, section]);
  const [message, setMessage] = useState("");
  const [accessMessage, setAccessMessage] = useState("");
  useEffect(() => {
    setAccessMessage((previous) => previous === releaseConfirmed ? "" : previous);
  }, [workspace.root, workspace.editor, workspace.editorOwner?.startedAt]);
  const [restorePath, setRestorePath] = useState("");
  const [backups, setBackups] = useState<BackupListItem[]>([]);
  const [retention, setRetention] = useState(10);
  const [retentionDays, setRetentionDays] = useState(180);
  const [encryptBackup, setEncryptBackup] = useState(false);
  const [backupPassword, setBackupPassword] = useState("");
  const [protectedSchedule, setProtectedSchedule] = useState(false);
  const [schedulePassword, setSchedulePassword] = useState("");
  const [scheduleRepeat, setScheduleRepeat] = useState("");
  const [mirror, setMirror] = useState("");
  useEffect(() => {
    setRestorePath("");
    setBackupPassword("");
    setSchedulePassword("");
    setScheduleRepeat("");
    setMirror("");
  }, [workspace.root, workspaceAccess.editor]);
  const [workspacePassword, setWorkspacePassword] = useState("");
  const [newWorkspacePassword, setNewWorkspacePassword] = useState("");
  useEffect(() => {
    // Hidden sections stay mounted. Never carry either credential across
    // folders, access changes or a trip to another settings section.
    setWorkspacePassword("");
    setNewWorkspacePassword("");
  }, [workspace.root, workspace.editor, workspace.accessControlled, workspace.editorOwner?.startedAt, editor.canAcquire, section]);
  const currentWorkspacePasswordError = workspacePassword
    ? workspacePasswordError(workspacePassword)
    : "";
  const validCurrentPassword = Boolean(workspacePassword) && !currentWorkspacePasswordError;
  const newWorkspacePasswordError = newWorkspacePassword
    ? workspacePasswordError(newWorkspacePassword)
    : "";
  const [accessTimers, setAccessTimers] =
    useState<AccessTimers>(readAccessTimers);
  const [backupPolicy, setBackupPolicy] = useState<SharedBackupPolicySnapshot | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);
  const [policyError, setPolicyError] = useState("");
  const policyLoad = useRef(0);
  const expiryDays =
    store.records.find((record) => record.title === "application")?.payload
      .expiryDays || 60;
  const historyLimit =
    store.records.find((record) => record.title === "application")?.payload
      .historyLimit || 100;
  const reloadBackups = async () => {
    setBackupLoading(true);
    try { setBackups(await listBackups()); setBackupError(""); }
    catch { setBackupError("Не удалось обновить список резервных копий. Показаны последние полученные сведения."); }
    finally { setBackupLoading(false); }
  };
  const latestBackup = [...backups].sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))[0];
  const runMaintenance = async (action: () => Promise<void>) => {
    if (maintenanceOperation.current) return;
    maintenanceOperation.current = true; setMaintenanceBusy(true);
    try { await action(); }
    catch (reason) { setMessage(`Ошибка: ${String(reason)}`); }
    finally { maintenanceOperation.current = false; setMaintenanceBusy(false); }
  };
  const loadBackupPolicy = async () => {
    const generation = ++policyLoad.current;
    setPolicyLoading(true);
    setPolicyError("");
    try {
      const next = await readSharedBackupPolicy(workspace.root);
      if (generation !== policyLoad.current) return;
      setBackupPolicy(next);
      setProtectedSchedule(next.policy.protection === "session-password");
      setAccessTimers((current) => ({ ...current, backupHours: next.policy.backupHours }));
      setRetention(next.policy.retentionCount);
      setRetentionDays(next.policy.retentionDays);
    } catch (error) {
      if (generation === policyLoad.current) {
        setBackupPolicy(null);
        setPolicyError(`Не удалось прочитать общую политику резервирования: ${String(error)}`);
      }
    } finally { if (generation === policyLoad.current) setPolicyLoading(false); }
  };
  useEffect(() => {
    const timers = readAccessTimers(workspace.root);
    setAccessTimers(timers);
    setRetention(timers.retentionCount);
    setRetentionDays(timers.retentionDays);
    setBackupPolicy(null);
    void loadBackupPolicy();
    setVerification(null);
    setVerificationMessage("");
    void reloadBackups();
    return () => { policyLoad.current += 1; };
  }, [workspace.root]);
  const updateAccessTimers = (next: AccessTimers) => {
    // Refresh cadence is device-local. Unsaved shared backup fields must not be
    // persisted as a side effect of changing this unrelated preference.
    saveAccessTimers({ ...readAccessTimers(workspace.root), refreshSeconds: next.refreshSeconds }, workspace.root);
    setAccessTimers(next);
  };
  const saveBackupPolicy = () => runMaintenance(async () => {
    if (!workspaceAccess.editor || policyLoading || policyError || !backupPolicy) return;
    const wasProtected = backupPolicy.policy.protection === "session-password";
    if (protectedSchedule) {
      if (Array.from(schedulePassword).length < 10 || schedulePassword !== scheduleRepeat)
        throw new Error("Дважды введите один пароль длиной от 10 символов. Настройки не изменены.");
      await setBackupSessionPassword(schedulePassword, mirror);
      setSchedulePassword("");
      setScheduleRepeat("");
    } else if (wasProtected && !(await confirmAction("Новые автоматические и страховочные копии всех редакторов будут создаваться без шифрования. Отключить защиту?"))) return;
    const next = await saveSharedBackupPolicy(workspace.root, {
      backupHours: accessTimers.backupHours, retentionCount: retention, retentionDays,
      ...(protectedSchedule ? { protection: "session-password" as const, ...(!wasProtected ? { lastSuccessAt: 0, lastBackupPath: "" } : {}), lastAttemptAt: 0, lastError: "" }
        : wasProtected ? { protection: undefined, lastAttemptAt: 0, lastError: "" } : {}),
    });
    if (wasProtected && !protectedSchedule) await setBackupSessionPassword("");
    setBackupPolicy(next);
    setMessage("Общая политика резервирования сохранена. Она действует для этой рабочей папки на всех компьютерах.");
  });
  const refreshWorkspace = async () => {
    try {
      const next = await getWorkspaceInfo();
      setWorkspace(next);
      return next;
    } catch (error) {
      setWorkspace(unavailableWorkspaceInfo(workspace));
      throw error;
    }
  };
  const runAccessOperation = async (action: () => Promise<void>) => {
    if (accessOperation.current) return;
    accessOperation.current = true;
    setAccessBusy(true);
    try { await action(); }
    catch (reason) {
      setAccessMessage(`Ошибка доступа: ${String(reason)}`);
      try { await refreshWorkspace(); } catch { /* Keep access blocked until status recovers. */ }
    } finally { accessOperation.current = false; setAccessBusy(false); }
  };
  const changeWorkspaceMode = (toEditor: boolean) => runAccessOperation(async () => {
    const requestedOwnRetry = !toEditor && Boolean(workspace.editorCleanupPending);
    const current = await refreshWorkspace();
    if (current.root !== workspace.root) throw new Error("Рабочая папка изменилась. Проверьте путь и повторите вход.");
    // The status request itself retries pending cleanup. Do not turn its
    // successful result into a spurious "editor changed" failure.
    if (requestedOwnRetry && !current.editor && !current.editorCleanupPending) {
      setWorkspacePassword("");
      setAccessMessage(editorStatus(current).unknown ? "" : releaseConfirmed);
      return;
    }
    const currentStatus = editorStatus(current);
    const retryingOwnRelease = !toEditor && Boolean(current.editorCleanupPending);
    if ((!retryingOwnRelease && currentStatus.unknown) || (toEditor && (!currentStatus.canAcquire || current.editorCleanupPending)) || (!toEditor && !current.editor && !retryingOwnRelease)) {
      throw new Error(currentStatus.unknown ? currentStatus.text : "Режим редактора уже занят или изменился. Дождитесь обновления статуса.");
    }
    const validationError = current.accessControlled ? workspacePasswordError(workspacePassword) : "";
    if (validationError) {
      setAccessMessage(`Недопустимый пароль: ${validationError} ${workspacePasswordHint}`);
      return;
    }
    setAccessMessage(toEditor ? "Входим в режим редактора…" : "Завершаем сеанс редактора…");
    setWorkspacePassword("");
    setNewWorkspacePassword("");
    await switchWorkspaceMode(toEditor, current.accessControlled ? workspacePassword : "");
    const next = await refreshWorkspace();
    if (toEditor && (!next.editor || editorStatus(next).unknown)) {
      setAccessMessage("Вход в режим редактора не подтверждён. Проверьте доступ к рабочей папке.");
      return;
    }
    // The live status above already reflects the current editor. A separate
    // copy of it would go stale as soon as another user switches modes.
    const released = requestedOwnRetry && !next.editor && !next.editorCleanupPending && !editorStatus(next).unknown;
    setAccessMessage(released ? releaseConfirmed : "");
  });
  const saveWorkspacePassword = () => runAccessOperation(async () => {
    const current = await refreshWorkspace();
    if (current.root !== workspace.root) throw new Error("Рабочая папка изменилась. Проверьте путь перед сменой пароля.");
    if (!current.editor || editorStatus(current).unknown) throw new Error("Для смены пароля требуется подтверждённый режим редактора.");
    const validationError = workspacePasswordError(newWorkspacePassword);
    if (validationError) {
      setAccessMessage(`Недопустимый новый пароль: ${validationError} ${workspacePasswordHint}`);
      return;
    }
    if (current.accessControlled) {
      const currentValidationError = workspacePasswordError(workspacePassword);
      if (currentValidationError) {
        setAccessMessage(`Недопустимый текущий пароль: ${currentValidationError} ${workspacePasswordHint}`);
        return;
      }
    }
    setAccessMessage("Сохраняем пароль рабочей папки…");
    await setWorkspaceAccessPassword(workspacePassword, newWorkspacePassword);
    await refreshWorkspace();
    setWorkspacePassword(""); setNewWorkspacePassword("");
    setAccessMessage("Пароль рабочей папки сохранён.");
  });
  const refreshSettings = () => runAccessOperation(async () => {
    setMessage("Обновляем сведения об общей папке…");
    try {
      await refreshWorkspace();
      const nextBackups = await listBackups();
      setBackups(nextBackups);
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
      setMessage("Статус общей папки и список резервных копий обновлены.");
    } catch (error) {
      setMessage("Обновление не завершено. Показаны последние полученные сведения о резервных копиях.");
      throw error;
    }
  });

  const saveSettings = async (patch: Partial<AppSettings>) => {
    const existing = store.records.find(
      (record) => record.title === "application",
    );
    await store.save(
      "application",
      {
        expiryDays,
        historyLimit,
        collapsedSidebar: collapsed,
        ...existing?.payload,
        ...patch,
      },
      existing?.id,
      existing?.updatedAt,
    );
  };
  const backup = async () => {
    setMessage("");
    setBackupTask({ operation: "create", startedAt: performance.now() });
    try {
      const result: BackupInfo = encryptBackup
        ? await createEncryptedBackup(backupPassword)
        : await createBackup();
      setVerification(null);
      setVerificationMessage("");
      setMessage(
        `Резервная копия создана: ${result.fileName} (${fileSize(result.sizeBytes)})`,
      );
      setBackupPassword("");
      reloadBackups();
    } catch (reason) {
      setMessage(`Ошибка: ${String(reason)}`);
    } finally {
      setBackupTask(null);
    }
  };
  const verify = async (path: string) => {
    setMessage("");
    setVerificationMessage("");
    setBackupTask({ operation: "verify", startedAt: performance.now() });
    setVerification(null);
    try {
      const result = path.toLowerCase().endsWith(".enc")
        ? await verifyEncryptedBackup(path, backupPassword)
        : await verifyBackup(path);
      const summary = `${result.modules ? result.modules.length + " разделов, " : ""}${result.files} файлов, после распаковки ${fileSize(result.unpackedBytes)}.`;
      setVerificationMessage(result.missingLinks
        ? `Ошибка комплектности. ${summary} Отсутствующих или изменённых вложений — ${result.missingLinks}. Сверьте исходные документы.`
        : `Копия проверена: ${summary} Повреждений не обнаружено.`);
      setVerification({ path, at: new Date().toLocaleString("ru-RU"), viewer: !workspaceAccess.editor });
    } catch (reason) {
      setVerificationMessage(`Ошибка проверки: ${String(reason)}`);
    } finally {
      setBackupTask(null);
    }
  };
  const selectBackup = async (action: "verify" | "restore") => {
    const path = await chooseOpenPath("Выберите резервную копию", ["sbkbackup", "enc"]);
    if (!path) return;
    if (action === "verify") await verify(path);
    else setRestorePath(path);
  };
  const restore = async () => {
    const path = restorePath;
    setMessage("");
    setBackupTask({ operation: "restore", startedAt: performance.now() });
    try {
      if (path.toLowerCase().endsWith(".enc"))
        await restoreEncryptedBackup(path, backupPassword);
      else await restoreBackup(path);
      setBackupPassword("");
      setRestorePath("");
      setMessage("Данные восстановлены. Перезагружаем приложение…");
      window.setTimeout(() => window.location.reload(), 350);
    } catch (reason) {
      setMessage(`Восстановление не выполнено: ${String(reason)}`);
      throw reason;
    } finally {
      setBackupTask(null);
    }
  };
  const selectWorkspace = async () => {
    const path = await chooseDirectory("Выберите папку для переносимых данных");
    if (!path) return;
    try {
      const next = await setWorkspaceLocation(path);
      setMessage(
        `Новая рабочая папка: ${next}. Перезапустите приложение; текущие данные автоматически не переносятся.`,
      );
    } catch (reason) {
      setMessage(`Ошибка: ${String(reason)}`);
    }
  };
  const checkAttachments = async (remove = false) => {
    setMessage(
      remove
        ? "Удаляем только неподключённые вложения…"
        : "Проверяем вложения…",
    );
    try {
      const result = await auditAttachments(remove);
      setMessage(
        remove
          ? `Очистка завершена: удалено ${result.removedFiles} файлов (${fileSize(result.orphanedBytes)}).`
          : `Проверка завершена: ${result.storedFiles} файлов, неподключённых — ${result.orphanedFiles} (${fileSize(result.orphanedBytes)}).`,
      );
    } catch (reason) {
      setMessage(`Ошибка проверки вложений: ${String(reason)}`);
    }
  };

  return (
    <div className="module-stack settings-module">
      <nav className="settings-sections" aria-label="Разделы настроек" data-network-offline-allowed>
        {sections.map(([id, label, icon]) => (
          <button type="button" key={id} aria-pressed={section === id} onClick={() => setSection(id)}
            title={id === "devices" ? "RustDesk, EnotDesk и совместная работа" : undefined}>
            <ToolIcon name={icon} width={17} height={17} />
            {label}
          </button>
        ))}
      </nav>
      {devicesVisible && (
        <section aria-label="Мои устройства" data-workspace-viewer-allowed>
          <DeviceHub key={workspace.root} />
        </section>
      )}
      {backupTask && backupTask.operation !== "restore" && <BackupActivity {...backupTask} />}
      {message && <div className={`notice ${/Ошибка|не выполнено|не завершено|Не удалось/.test(message) ? "error" : "neutral"}`} role="status">{message}</div>}
      {store.error && <div className="notice error" role="alert"><span>Настройки не прочитаны: {store.error}. Их изменение остановлено, чтобы не заменить сохранённые значения.</span><button type="button" onClick={() => void store.reload()}>Повторить загрузку настроек</button></div>}
      <div className="settings-grid" hidden={devicesVisible}>
      <section className="surface" hidden={section !== "workspace"}>
        <div className="surface-title">
          <h2><ToolIcon name="folder" className="settings-badge folder" />Общая рабочая папка</h2>
          <span
            className={`status ${workspaceAccess.editor ? "success" : "neutral"}`}
          >
            {workspaceAccess.editor ? "✎ Редактор" : "◉ Просмотр"}
          </span>
        </div>
        <div className="surface-body">
          <div className="settings-row">
            <span>Режим хранения</span>
            <strong>
              {workspace?.portable
                ? "Рядом с приложением"
                : "Выбранная или сетевая папка"}
            </strong>
          </div>
          <div className="settings-row path-row">
            <span>Путь</span>
            <strong>{workspace?.root || "Определяем…"}</strong>
          </div>
          <div className="settings-row">
            <span>Доступ</span>
            <strong>
              {workspaceAccess.message ||
                workspace?.accessMessage ||
                "Проверяем…"}
            </strong>
          </div>
          <div className="settings-row editor-presence" aria-live="polite">
            <span>Сеанс редактора</span>
            <strong>
              {editor.label}
              {!editor.unknown && editor.occupied && <small>{editor.text}</small>}
              {editor.deviceLabel && <small>{editor.deviceLabel}</small>}
              {workspace.editorOwner?.startedAt && <small>с {new Date(workspace.editorOwner.startedAt).toLocaleString("ru-RU")}</small>}
              {editor.detail && <small>{editor.detail}</small>}
            </strong>
          </div>
          {workspace.editorCleanupPending && <div className="notice warning" role="alert"><strong>Освобождение своего сеанса не завершено</strong><span>{workspace.editorCleanupMessage || "Запись запрещена. Восстановите подключение к сетевой папке и повторите освобождение. Идентификатор вашего сеанса сохранён для повторной попытки."}</span></div>}
          {!workspace.editor && !workspace.editorCleanupPending && (editor.occupied || editor.unknown) && <div className="notice warning" id="workspace-editor-access-help" role="status"><span>{editor.unknown ? `${editor.text}. Вход заблокирован до подтверждения состояния общей папки.` : workspace.editorOwner ? `Вход заблокирован: зафиксирован сеанс ${editor.text}. Свяжитесь с пользователем и уточните, работает ли его приложение; при необходимости попросите перейти в просмотр или закрыть программу.` : "Вход заблокирован: сеанс занят, но пользователь не определён. Обновите сведения и проверьте доступ к общей папке."} Ввод пароля не освобождает чужой сеанс. Статус обновляется автоматически.</span><button type="button" className="link-button" data-workspace-viewer-allowed aria-controls="workspace-owner-panel" onClick={openOwnerPanel}>Открыть управление сеансом</button><small>{workspace.ownerConfigured ? "Восстановление после сбоя выполняет владелец с отдельным паролем, только после подтверждения закрытия всех редакторов." : "Владелец этой папки ещё не настроен. Обратитесь к ответственному за папку; не удаляйте служебные файлы блокировки вручную."}</small></div>}
          {!workspace.writable && <p className="help-text">Вход в режим редактирования недоступен: нет прав записи в рабочую папку. Проверьте доступ к ней.</p>}
          <fieldset className="settings-form workspace-password-controls" aria-busy={accessBusy} aria-describedby={!workspace.editor && !workspace.editorCleanupPending && (editor.occupied || editor.unknown) ? "workspace-editor-access-help" : undefined} disabled={accessBusy || !workspace.writable || (!workspace.editorCleanupPending && (editor.unknown || (!workspace.editor && !editor.canAcquire)))}>
            {workspace?.accessControlled ? <>
              <label>Пароль рабочей папки<input type="password" autoComplete="current-password" aria-invalid={Boolean(currentWorkspacePasswordError)} aria-describedby="workspace-password-hint" value={workspacePassword}
                onChange={(event) => setWorkspacePassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing || !validCurrentPassword || !editor.canAcquire || accessBusy) return;
                  event.preventDefault();
                  void changeWorkspaceMode(true);
                }} />{currentWorkspacePasswordError && <small className="field-error">{currentWorkspacePasswordError}</small>}</label>
              <p className="help-text" id="workspace-password-hint">{workspacePasswordHint}</p>
              <div className="button-row">
                <button className="primary" type="button" disabled={!validCurrentPassword || (!workspace.editorCleanupPending && !workspace.editor && !editor.canAcquire)} onClick={() => void changeWorkspaceMode(!workspace.editor && !workspace.editorCleanupPending)}>{workspace.editorCleanupPending ? "Повторить освобождение своего сеанса" : workspace.editor ? "Перейти в режим просмотра" : "Войти в режим редактирования"}</button>
              </div>
              {workspace?.editor && <><label>Новый пароль<input type="password" autoComplete="new-password" aria-invalid={Boolean(newWorkspacePasswordError)} value={newWorkspacePassword} onChange={(event) => setNewWorkspacePassword(event.target.value)} />{newWorkspacePasswordError && <small className="field-error">{newWorkspacePasswordError}</small>}</label><button className="secondary" type="button" disabled={!validCurrentPassword || !newWorkspacePassword || Boolean(newWorkspacePasswordError)} onClick={() => void saveWorkspacePassword()}>Сменить пароль</button></>}
            </> : workspace.editorCleanupPending ? <><p className="help-text">Повторная попытка касается только сеанса этого экземпляра. Чужие права и пароли не меняются.</p><button className="secondary" type="button" onClick={() => void changeWorkspaceMode(false)}>Повторить освобождение своего сеанса</button></> : workspace?.editor ? <>
              <label>Новый пароль рабочей папки<input type="password" autoComplete="new-password" aria-invalid={Boolean(newWorkspacePasswordError)} aria-describedby="new-workspace-password-hint" value={newWorkspacePassword} onChange={(event) => setNewWorkspacePassword(event.target.value)} placeholder="От 6 до 128 символов" />{newWorkspacePasswordError && <small className="field-error">{newWorkspacePasswordError}</small>}</label>
              <p className="help-text" id="new-workspace-password-hint">{workspacePasswordHint}</p>
              <button className="primary" type="button" disabled={!newWorkspacePassword || Boolean(newWorkspacePasswordError)} onClick={() => void saveWorkspacePassword()}>Включить вход по паролю</button>
              <button className="secondary" type="button" onClick={() => void changeWorkspaceMode(false)}>Перейти в режим просмотра</button>
            </> : <>{editor.canAcquire && <p className="help-text">Можно включить редактирование без перезапуска программы.</p>}<button className="primary" type="button" disabled={!editor.canAcquire} onClick={() => void changeWorkspaceMode(true)}>Войти в режим редактирования</button></>}
          </fieldset>
          {accessBusy && <p className="help-text" role="status">Проверяем и обновляем доступ…</p>}
          {accessMessage && <div className="notice" role="status">{accessMessage}</div>}
          <div className="settings-row">
            <span>Версия базы</span>
            <strong>{workspace?.schemaVersion || "—"}</strong>
          </div>
          <div className="settings-row">
            <span>Свободно</span>
            <strong>
              {workspace?.freeSpaceBytes
                ? `${(workspace.freeSpaceBytes / 1024 / 1024 / 1024).toFixed(1)} ГБ`
                : "—"}
            </strong>
          </div>
          <button
            className="secondary"
            type="button"
            disabled={accessBusy}
            onClick={() => void runAccessOperation(selectWorkspace)}
          >
            Подключить папку
          </button>
          <p className="help-text">
            Каждый экземпляр открывает защищённую общую папку в режиме просмотра.
            Редактирование включается вручную по общему паролю. Одновременно
            редактирует только один пользователь. При сетевой ошибке освобождение может потребовать повторной попытки; до подтверждения запись запрещена.
          </p>
          <details className="settings-technical">
            <summary>Технические требования к сетевой папке</summary>
            <span>
              SMB/NFS-хранилище должно поддерживать межмашинные блокировки
              файлов и атомарное переименование. Если администратор отключил эти
              механизмы, прямую общую базу использовать нельзя.
            </span>
          </details>
        </div>
      </section>
      <section className="surface" hidden={section !== "workspace"}>
        <div className="surface-title">
          <h2><ToolIcon name="status" className="settings-badge sync" />Обновление данных</h2>
        </div>
        <div className="surface-body settings-form">
          <label>
            Обновлять данные из общей папки
            <select
              value={accessTimers.refreshSeconds}
              onChange={(event) =>
                updateAccessTimers({
                  ...accessTimers,
                  refreshSeconds: Number(event.target.value),
                })
              }
            >
              <option value="0">только вручную</option>
              <option value="15">каждые 15 секунд</option>
              <option value="30">каждые 30 секунд</option>
              <option value="60">каждую минуту</option>
              <option value="300">каждые 5 минут</option>
            </select>
          </label>
          <div className="button-row">
            <button
              className="secondary"
              type="button"
              disabled={accessBusy}
              onClick={() => void refreshSettings()}
            >
              Обновить сейчас
            </button>
          </div>
          <p className="help-text">
            Обновление получает изменения коллег из общей папки. Оно не создаёт резервную копию и не меняет режим доступа.
          </p>
        </div>
      </section>
      <section className="surface" data-workspace-mutation hidden={section !== "interface"}>
        <div className="surface-title">
          <h2><ToolIcon name="dashboard" className="settings-badge dashboard" />Интерфейс и история</h2>
        </div>
        <fieldset className="surface-body settings-form settings-interface-fields" disabled={!workspaceAccess.editor || maintenanceBusy || store.loading || Boolean(store.error)}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={collapsed}
              onChange={(event) => {
                onCollapsed(event.target.checked);
                void runMaintenance(() => saveSettings({ collapsedSidebar: event.target.checked }));
              }}
            />{" "}
            Сворачивать навигацию до значков
          </label>
          <label>
            Предупреждать об истечении документов
            <select
              value={expiryDays}
              onChange={(event) =>
                void runMaintenance(() => saveSettings({
                  expiryDays: Number(
                    event.target.value,
                  ) as AppSettings["expiryDays"],
                }))
              }
            >
              <option value="30">за 30 дней</option>
              <option value="60">за 60 дней</option>
              <option value="90">за 90 дней</option>
            </select>
          </label>
          <label>
            Версий на одну запись
            <select
              value={historyLimit}
              onChange={(event) => {
                const limit = Number(
                  event.target.value,
                ) as AppSettings["historyLimit"];
                void runMaintenance(async () => {
                  if (!(await confirmAction(`Хранить не более ${limit} версий на запись? Более старые версии будут удалены. Текущие записи останутся без изменений.`))) return;
                  await saveSettings({ historyLimit: limit });
                  const removed = await pruneHistory(limit);
                  setMessage(
                    `Ограничение истории применено: удалено старых версий — ${removed}.`,
                  );
                });
              }}
            >
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </select>
          </label>
        </fieldset>
      </section>
      <section className="surface" hidden={section !== "advanced"}>
        <div className="surface-title">
          <h2><ToolIcon name="intelligence" className="settings-badge intelligence" />Подключения ИИ</h2>
          <span className="status neutral">В разделе «ИИ-помощник»</span>
        </div>
        <div className="surface-body">
          <p>Подключения к модели на этом компьютере, серверу в локальной сети и внешнему сервису настраиваются в разделе «ИИ-помощник».</p>
          {onOpenIntelligence && <button className="secondary" type="button" onClick={onOpenIntelligence}>Открыть ИИ-помощника</button>}
          <p className="help-text">
            Материал отправляется только по вашей команде выбранному подключению.
            Ключ хранится только в памяти текущего сеанса; общая база его не получает.
          </p>
        </div>
      </section>
      <section className="surface" hidden={section !== "backups"}>
        <div className="surface-title">
          <h2><ToolIcon name="lock" className="settings-badge lock" />Создание и защита копий</h2>
        </div>
        <div className="surface-body settings-form">
          <label>Автоматические резервные копии<select disabled={!workspaceAccess.editor || policyLoading || Boolean(policyError) || maintenanceBusy} value={accessTimers.backupHours} onChange={(event) => setAccessTimers({ ...accessTimers, backupHours: Number(event.target.value) })}><option value="0">выключено</option><option value="6">каждые 6 часов</option><option value="12">каждые 12 часов</option><option value="24">ежедневно</option><option value="168">еженедельно</option></select></label>
          <p className="help-text" role="status">{policyLoading ? "Загружаем общую политику резервирования…" : backupPolicy?.source === "shared" ? "Расписание и сроки хранения общие для всех компьютеров. Изменения вступают в силу после сохранения." : backupPolicy?.source === "local-fallback" ? "В общей папке политика ещё не задана. Показаны прежние настройки только этого компьютера. Сохраните их, чтобы сделать общими." : "Общая политика недоступна. Настройки не изменены."}</p>
          {policyError && <div className="notice error" role="alert"><span>{policyError}</span><button type="button" disabled={policyLoading || maintenanceBusy} onClick={() => void loadBackupPolicy()}>Повторить чтение политики</button></div>}
          <div className="retention-row">
            <label>Хранить незакреплённых копий<GroupedNumberInput disabled={!workspaceAccess.editor || policyLoading || Boolean(policyError) || maintenanceBusy} min="1" max="100" value={retention} onValueChange={(numberText) => setRetention(Number(numberText))} /></label>
            <label>Не дольше, дней<GroupedNumberInput disabled={!workspaceAccess.editor || policyLoading || Boolean(policyError) || maintenanceBusy} min="1" max="3650" value={retentionDays} onValueChange={(numberText) => setRetentionDays(Number(numberText))} /></label>
          </div>
          <p className="help-text">Основное хранилище — папка backups в рабочей папке. Обновление снимка базы не создаёт копию. Пропущенное задание ждёт доступного редактора. После ошибки повтор через 10 минут.</p>
          <label className="checkbox-row">
            <input type="checkbox" checked={protectedSchedule} disabled={!workspaceAccess.editor || policyLoading || !!policyError || maintenanceBusy}
              onChange={(e) => { setProtectedSchedule(e.target.checked); setSchedulePassword(""); setScheduleRepeat(""); setMirror(""); }} />
            Защитить расписание и страховочные копии паролем
          </label>
          {protectedSchedule && <fieldset className="settings-form" disabled={!workspaceAccess.editor || policyLoading || !!policyError || maintenanceBusy}>
            <legend>Защита на время работы редактора</legend>
            <p className="help-text">Пароль действует до выхода из режима редактора. При следующем входе задайте его снова и сохраните политику. Без него задание останется в очереди. Сохраните пароль отдельно для восстановления. Лимит зашифрованной копии — 512 МБ.</p>
            <label>Пароль этого сеанса<input type="password" autoComplete="new-password" value={schedulePassword} minLength={10} placeholder="Не менее 10 символов" onChange={(e) => setSchedulePassword(e.target.value)} /></label>
            <label>Повторите пароль<input type="password" autoComplete="new-password" value={scheduleRepeat} minLength={10} onChange={(e) => setScheduleRepeat(e.target.value)} /></label>
            <button className="secondary" type="button" onClick={() => void runMaintenance(async () => {
              const selected = await chooseDirectory("Дополнительная папка защищённых автокопий вне рабочей папки");
              if (selected) setMirror(selected);
            })}>Дополнительная папка автокопий</button>
            {mirror && <div className="help-text" style={{overflowWrap:"anywhere"}}>{mirror} <button type="button" className="secondary small" onClick={() => setMirror("")}>Убрать</button></div>}
            <p className="help-text">Дополнительное место выбирается на этот сеанс. Там сохраняются только защищённые автокопии. СБК не удаляет их при очистке основной папки.</p>
          </fieldset>}
          <button type="button" className="secondary" disabled={!workspaceAccess.editor || policyLoading || Boolean(policyError) || !backupPolicy || maintenanceBusy} onClick={() => void saveBackupPolicy()}>Сохранить общую политику</button>
          {Boolean(backupPolicy?.policy.lastSuccessAt) && <p className="help-text">Последняя автоматическая копия создана: {new Date(backupPolicy!.policy.lastSuccessAt).toLocaleString("ru-RU")}. Целостность этим статусом не подтверждается — используйте «Проверить».</p>}
          {backupPolicy?.policy.lastError && <div className="notice warning" role="status">Последняя попытка автоматического копирования: {backupPolicy.policy.lastError}</div>}
          <p className="help-text">Копии создаются при открытой программе в режиме редактора. При защищённом расписании обычная ручная копия тоже шифруется. Для отдельного пароля включите настройку ниже.</p>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={encryptBackup}
              onChange={(event) => setEncryptBackup(event.target.checked)}
            />{" "}
            Защитить новую ручную копию паролем
          </label>
          <label>
            Пароль копии
            <input
              type="password"
              minLength={10}
              autoComplete="new-password"
              value={backupPassword}
              onChange={(event) => setBackupPassword(event.target.value)}
              placeholder="Не менее 10 символов"
            />
          </label>
          <p className="help-text">
            Пароль нигде не сохраняется. Он нужен только для зашифрованной
            копии. Это не пароль доступа к рабочей папке. Без пароля восстановить зашифрованную копию нельзя.
          </p>
          <details className="settings-technical"><summary>Как защищена копия</summary><p>Для шифрования используются Argon2id и XChaCha20-Poly1305. Пароль не сохраняется в приложении.</p></details>
        </div>
      </section>
      <section className="surface backup-surface" hidden={section !== "backups"}>
        <div className="surface-title">
          <h2><ToolIcon name="archive" className="settings-badge archive" />Резервное копирование</h2>
          <span>{formatRussianCount(backups.length, ["копия", "копии", "копий"])}</span>
        </div>
        <div className="surface-body settings-actions">
          <p>
            Копия содержит базы всех инструментов и сохранённые вложения.
            Можно проверить файл без замены данных.
          </p>
          <div className={`notice ${verificationMessage.startsWith("Ошибка") ? "error" : "neutral"}`} role="status">
            <strong>{backupLoading ? "Проверяем список копий…" : backupError ? "Состояние резервных копий не подтверждено" : latestBackup ? `Последняя копия: ${new Date(latestBackup.modifiedAt).toLocaleString("ru-RU")}` : "Резервных копий пока нет в рабочей папке"}</strong>
            {verification && <span>Проверена в этом сеансе: {verification.path.split(/[\\/]/).pop()} · {verification.at}{verification.viewer && " · В режиме просмотра результат не записывается в общий журнал."}</span>}
            {backupTask?.operation !== "verify" && <span>{verificationMessage || "Целостность существующих копий в этом сеансе не проверялась."}</span>}
          </div>
          {backupError && <div className="notice error" role="alert"><span>{backupError}</span><button type="button" onClick={() => void reloadBackups()}>Повторить загрузку</button></div>}
          <fieldset disabled={maintenanceBusy} aria-busy={maintenanceBusy} className="settings-actions">
          <div className="button-row">
            <button
              className="primary"
              disabled={!workspaceAccess.editor}
              type="button"
              onClick={() => void runMaintenance(backup)}
            >
              Создать резервную копию
            </button>
            <button className="secondary" type="button" onClick={() => void runMaintenance(() => selectBackup("verify"))}>
              Проверить файл
            </button>
            <button
              className="secondary"
              disabled={!workspaceAccess.editor}
              type="button"
              onClick={() => void runMaintenance(() => selectBackup("restore"))}
            >
              Восстановить из файла…
            </button>
          </div>
          <div className="retention-row">
            <p className="help-text">Ручная очистка применит выбранные выше ограничения: до {retention} незакреплённых копий, не старше {retentionDays} дней.</p>
            <button
              className="secondary small"
              disabled={!workspaceAccess.editor || policyLoading || Boolean(policyError) || !Number.isInteger(retention) || retention < 1 || retention > 100 || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650}
              type="button"
              onClick={() => { void runMaintenance(async () => {
                if (!(await confirmAction("Удалить незакреплённые резервные копии сверх выбранного количества и возраста? Закреплённые копии останутся."))) return;
                const removed = await rotateBackups(retention, retentionDays);
                setMessage(
                  `Ротация завершена: удалено ${removed}. Закреплённые копии сохранены.`,
                );
                await reloadBackups();
              }); }}
            >
              Очистить старые копии
            </button>
          </div>
          <div className="backup-list">
            {backups.map((item) => (
              <div key={item.fileName}>
                <span>
                  <strong>
                    {item.pinned ? "★ " : ""}
                    {item.fileName}
                  </strong>
                  <small>
                    {new Date(item.modifiedAt).toLocaleString("ru-RU")} ·{" "}
                    {fileSize(item.sizeBytes)}
                  </small>
                </span>
                <div className="button-row">
                  <button
                    className="link-button"
                    type="button"
                    onClick={() => void runMaintenance(() => verify(item.path))}
                  >
                    Проверить
                  </button>
                  <button
                    className="link-button"
                    disabled={!workspaceAccess.editor}
                    type="button"
                    onClick={() => void runMaintenance(async () => {
                      await setBackupPinned(item.fileName, !item.pinned);
                      await reloadBackups();
                    })}
                  >
                    {item.pinned ? "Открепить" : "Закрепить"}
                  </button>
                  <button
                    className="link-button danger"
                    disabled={!workspaceAccess.editor || item.pinned}
                    type="button"
                    onClick={() => void runMaintenance(async () => {
                      if (
                        !(await confirmAction(
                          `Удалить резервную копию ${item.fileName}?`,
                        ))
                      )
                        return;
                      await deleteBackup(item.fileName);
                      await reloadBackups();
                    })}
                  >
                    Удалить
                  </button>
                </div>
              </div>
            ))}
          </div>
          </fieldset>
        </div>
      </section>
      <section className="surface" hidden={section !== "advanced"}>
        <div className="surface-title">
          <h2><ToolIcon name="lock" className="settings-badge lock" />Изоляция данных</h2>
        </div>
        <div className="surface-body">
          <ul className="plain-list">
            <li>Калькулятор: отдельная база и экспорт расчётов.</li>
            <li>Сканер: отдельные задания и шаблоны факсимиле.</li>
            <li>Реестр договоров хранит сведения об исполнении, актах и оплатах.</li>
            <li>Кадры: отдельный реестр и собственные документы.</li>
            <li>
              Закупки: отдельная база; связи создаются только явным снимком
              пользователя.
            </li>
          </ul>
        </div>
      </section>
      <section className="surface" hidden={section !== "advanced"}>
        <div className="surface-title">
          <h2><ToolIcon name="search" className="settings-badge search" />Контроль вложений</h2>
        </div>
        <div className="surface-body settings-actions">
          <p>
            Проверка учитывает текущие записи, черновики и историю версий.
            Удаляются только файлы, на которые больше никто не ссылается.
          </p>
          <div className="button-row">
            <button
              className="secondary"
              type="button"
              disabled={maintenanceBusy}
              onClick={() => void runMaintenance(() => checkAttachments(false))}
            >
              Проверить
            </button>
            <button
              className="secondary danger"
              disabled={!workspaceAccess.editor || maintenanceBusy}
              type="button"
              onClick={async () => {
                if (
                  await confirmAction(
                    "Удалить все неподключённые вложения? Текущие записи и история не изменятся.",
                  )
                )
                  void runMaintenance(() => checkAttachments(true));
              }}
            >
              Очистить неподключённые
            </button>
          </div>
        </div>
      </section>
      </div>
      <div id="workspace-owner-panel" ref={ownerPanelRef} hidden={devicesVisible}><OwnerPanel key={workspace.root} workspace={workspace} expanded={ownerPanelExpanded} onExpandedChange={setOwnerPanelExpanded} /></div>
      {workspaceAccess.editor && restorePath && (
        <ConfirmDialog
          title="Заменить данные?"
          message={`После проверки файла «${restorePath.split(/[\\/]/).pop()}» программа заменит данные и вложения разделов из архива. Перед заменой в папке backups будет создана страховочная копия всех текущих данных ${backupPolicy?.policy.protection ? "с паролем этого сеанса" : "без шифрования"}. Проверьте, кому доступна эта папка.`}
          confirmLabel="Восстановить данные"
          pendingStatus={backupTask?.operation === "restore" ? <BackupActivity {...backupTask} /> : undefined}
          onClose={() => setRestorePath("")}
          onConfirm={restore}
        />
      )}
    </div>
  );
}

export function About() {
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const copying = useRef(false);
  const details = useRef<HTMLDetailsElement>(null);
  const supportText = useRef<HTMLTextAreaElement>(null);
  const copyBuildInfo = async () => {
    if (copying.current) return;
    copying.current = true;
    setCopyState("copying");
    try {
      await writeClipboardText(applicationBuild.supportText);
      setCopyState("copied");
    } catch {
      setCopyState("error");
      // A user may have closed the disclosure after a previous denial.
      if (details.current) details.current.open = true;
      supportText.current?.focus();
      supportText.current?.select();
    } finally {
      copying.current = false;
    }
  };
  return (
    <div className="about-layout">
      <section className="surface about-hero">
        <div className="surface-body">
          <img className="brand-mark large" src="/sbk-tools.svg" alt="" />
          <h2>СБК Инструменты</h2>
          <p>
            Открытый набор независимых настольных инструментов для расчётов,
            документов, договорного опыта и кадров.
          </p>
          <div className="about-badges">
            <span>Версия {applicationBuild.label}</span>
            <span>GPL-3.0</span>
            <span>Windows · macOS</span>
          </div>
          <p>Издатель: СБК · Автор: {packageInfo.author}</p>
          <div className="about-build-info" data-network-offline-allowed>
            <button
              className="secondary small"
              type="button"
              disabled={copyState === "copying"}
              onClick={(event) => {
                if (event?.detail > 1) return;
                void copyBuildInfo();
              }}
            >
              Скопировать информацию о сборке
            </button>
            {copyState === "copying" && <p role="status">Копируем информацию о сборке…</p>}
            {copyState === "copied" && <p role="status">Информация о сборке скопирована.</p>}
            {copyState === "error" && (
              <p className="notice error" role="alert">
                Не удалось скопировать автоматически. Скопируйте выделенную справку с помощью Ctrl+C или ⌘C на Mac.
              </p>
            )}
            <details ref={details} open={copyState === "error"}>
              <summary>Техническая справка о сборке</summary>
              <textarea ref={supportText} readOnly aria-label="Информация о сборке" value={applicationBuild.supportText} rows={6} />
            </details>
          </div>
        </div>
      </section>
      <section className="surface">
        <div className="surface-title">
          <h2><ToolIcon name="lock" className="settings-badge lock" />Приватность</h2>
        </div>
        <div className="surface-body">
          <p>
            Расчёты, реестры, обработка документов и OCR работают локально.
            В разделе «ИИ-помощник» выбранный материал отправляется указанной модели
            только после нажатия кнопки отправки. При внешнем подключении этот
            материал получает выбранный сервис.
          </p>
          <p>
            В «Моих устройствах» для совместной работы требуется согласие второго участника.
            Имена, сообщения, задачи и ссылки шифруются на устройстве. В зависимости от выбора
            обмен идёт через общую папку или сервер СБК.
          </p>
          <p>
            В разделе «Разовая помощь · EnotDesk» открывается отдельное окно. На Windows после
            вашего согласия специалист сможет видеть экран, управлять мышью и клавиатурой
            и обмениваться файлами. Сверьте адрес сервера и имя специалиста. Для завершения
            помощи закройте окно EnotDesk на Windows. Переключение вкладок СБК сеанс не завершает.
          </p>
          <p>
            Совместный запуск RustDesk и СБК на Windows включается отдельно.
            Пароли и полученные файлы СБК не записывает в рабочую базу.
          </p>
        </div>
      </section>
      <section className="surface">
        <div className="surface-title">
          <h2><ToolIcon name="contracts" className="settings-badge contracts" />Компоненты и лицензии</h2>
        </div>
        <div className="surface-body">
          <dl className="license-list">
            <div>
              <dt>СБК Инструменты и ScanDocument worker</dt>
              <dd>GNU GPL 3.0 only</dd>
            </div>
            <div>
              <dt>Tauri</dt>
              <dd>Apache-2.0 / MIT</dd>
            </div>
            <div>
              <dt>React</dt>
              <dd>MIT</dd>
            </div>
            <div>
              <dt>Python</dt>
              <dd>PSF License</dd>
            </div>
            <div>
              <dt>Tesseract OCR</dt>
              <dd>Apache-2.0</dd>
            </div>
            <div>
              <dt>LibreOffice</dt>
              <dd>MPL-2.0 / LGPLv3+</dd>
            </div>
            <div>
              <dt>EnotDesk · клиент разовой помощи для Windows</dt>
              <dd>AGPL-3.0-or-later. Исходники и лицензия входят в папку EnotDesk в установочной версии Windows.</dd>
            </div>
            <div>
              <dt>Диаграммы в PDF · pdf-lib, fontkit и Noto Sans</dt>
              <dd>MIT и SIL OFL 1.1. Полные тексты в THIRD_PARTY_LICENSES.</dd>
            </div>
            <div>
              <dt>PDFium и Python-библиотеки</dt>
              <dd>См. THIRD_PARTY_LICENSES в поставке</dd>
            </div>
          </dl>
        </div>
      </section>
    </div>
  );
}
