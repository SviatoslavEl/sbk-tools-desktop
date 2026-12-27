import { writeClipboardText } from "../../lib/clipboard";
import { useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { meshOrigin } from "../devices/meshCentralPortal";
import "./enotDesk.css";

type Status = { platform: string; operatorOpen: boolean; operatorOrigin: string | null; helpAvailable: boolean; helpRunning: boolean; requestedOrigin?: string | null };
type Action = "operator" | "help" | "close" | "closeHelp";
type View = { status: Status | null; pending: Action | null; stale: boolean; error: string; helpAddress: string };
const initial: View = { status: null, pending: null, stale: false, error: "", helpAddress: "" };
const storage = "sbk.devices.enotdesk.origin.v1";
const mainWindow = () => isDesktopRuntime() && getCurrentWindow().label === "main";

export function enotDeskOrigin(raw: string) {
  // Share the public host checks only. EnotDesk has its own port and address book entry.
  const match = /^(https:\/\/[a-z\d.-]{1,253})(?::([1-9]\d{0,4}))?\/?$/i.exec(raw.trim());
  if (!match) return null;
  const host = meshOrigin(match[1]);
  const port = Number(match[2] ?? "443");
  if (!host || port > 65535) return null;
  return port === 443 ? host : host + ":" + port;
}

function savedOrigin() {
  try { return enotDeskOrigin(window.localStorage.getItem(storage) ?? "") ?? ""; }
  catch { return ""; }
}

export function saveEnotDeskOrigin(address: string) {
  if (address === "") return window.localStorage.removeItem(storage);
  const origin = enotDeskOrigin(address);
  if (!origin) throw new Error("Проверьте адрес сервера EnotDesk.");
  window.localStorage.setItem(storage, origin);
}

export async function copyEnotDeskOrigin(address: string) {
  const origin = enotDeskOrigin(address);
  if (!origin || !mainWindow() || networkAccessIsPaused()) throw new Error("Адрес недоступен.");
  await writeClipboardText(origin);
}

// Returning to the tab can fail before the first status is available. The native
// stop command only affects the local helper started by this instance of SBK.
function canCloseHelp({ status, stale }: View) {
  return status?.helpRunning || (stale && (!status || status.platform === "windows"));
}

export function watchEnotDesk(change: (view: View) => void) {
  let view = initial;
  let active = mainWindow();
  let revision = 0;
  let refreshAfterAction = false;
  let checkHelp: ReturnType<typeof setTimeout> | undefined;

  function update(patch: Partial<View>) {
    view = { ...view, ...patch };
    // The portable app can be closed on a second screen without focusing SBK.
    // Recheck local process state only while that window is open.
    clearTimeout(checkHelp);
    if (view.status?.helpRunning && !view.stale && !view.pending) {
      checkHelp = setTimeout(refresh, 3000);
    }
    change(view);
  }

  async function refresh() {
    if (!active) return;
    if (view.pending) { refreshAfterAction = true; return; }
    const request = ++revision;
    try {
      const status = await invoke<Status>("enotdesk_status");
      if (active && request === revision) update({ status, stale: false, helpAddress: status.helpRunning ? enotDeskOrigin(status.requestedOrigin ?? "") ?? view.helpAddress : "" });
    } catch {
      if (active && request === revision) update({ stale: true });
    }
  }

  async function act(action: Action, raw = "") {
    if (!active || view.pending) return;
    const { status, stale } = view;
    const address = enotDeskOrigin(raw) ?? "";
    if (action === "close") {
      if (!status?.operatorOpen && (!stale || status?.helpRunning)) return;
    } else if (action === "closeHelp") {
      if (!canCloseHelp(view)) return;
    } else {
      if (!address || stale || !status || status.helpRunning || networkAccessIsPaused()) return;
      if (status.platform !== "macos" && status.platform !== "windows") return;
      if (status.operatorOpen && address !== status.operatorOrigin) return;
      if (action === "help" && (status.platform !== "windows" || !status.helpAvailable || status.operatorOpen)) return;
    }
    ++revision; // Ignore a pending status read from before this action.
    update({ pending: action, error: "" });
    try {
      const next = await (action === "close" ? invoke<Status>("enotdesk_close_operator")
        : action === "closeHelp" ? invoke<Status>("enotdesk_close_help")
        : action === "help" ? invoke<Status>("enotdesk_open_help", { address })
        : invoke<Status>("enotdesk_open_operator", { address }));
      if (active) update({ status: next, stale: false, pending: null, helpAddress: next.helpRunning ? (action === "help" ? address : view.helpAddress) : "" });
    } catch (reason) {
      if (!active) return;
      const error = typeof reason === "string" && /[а-яё]/i.test(reason) && !/[:/\\@?#]/.test(reason)
        ? reason : "Не удалось выполнить действие в EnotDesk. Проверьте окно приложения и повторите попытку.";
      update({ pending: null, error });
      refreshAfterAction = true;
    }
    if (refreshAfterAction) { refreshAfterAction = false; void refresh(); }
  }

  if (!active) return { act, refresh, dispose() {} };
  const events = listen("enotdesk-operator-changed", refresh);
  window.addEventListener("focus", refresh);
  void events.then(refresh, refresh);
  return { act, refresh, dispose() {
    if (!active) return;
    active = false;
    clearTimeout(checkHelp);
    window.removeEventListener("focus", refresh);
    void events.then(stop => stop()).catch(() => undefined);
  } };
}

type Controller = ReturnType<typeof watchEnotDesk>;

export function EnotDeskPanel({ paused }: { paused: boolean }) {
  const main = mainWindow();
  const [view, setView] = useState(initial);
  const controller = useRef<Controller | null>(null);
  useEffect(() => {
    if (!main) return;
    const current = watchEnotDesk(setView);
    controller.current = current;
    return () => { controller.current = null; current.dispose(); };
  }, [main]);
  if (!main) return null;
  return <EnotDeskControls paused={paused} view={view}
    act={(action, target) => controller.current?.act(action, target)}
    refresh={() => controller.current?.refresh()} />;
}

export function EnotDeskControls({ paused, view, act, refresh }: {
  paused: boolean; view: View;
  act: (action: Action, address?: string) => void;
  refresh: () => void;
}) {
  const id = useId();
  const [saved, setSaved] = useState(savedOrigin);
  const [address, setAddress] = useState(saved);
  const [touched, setTouched] = useState(false);
  const [localError, setLocalError] = useState("");
  const [copied, setCopied] = useState("");
  const copyRequest = useRef(0);
  const { status, pending, stale, error, helpAddress } = view;
  const origin = enotDeskOrigin(address);
  const invalid = touched && Boolean(address.trim()) && !origin;
  const forget = Boolean(saved && (saved === origin || !address.trim()));
  const opened = status?.operatorOpen;
  const target = enotDeskOrigin(status?.operatorOrigin ?? "");
  const win = status?.platform === "windows";
  const help = win && status.helpAvailable;
  const running = status?.helpRunning;
  const copyTarget = running ? enotDeskOrigin(helpAddress) : origin;
  const disabled = paused || pending !== null;

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(""), 2300);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    if (disabled || !copyTarget) return;
    const request = ++copyRequest.current;
    setCopied("");
    setLocalError("");
    try {
      await copyEnotDeskOrigin(copyTarget);
      if (request === copyRequest.current) setCopied(copyTarget);
    } catch {
      if (request === copyRequest.current) setLocalError("Не удалось скопировать адрес. Выделите текст и скопируйте вручную.");
    }
  }

  function remember() {
    if (disabled || (!forget && !origin)) return;
    const next = forget ? "" : origin ?? "";
    try {
      saveEnotDeskOrigin(next);
      ++copyRequest.current;
      setCopied("");
      setSaved(next);
      setAddress(next);
      setLocalError("");
    } catch { setLocalError("Не удалось обновить сохранённый адрес на этом компьютере."); }
  }

  const copyButton = <button type="button" className="secondary" disabled={disabled || !copyTarget} onClick={copy} aria-live="polite">
    {copied && copied === copyTarget ? "Адрес скопирован" : "Скопировать адрес"}</button>;
  const operator = <button type="button" className={help ? "secondary" : "primary"} disabled={disabled || !origin}
    onClick={() => act("operator", address)}>{pending === "operator" ? "Открываем…" : "Открыть консоль"}</button>;

  return <section className="sr-card sr-enot" aria-labelledby={id} data-workspace-managed-disabled="true">
    <h3 id={id}><ToolIcon name="devices" />Разовая помощь · EnotDesk</h3>
    {stale ? <div className="sr-row" data-network-offline-allowed>
      <p role="alert">Не удалось проверить состояние окна EnotDesk.</p>
      <button type="button" className="secondary small" disabled={!!pending} onClick={refresh}>Повторить</button>
    </div> : !status ? <p role="status">Проверяем состояние окна…</p>
    : running ? <>
      <p role="status">Клиент помощи запущен.{!paused && " Перед запросом сверьте сервер в окне EnotDesk."}
        {copyTarget && !paused && " Если адрес отличается, вставьте скопированный адрес."}</p>
      {copyTarget && !paused && <div className="sr-row"><span>Адрес для сверки</span><bdi>{copyTarget}</bdi>{copyButton}</div>}
      <p>{!paused && "Перед подтверждением проверьте имя специалиста. "}Чтобы завершить сеанс, закройте окно EnotDesk.</p>
    </> : opened ? <p role="status">Окно консоли открыто{target && <> · <bdi>{target}</bdi></>}. Состояние сеанса видно в консоли. Скачивание файлов в этом окне отключено.</p>
    : !win && status.platform !== "macos" ? <p>Разовая помощь доступна в СБК на Mac и Windows.</p>
    : !paused && <>
      {win && !help && <p role="status">В этой сборке недоступен клиент для получения помощи. Можно открыть консоль оператора.</p>}
      {help ? <p>В отдельном окне EnotDesk сверьте адрес сервера. Подтверждайте доступ к экрану, мыши, клавиатуре и файлам только знакомому специалисту.</p>
        : <p>Укажите адрес своего сервера. Консоль откроется в отдельном окне СБК. Управление нужно подтвердить на Windows.</p>}
      <div className="sr-row sr-address">
        <label className="sr-field">Адрес сервера EnotDesk
          <input type="text" inputMode="url" spellCheck={false} autoComplete="off" autoCapitalize="none" maxLength={268}
            value={address} disabled={disabled} placeholder="https://…" aria-invalid={invalid}
            aria-describedby={invalid ? id + "-error" : undefined} onBlur={() => setTouched(true)}
            onChange={event => {
              ++copyRequest.current;
              setAddress(event.currentTarget.value);
              setCopied("");
              setLocalError("");
            }} />
        </label>
        {help && copyButton}
        <button type="button" className="secondary" disabled={disabled || (!forget && !origin)}
          onClick={remember}>{forget ? "Забыть адрес" : "Сохранить адрес"}</button>
        {!help && operator}
      </div>
      {invalid && <p role="alert" id={id + "-error"}>Укажите HTTPS-адрес публичного сервера без пути, параметров и данных входа.</p>}
      {help && <div className="sr-row">
        <button type="button" className="primary" disabled={disabled || !origin} onClick={() => act("help", address)}>
          {pending === "help" ? "Открываем…" : "Получить помощь на этом ПК"}</button>
        {operator}
      </div>}
    </>}
    {paused && <p role="status">Доступ к сети в СБК приостановлен.</p>}
    {canCloseHelp(view) && <div className="sr-row">
      <button className="secondary" type="button" data-network-offline-allowed disabled={!!pending}
        onClick={() => act("closeHelp")}>{pending === "closeHelp" ? "Закрываем…" : "Закрыть клиент помощи"}</button>
    </div>}
    {(opened || (stale && !running)) && <div className="sr-row">
      {!stale && !running && target && <button className="primary" type="button" disabled={disabled}
        onClick={() => act("operator", target)}>Вернуться в консоль</button>}
      <button className="secondary" type="button" data-network-offline-allowed disabled={!!pending}
        onClick={() => act("close")}>{pending === "close" ? "Закрываем…" : "Закрыть консоль"}</button>
    </div>}
    {localError && !opened && !paused && <p role="alert">{localError}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
