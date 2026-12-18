import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, useNetworkAccess } from "../../lib/networkDiagnostics";
import { deviceAction, latestStatus, readDeviceStatus, services, type Action, type DeviceStatus, type Provider } from "./deviceAccess";
import "./devices.css";

const providers: Provider[] = ["rustdesk", "kontur"];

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
  const [busy, setBusy] = useState<Action | null>(null);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);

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
  const windowOpen = status.window !== null;
  const unavailable = paused || busy !== null;

  async function act(action: Action) {
    if (pending.current || (paused && action !== "close")) return;
    pending.current = true;
    setBusy(action);
    setError("");
    setMessage("");
    try {
      const next = await deviceAction(action, provider);
      setStatus((previous) => latestStatus(previous, next));
      if (action === "browser") setMessage("Сервис открыт в браузере. Для завершения сеанса используйте его панель управления. Файлы сохраняются по правилам браузера.");
      if (action === "client") setMessage("Страница загрузки открыта в браузере. Запустите клиент вручную и проверьте, кто запрашивает доступ.");
    } catch (reason) {
      setError(typeof reason === "string" && reason ? reason : "Не удалось выполнить действие. Повторите попытку.");
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return (
    <div className="devices" data-workspace-viewer-allowed>
      <section className="devices-panel" aria-label="Разовое подключение">
        <div className="devices-switch">
          <fieldset disabled={busy !== null || windowOpen}>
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
          <span className="devices-kind"><ToolIcon name="lock" />Разовый доступ</span>
        </div>
        <div className="devices-summary">
          <div>
            <h2>{host ? "Дать доступ к этому ПК" : "Управлять рабочим ПК"}</h2>
            <p>{host
              ? service.windows
              : "На рабочем ПК откройте " + service.name + ". В окне сервиса вы увидите " + service.credentials + "."}</p>
            {provider === "kontur" && <p className="devices-licence">Оператору нужна учётная запись с доступом к Контур.Админу.</p>}
            <div className="devices-actions" data-workspace-managed-disabled="true">
              {host ? (
                <button className="primary" type="button" disabled={unavailable} onClick={() => void act("client")}>
                  {busy === "client" ? "Открываем…" : service.site}<ToolIcon name="arrow-right" />
                </button>
              ) : (
                <>
                  {mac && <button className="primary" type="button" disabled={unavailable} onClick={() => void act("operator")}>
                    {busy === "operator" ? "Открываем…" : windowOpen ? "Вернуться к окну" : "Подключиться"}<ToolIcon name="arrow-right" />
                  </button>}
                  {windowOpen && <button type="button" className="secondary devices-close" data-network-offline-allowed
                    disabled={busy === "close"} onClick={() => void act("close")}>Закрыть окно</button>}
                  <button className={mac ? "secondary" : "primary"} type="button" disabled={unavailable}
                    onClick={() => void act("browser")}>{busy === "browser" ? "Открываем…" : "Открыть в браузере"}</button>
                </>
              )}
            </div>
            {windowOpen && <p className="devices-live" role="status">Окно {service.name} открыто. Состояние связи видно в нём. Чтобы сменить сервис, закройте окно.</p>}
          </div>
          <DevicesIllustration />
        </div>
      </section>

      {loadError && <p className="notice warning" role="status">Состояние окна могло измениться. Вернитесь в раздел для обновления.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}
      {status.notice === "browserRequired" && <p role="alert" className="notice warning">Сервис запросил переход за пределы встроенного окна. Если вход не завершён, выберите «Открыть в браузере».</p>}
      {status.notice === "downloadFailed" && <p role="alert" className="notice error">Не удалось сохранить файл. Проверьте имя и права на папку загрузок или повторите передачу в браузере.</p>}

      <div className="devices-detail">
        <section className="devices-panel">
          <h3>{host ? "Подключение с Mac" : "Как подключиться"}</h3>
          <ol>
            <li>{host ? "На Mac откройте «Мои устройства» и выберите " + service.name + "." : "На Windows в «Моих устройствах» выберите " + service.name + " и откройте сайт. " + service.windows}</li>
            <li>{service.mac}</li>
            <li>После работы завершите сеанс в {service.name} и закройте клиент на ПК.</li>
          </ol>
        </section>
        <section className="devices-panel">
          <h3><ToolIcon name="folder" />Передача файлов</h3>
          <p>{service.transfer}</p>
          {mac && <>
            <p>Из встроенного окна файлы попадут в папку <strong>Загрузки → СБК Инструменты</strong>.</p>
            <div className="devices-actions" data-workspace-managed-disabled="true">
              <button type="button" className="secondary" disabled={unavailable} onClick={() => void act("downloads")}>Открыть загрузки</button>
              {status.received > 0 && <span role="status">Получено за время работы СБК — {status.received}</span>}
            </div>
          </>}
          {host && <p>Разрешайте передачу файлов только своему устройству. Остановить доступ можно в клиенте Windows.</p>}
        </section>
      </div>
      <div className="devices-note">
        <ToolIcon name="about" />
        <p>Соединение проходит через {service.name}. Нужен интернет. СБК не сохраняет пароли и не добавляет полученные файлы в общую базу.</p>
      </div>
    </div>
  );
}
