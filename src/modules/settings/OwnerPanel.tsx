import { useEffect, useId, useRef, useState } from "react";
import { invoke, networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { ConfirmDialog } from "../../components/Dialog";
import type { WorkspaceInfo } from "../../lib/storage";
import { editorStatus } from "../../lib/editorStatus";
import { OwnerRecoveryDialog, type RecoveryInput } from "./OwnerRecoveryDialog";
import { NetworkDiagnosticsPanel } from "./NetworkDiagnosticsPanel";
import { workspacePasswordError } from "./passwordPolicy";

interface OwnerInfo {
  editor?: { token: string; owner: NonNullable<WorkspaceInfo["editorOwner"]> };
  editorBusy: boolean;
  editorStateMessage?: string | null;
  events: Array<{ id: number; createdAt: string; actor: string; action: string; reason: string }>;
}
const actionLabels: Record<string, string> = { "owner-setup": "Настройка владельца", "revoke-requested": "Запрошен отзыв редактора", "release-requested": "Просьба освободить редактора", "release-acknowledged": "Освобождение подтверждено", "release-failed": "Освобождение не завершено", "recovery-intent": "Начата проверка восстановления", "recovery-completed": "Завершённый сеанс восстановлен", "recovery-failed": "Восстановление не выполнено" };

export function OwnerPanel({ workspace, expanded: controlledExpanded, onExpandedChange }: { workspace: WorkspaceInfo | null; expanded?: boolean; onExpandedChange?: (value: boolean) => void }) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const expanded = controlledExpanded ?? localExpanded;
  const setExpanded = onExpandedChange ?? setLocalExpanded;
  const panelId = useId();
  return <section className="owner-panel-disclosure" data-workspace-viewer-allowed aria-label="Администрирование сетевой папки">
    <button type="button" className="owner-panel-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)}><span>Администрирование сетевой папки</span><span aria-hidden="true">{expanded ? "−" : "+"}</span></button>
    <div id={panelId} hidden={!expanded}>{expanded && <><NetworkDiagnosticsPanel ownerConfigured={workspace?.ownerConfigured} /><OwnerPanelContent workspace={workspace} /></>}</div>
  </section>;
}

function OwnerPanelContent({ workspace }: { workspace: WorkspaceInfo | null }) {
  const network = useNetworkAccess();
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [workspacePassword, setWorkspacePassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [info, setInfo] = useState<OwnerInfo | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const authenticationGeneration = useRef(0);
  const [infoError, setInfoError] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<OwnerInfo["editor"]>();
  const [recoveryTarget, setRecoveryTarget] = useState<OwnerInfo["editor"]>();
  const [revokePassword, setRevokePassword] = useState("");
  const [authenticatedAt, setAuthenticatedAt] = useState(0);
  const statusRequest = useRef(0);
  const editorToken = useRef<string | undefined>(undefined);
  const cancelConfirmation = () => {
    setRevokePassword(""); setPending(undefined); setRecoveryTarget(undefined);
  };
  const showStatus = (next: OwnerInfo) => {
    if (editorToken.current !== next.editor?.token || next.editorStateMessage) cancelConfirmation();
    editorToken.current = next.editor?.token;
    setInfo(next); setInfoError("");
  };
  const statusFailed = () => {
    cancelConfirmation();
    setInfoError("Не удалось обновить сеанс. Действия недоступны до восстановления связи.");
  };
  const logout = () => {
    authenticationGeneration.current++;
    statusRequest.current++;
    editorToken.current = undefined;
    cancelConfirmation();
    setPassword(""); setRepeat(""); setWorkspacePassword(""); setConfirmation("");
    setReason(""); setInfo(null); setAuthenticatedAt(0); setInfoError(""); setMessage("");
  };
  useEffect(() => () => { authenticationGeneration.current += 1; }, []);
  useEffect(() => {
    if (network.phase !== "connected") logout();
  }, [network.phase]);
  useEffect(() => {
    if (!authenticatedAt) return;
    const timer = window.setTimeout(() => { logout(); setMessage("Вход владельца завершён через 10 минут. Войдите снова."); }, Math.max(0, authenticatedAt + 600_000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [authenticatedAt]);
  useEffect(() => {
    if (!authenticatedAt || !password || network.phase !== "connected") return;
    let cancelled = false;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing || operation.current || networkAccessIsPaused()) return;
      refreshing = true;
      const request = ++statusRequest.current;
      const current = () => !cancelled && request === statusRequest.current && !networkAccessIsPaused();
      try {
        const value = await invoke<OwnerInfo>("workspace_owner_info", { password });
        if (current()) showStatus(value);
      } catch {
        if (current()) statusFailed();
      } finally { refreshing = false; }
    };
    const timer = window.setInterval(() => void refresh(), 3000);
    window.addEventListener("focus", refresh);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [authenticatedAt, password, network.phase]);
  const run = async (action: () => Promise<void>) => {
    if (operation.current || networkAccessIsPaused()) return;
    statusRequest.current++;
    operation.current = true;
    setBusy(true); setMessage("");
    try { await action(); } catch (error) { setMessage(String(error)); }
    finally { operation.current = false; setBusy(false); }
  };
  const login = () => run(async () => {
    const generation = authenticationGeneration.current;
    const value = await invoke<OwnerInfo>("workspace_owner_info", { password });
    if (generation !== authenticationGeneration.current) return;
    showStatus(value);
    setAuthenticatedAt(Date.now());
  });
  const refreshNow = () => run(async () => {
    const generation = authenticationGeneration.current;
    try {
      const value = await invoke<OwnerInfo>("workspace_owner_info", { password });
      if (generation !== authenticationGeneration.current) return;
      showStatus(value);
    } catch (error) {
      if (generation !== authenticationGeneration.current) return;
      statusFailed();
      throw error;
    }
  });
  const ownerLength = Array.from(password).length;
  const validPassword = ownerLength >= 12 && ownerLength <= 128 && password === password.trim() && !/\p{Cc}/u.test(password);
  const validFolderPassword = !workspace?.accessControlled || !workspacePasswordError(workspacePassword);
  const setupReady = validPassword && password === repeat && validFolderPassword && confirmation === "НАЗНАЧИТЬ ВЛАДЕЛЬЦА" && workspace?.editor && !workspace.ownerConfigured;
  const setup = () => run(async () => {
    if (!setupReady) return;
    await invoke("setup_workspace_owner", { password, workspacePassword, confirmation });
    setPassword(""); setRepeat(""); setWorkspacePassword(""); setConfirmation("");
    setMessage("Владелец настроен. Сохраните пароль в своём менеджере паролей. Теперь войдите в панель.");
    window.dispatchEvent(new Event("sbk-workspace-refresh"));
  });
  const request = () => run(async () => {
    await invoke("request_editor_release", { password: null, targetToken: "", reason, revoke: false });
    setMessage("Просьба отправлена текущему редактору. Его права не изменены.");
  });
  const revoke = () => {
    const target = pending;
    setPending(undefined);
    if (!target) return;
    void run(async () => {
      try {
        await invoke("request_editor_release", { password: revokePassword, targetToken: target.token, reason, revoke: true });
        setMessage("Запрос отзыва записан. Дождитесь освобождения редактора и обновите список. Старые версии не поддерживают отзыв; их потребуется закрыть обычным способом.");
        window.dispatchEvent(new Event("sbk-workspace-refresh"));
      } finally { setRevokePassword(""); }
    });
  };
  const reasonLength = Array.from(reason.trim()).length;
  const validReason = reasonLength >= 3 && reasonLength <= 500;
  const recover = async (input: RecoveryInput) => {
    if (operation.current) throw new Error("Дождитесь завершения текущей операции");
    const generation = authenticationGeneration.current;
    statusRequest.current++;
    operation.current = true; setBusy(true); setMessage("");
    try {
      const result = await invoke<{ archiveFileName: string; message: string }>("recover_workspace_editor_session", { ...input });
      window.dispatchEvent(new Event("sbk-workspace-refresh"));
      if (generation !== authenticationGeneration.current) return;
      setRecoveryTarget(undefined);
      setMessage(`${result.message} Исходная запись сохранена: ${result.archiveFileName}.`);
      try {
        const next = await invoke<OwnerInfo>("workspace_owner_info", { password });
        if (generation === authenticationGeneration.current) showStatus(next);
      } catch {
        if (generation === authenticationGeneration.current) setInfoError("Восстановление выполнено, но новый статус не получен. Обновите сведения перед входом редактора.");
      }
    } finally { operation.current = false; setBusy(false); }
  };
  const status = editorStatus(info ? { editor: false, editorBusy: info.editorBusy, editorStateMessage: infoError || info.editorStateMessage, editorOwner: info.editor?.owner, writable: Boolean(workspace?.writable) } : workspace);
  const knownEditor = info ? info.editor?.owner : workspace?.editorOwner;
  const canRequest = !busy && !status.unknown && status.occupied && Boolean(knownEditor) && validReason && Boolean(workspace?.writable);
  return <div className="owner-panel" aria-busy={busy}>
    <div className="editor-presence" aria-live="polite"><strong>{status.label}</strong>{(status.unknown || status.occupied) && <small>{status.text}</small>}{status.deviceLabel && <small>{status.deviceLabel}</small>}{status.detail && <small>{status.detail}</small>}</div>
    {status.occupied && !status.unknown && !knownEditor && <p className="help-text">Режим занят, но адресат неизвестен. Запрос станет доступен после получения сведений о редакторе.</p>}
    {message && <div className="notice" role="status">{message}</div>}
    {!workspace ? <p role="status">Загружаем сведения об общей папке…</p> : !workspace.ownerConfigured ? <fieldset className="settings-form" disabled={busy || !workspace.editor || status.unknown}>
      <p>Первичную настройку выполняет владелец, находясь в режиме редактора. Повторно назначить владельца этим способом нельзя.</p>
      <label>Новый пароль владельца<input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      <small className={password && !validPassword ? "field-error" : "help-text"}>От 12 до 128 символов, без управляющих символов и пробелов по краям.</small>
      <label>Повторите пароль владельца<input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} /></label>
      {repeat && password !== repeat && <small className="field-error">Пароли владельца не совпадают.</small>}
      {workspace?.accessControlled && <label>Текущий пароль рабочей папки<input type="password" autoComplete="current-password" value={workspacePassword} onChange={(e) => setWorkspacePassword(e.target.value)} /></label>}
      {workspacePassword && !validFolderPassword && <small className="field-error">{workspacePasswordError(workspacePassword)}</small>}
      <label>Подтверждение: введите НАЗНАЧИТЬ ВЛАДЕЛЬЦА<input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} /></label>
      <button type="button" className="primary" disabled={busy || !setupReady} onClick={() => void setup()}>Настроить владельца</button>
    </fieldset> : <>
      {!info ? <fieldset className="settings-form" disabled={busy}><label>Пароль владельца<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && password) void login(); }} /></label><button type="button" className="primary" disabled={!password} onClick={() => void login()}>Войти как владелец</button></fieldset> : <>
        <p className="help-text">Вход до {new Date(authenticatedAt + 600_000).toLocaleTimeString("ru-RU")}. Сворачивание панели завершает вход.</p>
        <div className="button-row"><button type="button" className="secondary" disabled={busy} onClick={() => void refreshNow()}>Обновить статус</button><button type="button" className="secondary" disabled={busy} onClick={logout}>Выйти</button></div>
        <label>Повторите пароль владельца для отзыва<input type="password" autoComplete="current-password" disabled={busy || status.unknown || !info.editor} value={revokePassword} onChange={(e) => setRevokePassword(e.target.value)} /></label>
      </>}
      <label>Причина запроса / отзыва<textarea rows={2} maxLength={500} disabled={busy || status.unknown || !status.occupied || !knownEditor} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="От 3 до 500 символов" /></label>
      <div className="button-row">
        <button type="button" className="secondary" disabled={!canRequest} onClick={() => void request()}>Попросить освободить редактора</button>
        {info && <button type="button" className="danger-button" disabled={!canRequest || !info.editor || !revokePassword} onClick={() => setPending(info.editor)}>Отозвать текущего редактора…</button>}
      </div>
      <details className="owner-panel-help"><summary>Как восстановить сеанс после сбоя или закрытия программы</summary><p>Обычный отзыв — это запрос работающему приложению. Если оно уже закрыто, подтверждение не придёт. По записи сеанса это определить нельзя. После согласованного закрытия всех редакторов владелец может восстановить завершённый сеанс отдельно.</p><p>Не восстанавливайте доступ, если компьютер редактора просто потерял сеть. Сначала подтвердите закрытие приложения на нём. База и пароли не меняются.</p>{!info ? <p className="help-text">Войдите выше с отдельным паролем владельца. Затем станет доступно восстановление выбранного сеанса с повторным подтверждением.</p> : <><button type="button" className="secondary" disabled={busy || status.unknown || !info.editor || Boolean(workspace?.editor) || Boolean(workspace?.editorCleanupPending)} onClick={() => setRecoveryTarget(info.editor)}>Восстановить завершённый сеанс…</button>{status.unknown && <p className="help-text">Состояние не подтверждено. Обновите сведения и проверьте доступ к папке; восстановление пока недоступно.</p>}{!info.editor && !status.unknown && <p className="help-text">Нет определённого сеанса для восстановления. Обновите сведения.</p>}{workspace?.editorCleanupPending && <p className="help-text">Сначала повторите освобождение собственного сеанса в настройках доступа выше.</p>}</>}</details>
      {info && <details><summary>Журнал администрирования · последние {info.events.length}</summary><div className="table-scroll"><table><thead><tr><th>Когда</th><th>Кто</th><th>Действие</th><th>Причина</th></tr></thead><tbody>{info.events.map((entry) => <tr key={entry.id}><td>{new Date(entry.createdAt).toLocaleString("ru-RU")}</td><td>{entry.actor}</td><td>{actionLabels[entry.action] || entry.action}</td><td>{entry.reason}</td></tr>)}</tbody></table></div></details>}
    </>}
    <details className="owner-panel-help"><summary>Как устроены права и резервирование</summary><p>Защита действует внутри приложения. Прямые права записи в сетевую папку позволяют менять файлы вне программы. Обновите все рабочие места.</p><p>Отзыв касается только выбранного сеанса. Он не передаёт права автоматически: следующий редактор входит с обычным паролем рабочей папки. Удаления базы здесь нет. Служебное хранилище владельца резервируйте вместе с сетевой папкой при закрытых приложениях.</p></details>
    {pending && <ConfirmDialog title="Отозвать режим редактора?" message={`Редактор: ${pending.owner.displayName}. Причина: ${reason}. Текущая операция записи должна завершиться, затем поддерживающая эту функцию версия перейдёт в просмотр. Несохранённые изменения не будут автоматически записаны. Подтверждаете?`} confirmLabel="Отозвать этот сеанс" onClose={cancelConfirmation} onConfirm={revoke} />}
    {recoveryTarget && <OwnerRecoveryDialog target={recoveryTarget} busy={busy} onClose={() => setRecoveryTarget(undefined)} onSubmit={recover} />}
  </div>;
}
