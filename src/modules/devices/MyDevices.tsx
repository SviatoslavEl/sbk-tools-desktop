import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, useNetworkAccess } from "../../lib/networkDiagnostics";
import {
  deviceAction, deviceNotice, forgetComputer, latestStatus, openSavedComputer, readDeviceStatus, readSavedComputer,
  saveComputer, type Action, type DeviceStatus, type SavedComputerStatus,
} from "./deviceAccess";
import { SavedComputer } from "./SavedComputer";
import { WindowsClient } from "./WindowsClient";
import { readServer, serverProfileKey, type ServerState } from "./serverProfile";
import { ServerSettings } from "./ServerSettings";
import "./devices.css";

type Operation = Action | "save" | "saved" | "fileTransfer" | "forget";

function DevicesIllustration() {
  return (
    <svg className="devices-art" viewBox="0 0 274 138" aria-hidden="true" fill="none">
      <g strokeLinecap="round" strokeLinejoin="round">
        <path d="M75 91V37Q75 17 95 17H170Q190 17 190 37V64" stroke="#aaa9ed" strokeWidth="2" strokeDasharray="3 6"/>
        <rect x="129" y="35" width="132" height="82" rx="8" fill="#fff" stroke="#7273d6" strokeWidth="2.5"/>
        <rect x="135" y="41" width="120" height="64" rx="4" fill="#dbdffd"/>
        <path d="M135 82l28-22 34 27 23-19 35 20v17H135z" fill="#c1c6f6"/>
        <path d="M185 117v11m20-11v11m-32 1h44" stroke="#7273d6" strokeWidth="3"/>
        <rect x="20" y="63" width="106" height="62" rx="6" fill="#fff" stroke="#4646b6" strokeWidth="2.5"/>
        <rect x="26" y="69" width="94" height="50" rx="3" fill="#eef0fe"/>
        <path d="M9 123h128l-4 5H13z" fill="#bbbbf0" stroke="#4646b6" strokeWidth="2.5"/>
        <rect x="114" y="46" width="43" height="43" rx="14" fill="#4f46e5" stroke="white" strokeWidth="4"/>
        <path d="M125 63h20l-5-5m5 14h-20l5 5" stroke="#fff" strokeWidth="2.5"/>
        <path d="m63 85 17 7-7 3-3 7z" fill="#797bdc"/>
      </g>
    </svg>
  );
}

export function MyDevices() {
  const desktop = isDesktopRuntime();
  const paused = useNetworkAccess().phase !== "connected";
  const [status, setStatus] = useState<DeviceStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const statusCheck = useRef<{ request: number; latest: DeviceStatus | null }>({ request: 0, latest: null });
  const [busy, setBusy] = useState<Operation | null>(null);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [server, setServer] = useState<ServerState | null>(null);
  const [editing, setEditing] = useState(false);
  const [lookup, setLookup] = useState<{ server: ServerState; result: SavedComputerStatus | null } | null>(null);

  useEffect(() => {
    if (!desktop || status?.platform !== "macos" || getCurrentWindow().label !== "main") return;
    if (status.window === "rustdesk") {
      // The running operator keeps the profile it was opened with.
      setServer((current) => current ?? readServer());
      setEditing(false);
      return;
    }
    const refresh = (event: StorageEvent) => {
      if (event.key !== serverProfileKey && event.key !== null) return;
      setServer(readServer());
      setMessage("");
      setError("");
    };
    setServer(readServer());
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [desktop, status?.platform, status?.window]);

  useEffect(() => {
    if (!server) return;
    let active = true;
    void readSavedComputer(server.kind === "saved" ? server.profile : null)
      .then((result) => { if (active) setLookup({ server, result }); })
      .catch(() => { if (active) setLookup({ server, result: null }); });
    return () => { active = false; };
  }, [server]);

  function acceptStatus(next: DeviceStatus, request?: number) {
    const check = statusCheck.current;
    // Keep newer native revisions even when events and focus checks arrive out of order.
    if (latestStatus(check.latest, next) !== next) return;
    if (request !== undefined && request !== check.request && (!check.latest || next.revision === check.latest.revision)) return;
    if (request === undefined) ++check.request;
    check.latest = next;
    setStatus(next);
    setLoadError(false);
  }

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const refresh = () => {
      if (!active) return;
      const request = ++statusCheck.current.request;
      void readDeviceStatus().then(
        next => { if (active) acceptStatus(next, request); },
        () => { if (active && request === statusCheck.current.request) setLoadError(true); },
      );
    };
    // A window can be closed from the title bar while another tool is visible.
    const subscription = listen<DeviceStatus>("device-access-changed", ({ payload }) => { if (active) acceptStatus(payload); });
    void subscription.then(refresh, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      void subscription.then((dispose) => dispose()).catch(() => undefined);
    };
  }, [desktop, retry]);

  if (!desktop) return <p className="notice">Для подключения к компьютеру откройте «Мои устройства» в настольном приложении СБК.</p>;
  const retryStatus = loadError && <div className="notice warning devices-lookup-error" role="alert" data-network-offline-allowed>
    Не удалось обновить состояние окна RustDesk.
    <button type="button" className="secondary small" onClick={() => setRetry((n) => n + 1)}>Повторить</button>
  </div>;
  if (!status && loadError) return retryStatus;
  if (!status) return <p role="status">Проверяем состояние окна…</p>;

  const mac = status.platform === "macos";
  const host = status.platform === "windows";
  const windowOpen = status.window !== null;
  const stale = mac && loadError;
  const unavailable = paused || busy !== null || stale;
  const profile = mac && server?.kind === "saved" ? server.profile : null;
  const serverBlocked = mac && (editing || (server?.kind !== "public" && server?.kind !== "saved"));
  // Never reuse a previous server's match while the new address/key is being checked.
  const saved = lookup?.server === server ? lookup.result : undefined;
  const checkComputer = mac && server && !editing && !windowOpen;
  const showComputer = checkComputer && saved?.supported && (saved.computer || profile);
  const canTransfer = Boolean(showComputer && profile && saved.computer?.matches && saved.computer.suffix);

  async function act(action: Operation, draft?: { name: string; peerId: string }) {
    if (pending.current || (stale && action !== "close") || (paused && action !== "close" && action !== "save" && action !== "forget")) return;
    if (action === "operator" && serverBlocked && !windowOpen) return;
    pending.current = true;
    setBusy(action);
    setError("");
    setMessage("");
    try {
      if (action === "forget") {
        if (!server || !showComputer || !saved?.computer) return;
        const result = await forgetComputer(saved.computer.revision);
        setLookup({ server, result });
        setMessage("Запись о ПК и данные входа RustDesk удалены с этого Mac.");
        return;
      }
      let next: DeviceStatus;
      if (action === "save" || action === "saved" || action === "fileTransfer") {
        if (!server || !showComputer || !profile || !saved) return;
        let computer = saved.computer;
        if (action === "save") {
          if (!draft || saved.computer) return;
          const result = await saveComputer(profile, draft.name, draft.peerId);
          setLookup({ server, result });
          computer = result.computer;
          if (paused) return;
        }
        if (!computer?.matches || !computer.suffix) return;
        next = await openSavedComputer(profile, computer.revision, action === "fileTransfer" ? action : "desktop");
      } else {
        next = await deviceAction(action, profile);
      }
      acceptStatus(next);
      if (action === "browser") setMessage("RustDesk открыт в браузере. Скачанные файлы будут в загрузках браузера.");
      if (action === "client") setMessage("Страница загрузки открыта в браузере. Запустите клиент вручную и проверьте, кто запрашивает доступ.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message
        : typeof reason === "string" && reason ? reason : "Не удалось выполнить действие. Повторите попытку.");
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return (
    <div className="devices" data-workspace-viewer-allowed>
      <section className="devices-panel" aria-label="Подключение к компьютеру">
        {paused && <p className="notice warning" role="status">Доступ к сети приостановлен. Запуск новых подключений из СБК недоступен.</p>}
        <div className="devices-summary">
          <div>
            {showComputer && <span className="devices-kind"><ToolIcon name="lock" />
              {saved.computer ? "Сохранено на этом Mac" : "Только на этом Mac"}
            </span>}
            {host ? <WindowsClient paused={unavailable} onDownload={() => void act("client")} /> : showComputer ? (
              <SavedComputer computer={saved.computer} paused={paused} busy={busy !== null || stale}
                onSave={(name, peerId) => void act("save", { name, peerId })}
                onConnect={() => void act("saved")} onTransfer={() => void act("fileTransfer")}
                onForget={() => act("forget")} />
            ) : <>
              <h2>{editing ? "Настроить RustDesk" : stale ? "Окно RustDesk" : windowOpen ? "Окно RustDesk открыто" : "Управлять рабочим ПК"}</h2>
              {!editing && !stale && !windowOpen && !serverBlocked && <p>Откройте RustDesk на рабочем ПК. Для разового подключения понадобятся его ID и подтверждение доступа.</p>}
              {checkComputer && saved === undefined && <p role="status">Проверяем сохранённый ПК…</p>}
              {checkComputer && saved === null && <div className="devices-lookup-error" data-network-offline-allowed>
                <p className="devices-server-error" role="alert">Не удалось проверить сохранённый ПК.</p>
                <button type="button" className="secondary small" disabled={busy !== null}
                  onClick={() => setServer(readServer())}>Повторить</button>
              </div>}
              {checkComputer && saved?.supported && server.kind === "public" && <p className="devices-live">Чтобы сохранить рабочий ПК, укажите свой сервер RustDesk через «Настроить».</p>}
              {checkComputer && saved?.supported === false && <p className="devices-live">Для сохранения ПК нужна macOS 14 или новее.</p>}
            </>}
            {mac && server && <ServerSettings server={server} locked={windowOpen || busy !== null || stale}
              editing={editing} onEdit={(value) => { setEditing(value); setError(""); setMessage(""); }}
              onSave={(value) => {
                setServer(value);
                setEditing(false);
                setMessage(value.kind === "saved" ? "Сервер сохранён на этом Mac." : "Выбран публичный сервер RustDesk.");
              }} />}
            {!mac && <p className="devices-licence">Публичный сервер RustDesk предназначен только для тестов. Не передавайте через него рабочие документы.</p>}
            {!host && !editing && !(checkComputer && saved === undefined) && <div className="devices-actions" data-workspace-managed-disabled="true">
              {mac && !stale && <button className={showComputer ? "secondary" : "primary"} type="button" disabled={unavailable || (serverBlocked && !windowOpen)} onClick={() => void act("operator")}>
                {busy === "operator" ? "Открываем…" : windowOpen ? "Вернуться к окну" : showComputer ? "Разовое подключение" : "Подключиться"}
                {!showComputer && <ToolIcon name="arrow-right" />}
              </button>}
              {windowOpen && <button type="button" className="secondary devices-close" data-network-offline-allowed
                disabled={busy !== null} onClick={() => void act("close")}>Закрыть окно</button>}
              <button className={mac ? "secondary" : "primary"} type="button" disabled={unavailable}
                onClick={() => void act("browser")}>{busy === "browser" ? "Открываем…" : mac ? "Отдельный сеанс в браузере" : "Открыть в браузере"}</button>
            </div>}
            {windowOpen && !stale && <p className="devices-live" role="status">Состояние соединения видно в RustDesk. Для смены режима, настройки сервера или удаления записи о ПК закройте окно.</p>}
          </div>
          <DevicesIllustration />
        </div>
      </section>

      {retryStatus}
      {error && <p className="notice error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
      {status.notice && <p role="alert" className={status.notice === "browserRequired" ? "notice warning" : "notice error"}>{deviceNotice(status.notice)}</p>}

      <div className="devices-detail">
        <section className="devices-panel">
          <h3>{host ? "Подключение с Mac" : "Как подключиться"}</h3>
          <ol>
            {host ? <>
              <li>Запустите RustDesk и дождитесь статуса «Готов». Настройки сервера и пароль остаются в самом RustDesk.</li>
              <li>На Mac откройте «Настройки» → «Мои устройства». При первом подключении укажите ID этого ПК и пройдите проверку в RustDesk.</li>
              <li>Если ПК уже сохранён на Mac, нажмите на его карточке «Подключиться» или «Передать файлы».</li>
            </> : stale ? <li>Нажмите «Повторить», чтобы проверить состояние окна RustDesk.</li> : mac ? <MacConnectionSteps server={server} saved={saved} editing={editing} windowOpen={windowOpen} paused={paused} /> : <>
              <li>Запустите RustDesk на рабочем ПК и дождитесь статуса «Готов».</li>
              <li>Нажмите «Открыть в браузере», введите ID рабочего ПК и подтвердите доступ в RustDesk.</li>
            </>}
          </ol>
        </section>
        <section className="devices-panel">
          <h3><ToolIcon name="folder" />Передача файлов</h3>
          <p>{host ? "Для обмена файлами разрешите передачу в настройках безопасности RustDesk на этом ПК. На Mac нажмите «Передать файлы»." : paused
            ? "Перед запуском файлового менеджера из СБК возобновите доступ к сети."
            : canTransfer
            ? "На карточке ПК нажмите «Передать файлы». Откроется файловый менеджер RustDesk. Чтобы получить файл на Mac, отметьте его и нажмите «Скачать»."
            : "В меню компьютера в RustDesk выберите «Передать файлы». Отметьте нужный файл на ПК и нажмите «Скачать»."}</p>
          {mac && <>
            <p>Папка на Mac — <strong>Загрузки → СБК Инструменты</strong>. Сверьте число полученных файлов в заголовке окна СБК.</p>
            <div className="devices-actions" data-workspace-managed-disabled="true">
              <button type="button" className="secondary" disabled={unavailable} onClick={() => void act("downloads")}>Открыть загрузки</button>
              {!stale && <span role="status" className={status.received ? "" : "devices-waiting"}>Получено на Mac — {status.received}</span>}
            </div>
            <div className="devices-keys">
              <h3>Клавиатура Windows</h3>
              <p>Для вставки текста с Mac нажмите <kbd>⌘V</kbd>. Сочетания внутри Windows работают через <kbd>Control</kbd>.</p>
              <p>Щёлкните внутри удалённого рабочего стола. Для сохранения нажмите <kbd>Control</kbd> + <kbd>S</kbd> (Ы). Для выделения всего текста — <kbd>Control</kbd> + <kbd>A</kbd> (Ф).</p>
              <p>Если вместо команды вводятся буквы, выберите «Режим сопоставления» в настройках клавиатуры RustDesk.</p>
            </div>
          </>}
          {host && <p>Разрешайте передачу файлов только своему устройству. Остановить доступ можно в клиенте Windows.</p>}
        </section>
      </div>
      <div className="devices-note">
        <ToolIcon name="about" />
        <p>Соединение проходит через RustDesk. {canTransfer && "Для сохранённого ПК RustDesk может запомнить вход в отдельном профиле на этом Mac. "}СБК не добавляет данные входа и полученные файлы в общую базу.</p>
      </div>
    </div>
  );
}

export function MacConnectionSteps({ server, saved, editing, windowOpen, paused }: {
  server: ServerState | null;
  saved: SavedComputerStatus | null | undefined;
  editing: boolean;
  windowOpen: boolean;
  paused: boolean;
}) {
  if (paused) return <li>{windowOpen
    ? "Приостановка доступа к сети в СБК не завершает открытый сеанс RustDesk. Завершите его в RustDesk или нажмите «Закрыть окно»."
    : "Возобновите доступ к сети в СБК перед новым подключением."}</li>;
  if (windowOpen) return <>
    <li>Нажмите «Вернуться к окну», чтобы проверить соединение в RustDesk.</li>
    <li>При обрыве связи оставьте окно открытым. Для переподключения может потребоваться новое подтверждение на ПК.</li>
    <li>Завершите сеанс в RustDesk перед закрытием окна.</li>
  </>;
  if (editing) return <li>Проверьте адрес сервера и открытый ключ по настройкам RustDesk на рабочем ПК, затем нажмите «Сохранить».</li>;
  if (!server || saved === undefined) return <li>Дождитесь проверки настроек на этом Mac.</li>;
  if (server.kind === "invalid" || server.kind === "unavailable") {
    return <li>Восстановите профиль сервера через «Настроить».</li>;
  }
  if (!saved) return <li>Нажмите «Повторить», чтобы проверить сохранённый ПК.</li>;
  if (saved.computer && (!saved.computer.matches || !saved.computer.suffix)) {
    return <li>Пока карточка недоступна, можно выбрать «Разовое подключение» к ПК на текущем сервере.</li>;
  }
  if (server.kind === "saved" && saved.supported) return <>
    <li>На ПК проверьте, что в настройках RustDesk указаны тот же сервер ID и открытый ключ. Дождитесь статуса «Готов».</li>
    <li>{saved.computer ? "Нажмите «Подключиться» для управления ПК или «Передать файлы»." : "Укажите ID рабочего ПК и нажмите «Сохранить и подключиться»."}</li>
    <li>Для другого ПК выберите «Разовое подключение». Подтвердите запрос на ПК или используйте одноразовый пароль.</li>
  </>;
  return <>
    <li>Дождитесь статуса «Готов» в RustDesk на рабочем ПК и нажмите «Подключиться» на Mac.</li>
    {server.kind === "public" && <li>Если RustDesk попросит войти, выберите «Настройки» → «Аккаунт» → «Войти». Подтвердите вход в браузере и вернитесь в то же окно RustDesk.</li>}
    <li>Введите ID рабочего ПК. Подтвердите запрос на ПК или используйте одноразовый пароль в RustDesk.</li>
  </>;
}
