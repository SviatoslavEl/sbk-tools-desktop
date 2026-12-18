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
      setError(typeof reason === "string" ? reason : reason instanceof Error ? reason.message : "Не удалось проверить RustDesk.");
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
  return <div className="devices-windows" data-workspace-managed-disabled="true">
    <h2>RustDesk на этом ПК</h2>
    <div data-network-offline-allowed>
      <p role="status" className={prefs?.running ? "devices-running" : ""}>
        {prefs ? prefs.running ? "Клиент запущен" : "Клиент не запущен" : error ? "Статус недоступен" : "Проверяем клиент…"}
      </p>
      <div className="devices-windows-file">
        {prefs?.path ? <bdi>{prefs.path}</bdi> : <span>Выберите тот файл RustDesk, которым уже пользуетесь.</span>}
        <button className="secondary small" type="button" disabled={busy} onClick={() => onAction("choose")}>
          {prefs?.path ? "Изменить файл" : "Выбрать RustDesk.exe"}
        </button>
      </div>
      <label className="devices-windows-toggle">
        <input type="checkbox" checked={!!prefs?.enabled} disabled={busy || !prefs?.path}
          onChange={event => onAction(event.target.checked ? "enable" : "disable")} />
        Запускать RustDesk вместе с СБК
      </label>
      <p>При следующем запуске СБК откроет выбранный клиент с его текущими настройками доступа. Если он уже работает, второе окно не откроется.</p>
      <p className="devices-live">При закрытии СБК RustDesk продолжит работу. Чтобы прекратить доступ, выйдите из RustDesk через его значок рядом с часами.</p>
      {error && <p className="devices-server-error" role="alert">{error}</p>}
    </div>
    <div className="devices-actions">
      {prefs?.path && !prefs.running && <button className="primary" type="button" disabled={busy || paused} onClick={() => onAction("open")}>
        {pending === "open" ? "Запускаем…" : "Запустить RustDesk"}
      </button>}
      <button className="secondary" type="button" data-network-offline-allowed disabled={busy} onClick={() => onAction("inspect")}>Обновить статус</button>
      {!prefs?.path && <button className="secondary" type="button" disabled={busy || paused} onClick={onDownload}>Открыть сайт RustDesk</button>}
    </div>
  </div>;
}
