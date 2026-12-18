import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, useNetworkAccess } from "../../lib/networkDiagnostics";
import {
  deviceAction, deviceNotice, forgetComputer, latestStatus, openSavedComputer, readDeviceStatus, readSavedComputer,
  saveComputer, services, type Action, type DeviceStatus, type Provider, type SavedComputerStatus,
} from "./deviceAccess";
import { SavedComputer } from "./SavedComputer";
import { WindowsClient } from "./WindowsClient";
import { readServer, serverProfileKey, type ServerState } from "./serverProfile";
import { ServerSettings } from "./ServerSettings";
import "./devices.css";

const providers: Provider[] = ["rustdesk", "kontur"];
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
  const [choice, setChoice] = useState<Provider>("rustdesk");
  const [busy, setBusy] = useState<Operation | null>(null);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);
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
      if (event.key === serverProfileKey || event.key === null) setServer(readServer());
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

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    const accept = (next: DeviceStatus) => {
      if (!active) return;
      setStatus((previous) => latestStatus(previous, next));
      setLoadError(false);
    };
    const refresh = () => {
      void readDeviceStatus().then(accept).catch(() => { if (active) setLoadError(true); });
    };
    // A window can be closed from the title bar while another tool is visible.
    const subscription = listen<DeviceStatus>("device-access-changed", ({ payload }) => accept(payload));
    void subscription.then(refresh, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      void subscription.then((dispose) => dispose()).catch(() => undefined);
    };
  }, [desktop, retry]);

  useEffect(() => {
    if (status?.window) setChoice(status.window);
  }, [status?.window]);

  if (!desktop) return <p className="notice">Для подключения к компьютеру откройте «Мои устройства» в настольном приложении СБК.</p>;
  if (!status && loadError) return <div className="notice error" role="alert">Не удалось проверить состояние окна.<button type="button" className="secondary" onClick={() => setRetry((n) => n + 1)}>Повторить</button></div>;
  if (!status) return <p role="status">Проверяем состояние окна…</p>;

  const mac = status.platform === "macos";
  const host = status.platform === "windows";
  const provider = status.window ?? choice;
  const service = services[provider];
  const rustdesk = provider === "rustdesk";
  const windowOpen = status.window !== null;
  const unavailable = paused || busy !== null;
  const profile = mac && rustdesk && server?.kind === "saved" ? server.profile : null;
  const serverBlocked = mac && rustdesk && (editing || (server?.kind !== "public" && server?.kind !== "saved"));
  // Never reuse a previous server's match while the new address/key is being checked.
  const saved = lookup?.server === server ? lookup.result : undefined;
  const checkComputer = mac && rustdesk && server && !editing && !windowOpen;
  const showComputer = checkComputer && saved?.supported && (saved.computer || profile);

  async function act(action: Operation, draft?: { name: string; peerId: string }) {
    if (pending.current || (paused && action !== "close" && action !== "save" && action !== "forget")) return;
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
        next = await deviceAction(action, provider, profile);
      }
      setStatus((previous) => latestStatus(previous, next));
      if (action === "browser") setMessage("Сервис открыт в браузере. Для завершения сеанса используйте его панель управления. Файлы сохраняются по правилам браузера.");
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
        <div className="devices-switch">
          <fieldset disabled={busy !== null || windowOpen || editing}>
            <legend>Сервис подключения</legend>
            <div className="devices-options">
              {providers.map((id) => (
                <label key={id} className={provider === id ? "is-selected" : ""}>
                  <input type="radio" name="device-provider" value={id} checked={provider === id}
                    onChange={() => { setChoice(id); setMessage(""); setError(""); }} />
                  {services[id].name}
                </label>
              ))}
            </div>
          </fieldset>
          <span className="devices-kind"><ToolIcon name="lock" />
            {host && rustdesk ? "Только на этом ПК" : showComputer ? saved.computer ? "Сохранено на этом Mac" : "Только на этом Mac" : windowOpen ? "Окно открыто" : "Разовый доступ"}
          </span>
        </div>
        <div className="devices-summary">
          <div>
            {host && rustdesk ? <WindowsClient paused={unavailable} onDownload={() => void act("client")} /> : showComputer ? (
              <SavedComputer computer={saved.computer} paused={paused} busy={busy !== null}
                onSave={(name, peerId) => void act("save", { name, peerId })}
                onConnect={() => void act("saved")} onTransfer={() => void act("fileTransfer")}
                onForget={() => act("forget")} />
            ) : <>
              <h2>{host ? "Дать доступ к этому ПК" : editing ? "Настроить RustDesk" : "Управлять рабочим ПК"}</h2>
              {!editing && !windowOpen && <p>{host
                ? service.windows
                : "На рабочем ПК откройте " + service.name + ". В окне сервиса вы увидите " + service.credentials + "."}</p>}
              {checkComputer && saved === undefined && <p role="status">Проверяем сохранённый ПК…</p>}
              {checkComputer && saved === null && <div className="devices-lookup-error" data-network-offline-allowed>
                <p className="devices-server-error" role="alert">Не удалось проверить сохранённый ПК.</p>
                <button type="button" className="secondary small" disabled={busy !== null}
                  onClick={() => setServer(readServer())}>Повторить</button>
              </div>}
              {checkComputer && saved?.supported && !profile && <p className="devices-live">Чтобы сохранить рабочий ПК, укажите свой сервер RustDesk через «Настроить».</p>}
              {checkComputer && saved?.supported === false && <p className="devices-live">Для сохранения ПК нужна macOS 14 или новее.</p>}
            </>}
            {provider === "kontur" && <p className="devices-licence">Оператору нужна учётная запись с доступом к Контур.Админу.</p>}
            {mac && rustdesk && server && <ServerSettings server={server} locked={windowOpen || busy !== null}
              editing={editing} onEdit={(value) => { setEditing(value); setError(""); setMessage(""); }}
              onSave={(value) => {
                setServer(value);
                setEditing(false);
                setMessage(value.kind === "saved" ? "Сервер сохранён на этом Mac." : "Выбран публичный сервер RustDesk.");
              }} />}
            {rustdesk && !mac && <p className="devices-licence">Публичный сервер RustDesk предназначен только для тестов. Не передавайте через него рабочие документы.</p>}
            {!(host && rustdesk) && !editing && !(checkComputer && saved === undefined) && <div className="devices-actions" data-workspace-managed-disabled="true">
              {host ? (
                <button className="primary" type="button" disabled={unavailable} onClick={() => void act("client")}>
                  {busy === "client" ? "Открываем…" : service.site}<ToolIcon name="arrow-right" />
                </button>
              ) : (
                <>
                  {mac && <button className={showComputer ? "secondary" : "primary"} type="button" disabled={unavailable || (serverBlocked && !windowOpen)} onClick={() => void act("operator")}>
                    {busy === "operator" ? "Открываем…" : windowOpen ? "Вернуться к окну" : showComputer ? "Разовое подключение" : "Подключиться"}
                    {!showComputer && <ToolIcon name="arrow-right" />}
                  </button>}
                  {windowOpen && <button type="button" className="secondary devices-close" data-network-offline-allowed
                    disabled={busy === "close"} onClick={() => void act("close")}>Закрыть окно</button>}
                  <button className={mac ? "secondary" : "primary"} type="button" disabled={unavailable || editing}
                    onClick={() => void act("browser")}>{busy === "browser" ? "Открываем…" : mac && rustdesk ? "Отдельный сеанс в браузере" : "Открыть в браузере"}</button>
                </>
              )}
            </div>}
            {windowOpen && <p className="devices-live" role="status">{rustdesk
              ? "Окно RustDesk открыто. Чтобы сменить режим подключения, изменить сервер или забыть ПК, закройте окно."
              : "Окно " + service.name + " открыто. Состояние связи видно в нём. Чтобы сменить сервис, закройте окно."}</p>}
          </div>
          <DevicesIllustration />
        </div>
      </section>

      {loadError && <p className="notice warning" role="status">Состояние окна могло измениться. Вернитесь в раздел для обновления.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
      {status.notice && <p role="alert" className={status.notice === "browserRequired" ? "notice warning" : "notice error"}>{deviceNotice(status.notice, provider)}</p>}

      <div className="devices-detail">
        <section className="devices-panel">
          <h3>{host ? "Подключение с Mac" : "Как подключиться"}</h3>
          <ol>
            {host && rustdesk ? <>
              <li>Откройте RustDesk на этом ПК и проверьте, что он показывает «Готов». Настройки сервера и пароль остаются в самом RustDesk.</li>
              <li>На Mac откройте «Настройки» → «Мои устройства». В карточке ПК нажмите «Подключиться» или «Передать файлы».</li>
              <li>Для первого подключения укажите ID этого ПК в СБК на Mac и пройдите проверку в RustDesk.</li>
            </> : mac && rustdesk && serverBlocked && !editing ? <li>Для встроенного подключения восстановите профиль сервера в разделе «Настроить».</li> : profile && saved?.supported ? <>
              <li>На ПК проверьте, что в настройках RustDesk указаны тот же сервер ID и открытый ключ. Дождитесь статуса «Готов».</li>
              <li>Для входа в один клик задайте постоянный пароль в настройках безопасности RustDesk на ПК. Одноразовый пароль для этого не подойдёт.</li>
              <li>На Mac при первом входе выберите «Запомнить пароль» в RustDesk. В следующий раз нажмите «Подключиться». ПК должен быть включён, а RustDesk — запущен.</li>
              <li>Для другого ПК выберите «Разовое подключение». Введите его ID и подтвердите запрос на ПК или используйте одноразовый пароль.</li>
            </> : profile ? <>
              <li>На Windows проверьте, что в настройках сети RustDesk указаны тот же сервер ID и открытый ключ. Дождитесь статуса «Готов».</li>
              <li>На Mac нажмите «Подключиться» и введите ID рабочего ПК. Подтвердите запрос на ПК или введите одноразовый пароль в RustDesk.</li>
            </> : <>
              <li>{host ? "На Mac откройте «Настройки» → «Мои устройства» и выберите " + service.name + "." : "На Windows в разделе «Настройки» → «Мои устройства» выберите " + service.name + " и откройте сайт. " + service.windows}</li>
              {rustdesk && <li>На Mac нажмите {showComputer ? "«Разовое подключение»" : "«Подключиться»"}. Оставьте окно RustDesk открытым.</li>}
              <li>{service.mac}</li>
              {rustdesk && <li>Подтвердите вход в браузере и вернитесь в то же окно СБК. Введите удалённый ID. Подтвердите запрос на ПК или введите одноразовый пароль.</li>}
            </>}
            {mac && rustdesk && <li>При обрыве связи оставьте окно открытым. Для переподключения может потребоваться новое подтверждение на ПК.</li>}
            {!(host && rustdesk) && <li>После работы завершите сеанс в {service.name}{profile && saved?.supported ? "." : " и закройте клиент на ПК."}</li>}
          </ol>
        </section>
        <section className="devices-panel">
          <h3><ToolIcon name="folder" />Передача файлов</h3>
          <p>{host && rustdesk ? "Для обмена файлами разрешите передачу в настройках безопасности RustDesk на этом ПК. На Mac нажмите «Передать файлы»." : profile && saved?.computer?.matches
            ? "На карточке ПК нажмите «Передать файлы». Откроется файловый менеджер RustDesk. Чтобы получить файл на Mac, отметьте его и нажмите «Скачать»."
            : service.transfer}</p>
          {mac && <>
            <p>Папка на Mac — <strong>Загрузки → СБК Инструменты</strong>. Сверьте число полученных файлов в заголовке окна СБК.</p>
            <div className="devices-actions" data-workspace-managed-disabled="true">
              <button type="button" className="secondary" disabled={unavailable} onClick={() => void act("downloads")}>Открыть загрузки</button>
              <span role="status" className={status.received ? "" : "devices-waiting"}>Получено на Mac — {status.received}</span>
            </div>
            {rustdesk && <div className="devices-keys">
              <h3>Клавиатура Windows</h3>
              <p>Для вставки текста с Mac нажмите <kbd>⌘V</kbd>. Сочетания внутри Windows работают через <kbd>Control</kbd>.</p>
              <p>Щёлкните внутри удалённого рабочего стола. Для сохранения нажмите <kbd>Control</kbd> + <kbd>S</kbd> (Ы). Для выделения всего текста — <kbd>Control</kbd> + <kbd>A</kbd> (Ф).</p>
              <p>Если вместо команды вводятся буквы, выберите «Режим сопоставления» в настройках клавиатуры RustDesk.</p>
            </div>}
          </>}
          {host && <p>Разрешайте передачу файлов только своему устройству. Остановить доступ можно в клиенте Windows.</p>}
        </section>
      </div>
      <div className="devices-note">
        <ToolIcon name="about" />
        <p>Соединение проходит через {service.name}. Нужен интернет. {profile && saved?.supported && "Для сохранённого ПК RustDesk может запомнить вход в отдельном профиле на этом Mac. "}СБК не добавляет данные входа и полученные файлы в общую базу.</p>
      </div>
    </div>
  );
}
