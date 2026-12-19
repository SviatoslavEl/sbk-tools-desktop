import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, useNetworkAccess } from "../../lib/networkDiagnostics";
import { MeshAssistant } from "./MeshAssistant";
import {
  closeMeshPortal, forgetMeshAddress, latestMeshStatus, meshOrigin, openMeshDownloads, openMeshPortal,
  readMeshAddress, rememberMeshAddress, watchMeshPortal, type MeshStatus,
} from "./meshCentralPortal";
import "./devices.css";
import "./meshCentral.css";

type Action = "open" | "close" | "downloads";

export function MeshCentral() {
  const main = isDesktopRuntime() && getCurrentWindow().label === "main";
  const paused = useNetworkAccess().phase !== "connected";
  const [status, setStatus] = useState<MeshStatus | null>(null);
  const [stale, setStale] = useState(false);
  const [retry, setRetry] = useState(0);

  function accept(next: MeshStatus) {
    setStatus(previous => latestMeshStatus(previous, next));
    setStale(false);
  }

  useEffect(() => {
    if (!main) return;
    return watchMeshPortal(accept, () => setStale(true));
  }, [main, retry]);

  if (!main || (status && status.platform !== "macos" && status.platform !== "windows")) {
    return <p className="notice">Откройте MeshCentral в настольном приложении СБК на Mac или Windows.</p>;
  }
  if (!status && !stale) return <p role="status">Проверяем состояние окна MeshCentral…</p>;
  return <div className="devices" data-workspace-managed-disabled="true">
    {status?.platform === "windows" && <MeshAssistant paused={paused} />}
    {stale && <div className="notice warning devices-lookup-error" role="alert" data-network-offline-allowed>
      Не удалось проверить состояние окна MeshCentral.
      <button type="button" className="secondary small" onClick={() => setRetry(n => n + 1)}>Повторить</button>
    </div>}
    {status && <MeshPortalPanel status={status} paused={paused} stale={stale} onUpdate={accept} />}
  </div>;
}

export function MeshPortalPanel({ status, paused, stale, onUpdate }: {
  status: MeshStatus; paused: boolean; stale: boolean; onUpdate: (next: MeshStatus) => void;
}) {
  const [address, setAddress] = useState(readMeshAddress);
  const [remember, setRemember] = useState(Boolean(address));
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const target = status.open ? status.origin ?? "" : address;
  const origin = meshOrigin(target);
  const invalid = touched && Boolean(address.trim()) && !origin;
  const unavailable = paused || stale || busy !== null;

  function changeRemember(checked: boolean) {
    setError("");
    try {
      if (!checked) forgetMeshAddress();
      setRemember(checked);
    } catch {
      setRemember(false);
      setError("Не удалось удалить адрес с этого компьютера. Проверьте доступ к локальному хранилищу.");
    }
  }

  async function act(action: Action) {
    if (pending.current || (action !== "close" && unavailable)) return;
    if (action === "open" && !origin) { setTouched(true); return; }
    pending.current = true;
    setBusy(action);
    setError("");
    try {
      const next = await (action === "close" ? closeMeshPortal()
        : action === "downloads" ? openMeshDownloads() : openMeshPortal(target));
      onUpdate(next);
      if (action === "open" && !status.open) {
        try { rememberMeshAddress(target, remember, next); }
        catch {
          setRemember(false);
          setError("Не удалось сохранить адрес на этом компьютере. Проверьте доступ к локальному хранилищу.");
        }
      }
    } catch (reason) {
      setError(typeof reason === "string" && reason ? reason : "Не удалось выполнить действие в MeshCentral. Повторите попытку.");
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return <>
    <section className="devices-panel" aria-label="Веб-портал MeshCentral">
      {paused && <p className="notice warning" role="status">Доступ к сети приостановлен. {status.open
        ? "Если окно портала осталось открытым, закройте его." : "Чтобы открыть портал, возобновите доступ к сети."}</p>}
      {status.open ? <>
        <h2 aria-live="polite">{stale ? "Окно MeshCentral" : busy === "open" ? "Открываем окно MeshCentral…"
          : busy === "close" ? "Закрываем окно MeshCentral…" : "Окно MeshCentral открыто"}</h2>
        <p className="mesh-origin"><bdi>{origin}</bdi></p>
        <p>Проверьте вход и состояние сеанса на самом портале. Чтобы сменить сервер, закройте окно.</p>
        <div className="devices-actions">
          <button type="button" className="primary" disabled={unavailable || !origin} onClick={() => void act("open")}>
            Вернуться к порталу
          </button>
          <button type="button" className="secondary devices-close" data-network-offline-allowed
            disabled={busy !== null} onClick={() => void act("close")}>Закрыть окно</button>
        </div>
      </> : <>
        <h2>Вход в MeshCentral</h2>
        <p>Войдите на свой сервер в отдельном окне. Открытие портала не даёт доступа к этому компьютеру.</p>
        <form className="mesh-login" autoComplete="off" onSubmit={event => { event.preventDefault(); void act("open"); }}>
          <div className="devices-actions">
            <label>HTTPS-адрес сервера MeshCentral
              <input type="text" inputMode="url" autoCapitalize="none" spellCheck={false} autoComplete="off"
                placeholder="https://mesh.example.org" value={address} disabled={unavailable}
                aria-invalid={invalid} aria-describedby={invalid ? "mesh-address-help" : undefined}
                onBlur={() => setTouched(true)} onChange={event => { setAddress(event.target.value); setError(""); }} />
            </label>
            <button type="submit" className="primary" disabled={unavailable || !address.trim()}>
              {busy === "open" ? "Открываем…" : "Открыть портал"}<ToolIcon name="arrow-right" />
            </button>
          </div>
          {invalid && <p className="devices-server-error" role="alert" id="mesh-address-help">
            Укажите публичный домен или IPv4 с https:// без пути, параметров и данных входа. Допустим только порт 443.
          </p>}
          <label className="checkbox-label" data-network-offline-allowed>
            <input type="checkbox" checked={remember} disabled={busy !== null} onChange={event => changeRemember(event.target.checked)} />
            Запомнить адрес на этом компьютере
          </label>
        </form>
      </>}
    </section>
    {error && <p className="notice error" role="alert">{error}</p>}
    {status.notice === "blocked" && <p className="notice warning" role="alert">СБК заблокировала переход. Продолжайте работу на выбранном сервере MeshCentral.</p>}
    {status.notice === "downloadFailed" && <p className="notice error" role="alert">Не удалось сохранить файл. Проверьте формат, имя файла и права на папку загрузок.</p>}
    <div className="devices-detail">
      <section className="devices-panel">
        <h3><ToolIcon name="lock" />Как пригласить пользователя Windows</h3>
        <p>На портале выберите «Пригласить» → «MeshCentral Ассистент» на 1 час. Передайте ссылку лично пользователю СБК для Windows.</p>
        <p>Включите на сервере обязательный запрос согласия. В MeshCentral Assistant пользователь должен подтвердить показ рабочего стола и отдельно — доступ к файлам.</p>
        <p>Оставьте флажок повторного доступа на 5 минут снятым. Без подтверждения не начинайте сеанс.</p>
      </section>
      <section className="devices-panel">
        <h3><ToolIcon name="folder" />Загрузки MeshCentral</h3>
        <p>Документы, изображения и архивы, скачанные через это окно MeshCentral, попадают в «Загрузки» → «СБК Инструменты». СБК не открывает их автоматически.</p>
        <div className="devices-actions">
          <button type="button" className="secondary" disabled={unavailable} onClick={() => void act("downloads")}>Открыть загрузки</button>
          {!stale && <span role="status" className="devices-waiting">Получено файлов — {status.received}</span>}
        </div>
      </section>
    </div>
  </>;
}
