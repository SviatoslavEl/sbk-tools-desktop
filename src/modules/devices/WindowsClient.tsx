import { useEffect, useRef, useState } from "react";
import { windowsClient, type WindowsAction, type WindowsPreferences } from "./deviceAccess";

type Props = { paused: boolean; onDownload: () => void };

export function WindowsClient({ paused, onDownload }: Props) {
  const [prefs, setPrefs] = useState<WindowsPreferences | null>(null);
  const [pending, setPending] = useState<WindowsAction | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);

  async function act(action: WindowsAction) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    setError("");
    try {
      setPrefs(await windowsClient(action));
    } catch (reason) {
      const message = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "";
      setError(message.trim() || "Не удалось проверить RustDesk.");
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  useEffect(() => {
    const refresh = () => { void act("inspect"); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  return <WindowsControls prefs={prefs} paused={paused} pending={pending} error={error} onAction={act} onDownload={onDownload} />;
}

export function WindowsControls({ prefs, paused, pending, error, onAction, onDownload }: Props & {
  prefs: WindowsPreferences | null; pending: WindowsAction | null; error: string;
  onAction: (action: WindowsAction) => void;
}) {
  const busy = pending !== null;
  const checking = pending === "inspect";
  const running = !error && !checking && prefs?.running;
  return <div className="devices-windows" data-workspace-managed-disabled="true">
    <h2>RustDesk на этом ПК</h2>
    <div data-network-offline-allowed>
      <p role="status" className={running ? "devices-running" : ""}>
        {error ? "Статус недоступен. Нажмите «Обновить статус»."
          : checking || !prefs ? "Проверяем клиент…" : running ? "Клиент запущен" : "Клиент не запущен"}
      </p>
      <div className="devices-windows-file">
        {prefs?.path ? <bdi>{prefs.path}</bdi> : <span>Выберите тот файл RustDesk, которым уже пользуетесь.</span>}
        <button className="secondary small" type="button" disabled={busy} onClick={() => onAction("choose")}>
          {prefs?.path ? "Изменить файл" : "Выбрать RustDesk.exe"}
        </button>
      </div>
      <label className="devices-windows-toggle">
        <input type="checkbox" checked={!!prefs?.enabled} disabled={busy || !prefs?.path || (!!error && !prefs.enabled)}
          onChange={event => onAction(event.target.checked ? "enable" : "disable")} />
        Запускать RustDesk вместе с СБК
      </label>
      <p>Если включить этот параметр, СБК при запуске откроет выбранный клиент с текущими настройками доступа. Второй экземпляр запускаться не будет.</p>
      <p className="devices-live">При закрытии СБК RustDesk продолжит работу. Чтобы прекратить доступ, выйдите из RustDesk через его значок рядом с часами.</p>
      {error && <p className="devices-server-error" role="alert">{error}</p>}
    </div>
    <div className="devices-actions">
      {prefs?.path && !prefs.running && !error && <button className="primary" type="button" disabled={busy || paused} onClick={() => onAction("open")}>
        {pending === "open" ? "Запускаем…" : "Запустить RustDesk"}
      </button>}
      <button className="secondary" type="button" data-network-offline-allowed disabled={busy} onClick={() => onAction("inspect")}>Обновить статус</button>
      {!prefs?.path && <button className="secondary" type="button" disabled={busy || paused} onClick={onDownload}>Открыть сайт RustDesk</button>}
    </div>
  </div>;
}
