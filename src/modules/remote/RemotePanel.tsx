import { useClipboardAction } from "../../hooks/useClipboardAction";
import { useEffect, useRef, useState } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime } from "../../lib/networkDiagnostics";
import { inviteLifetime, rememberOrigin, savedOrigin, type RemoteIdentity, type SessionView } from "../collaboration/session";
import { EnotDeskPanel } from "./EnotDeskPanel";
import { RemoteFiles } from "./RemoteFiles";
import { JointWorkspace } from "./JointWorkspace";
import { useRemote } from "./useRemote";
import "./remote.css";

const storage = "sbk-tools:remote:device-v1";
function getIdentity(): RemoteIdentity {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const platform = /Windows/.test(agent) ? "Windows" : /Macintosh/.test(agent) ? "Mac" : "СБК";
  let device = "";
  try { device = localStorage.getItem(storage) ?? ""; } catch { /* use temporary identity */ }
  if (!/^[A-F0-9]{12}$/.test(device)) {
    device = Array.from(crypto.getRandomValues(new Uint8Array(6)), n => n.toString(16).padStart(2, "0")).join("").toUpperCase();
    try { localStorage.setItem(storage, device); } catch { /* temporary */ }
  }
  return { device, platform };
}
function pretty(id: string) { return id.replace(/(.{4})(?=.)/g, "$1 "); }

function Invite({ code }: { code: string }) {
  const field = useRef<HTMLInputElement>(null);
  const clipboard = useClipboardAction(code);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const shown = shownFor === code;
  useEffect(() => { setShownFor(null); }, [code]);
  useEffect(() => {
    if (clipboard.failed && shown) {
      field.current?.focus();
      field.current?.select();
    }
  }, [clipboard.failed, shown]);
  function copy() {
    return clipboard.copy(code, { onResult: ok => { if (!ok) setShownFor(code); } });
  }
  return <>
    <h3>Приглашение готово</h3>
    <p>Передайте код лично второму участнику. Дождитесь его запроса и сверьте номер на двух экранах.</p>
    <div className="sr-row">
      <input className="sr-secret" aria-label="Ваш одноразовый код" ref={field} readOnly type={shown ? "text" : "password"}
        autoComplete="off" spellCheck={false} value={code} />
      <button type="button" className="secondary" onClick={() => setShownFor(shown ? null : code)}>{shown ? "Скрыть" : "Показать"}</button>
      <button type="button" className="primary" disabled={clipboard.pending} onClick={copy}>Скопировать код</button>
    </div>
    {clipboard.copied && <small role="status">Код скопирован</small>}
    {clipboard.failed && <small role="status">Скопируйте выделенный код вручную.</small>}
  </>;
}

function Countdown({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((start + inviteLifetime - now) / 1000));
  return <small>До истечения кода · {Math.floor(left / 60)} мин {left % 60} с</small>;
}

function ExchangeText({ incoming, publish }: { incoming: string; publish: (v: string) => void }) {
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState("");
  const clipboard = useClipboardAction(incoming);
  const received = useRef<HTMLTextAreaElement>(null);
  function copy() {
    return clipboard.copy(incoming, { onResult: ok => {
      if (!ok) { received.current?.focus(); received.current?.select(); }
    } });
  }
  function send(text: string) { publish(text); setSent(text); }
  return <section className="sr-card sr-clip">
    <h3>Обмен текстом</h3>
    <p>Собеседнику будет виден только последний отправленный фрагмент.</p>
    <textarea rows={3} value={draft} aria-label="Текст для передачи" maxLength={1000} placeholder="Введите или вставьте текст"
      onChange={e => setDraft(e.target.value)} />
    <div className="sr-row">
      <button type="button" className="secondary small" disabled={!draft.trim() || draft === sent} onClick={() => send(draft)}>Передать текст</button>
      {sent && <button type="button" className="secondary small" onClick={() => send("")}>Убрать текст</button>}
      <small>{draft.length} / 1 000</small>
    </div>
    {incoming && <>
      <label className="sr-field">Полученный текст<textarea ref={received} rows={3} readOnly value={incoming} /></label>
      <div className="sr-row">
        <button type="button" className="secondary small" disabled={clipboard.pending} onClick={copy}>Скопировать текст</button>
        <small role="status">{clipboard.copied ? "Скопировано" : clipboard.failed ? "Скопируйте выделенный текст вручную." : ""}</small>
      </div>
    </>}
  </section>;
}

function Room({ session, view }: { session: ReturnType<typeof useRemote>; view: SessionView }) {
  const { phase, remote } = view;
  const active = phase === "active";
  const request = phase === "request";
  const bar = () => <div className="sr-bar">
      <div className="sr-label"><span className={active ? "sr-live" : "sr-pending"} />
        <strong>{active ? "На связи" : request ? "Запрос на подключение" : "Подключение"}</strong>
        <span>{view.online ? "Интернет" : "Общая папка"}</span>
      </div>
      {remote && <div className="sr-peer">
        {view.peer !== remote.platform + " · " + remote.device.slice(-4) && <><bdi>{view.peer}</bdi> · </>}
        {remote.platform} · {pretty(remote.device)}
      </div>}
      <button type="button" className="secondary sr-stop" data-network-offline-allowed onClick={() =>
        session.stop(request ? "Запрос отклонён." : active ? "Сеанс завершён." : "Подключение отменено.")}>
        {request ? "Отклонить" : active ? "Завершить сеанс" : "Отменить"}</button>
    </div>;
  if (active && remote) return <JointWorkspace bar={bar} session={session} view={view}>
    <RemoteFiles transfer={session.transfer} publish={session.file} />
    <ExchangeText incoming={remote.text} publish={session.text} />
  </JointWorkspace>;
  return <>
    {bar()}
    <section className="sr-card sr-consent">
      {phase === "inviting" ? <Invite code={view.code} /> : <>
        <h3>{request ? "Сверьте номер с собеседником" : phase === "waiting" ? "Ожидаем подтверждения" : "Устанавливаем связь"}</h3>
        <div className="sr-pin">{view.verification}</div>
        <p>Номер должен совпадать на обоих экранах. Если он отличается или вы не знаете собеседника, отмените подключение.</p>
        <p>После подключения вы увидите общий черновик. Для показа экрана или окна потребуется отдельно выбрать источник на своём компьютере. Мышь и клавиатура остаются у владельца.</p>
        {request && <div><button type="button" className="primary" disabled={session.busy} onClick={session.accept}>Принять</button></div>}
      </>}
      <Countdown start={view.created!} />
    </section>
  </>;
}

export function RemotePanel() {
  const session = useRemote();
  const [identity] = useState(getIdentity);
  const [name, setName] = useState(() => identity.platform + " · " + identity.device.slice(-4));
  const [online, setOnline] = useState(false);
  const [address, setAddress] = useState("");
  const [saved, setSaved] = useState("");
  const [addressStatus, tellAddress] = useState("");
  const [code, setCode] = useState("");
  const edited = useRef(false);
  const desktop = isDesktopRuntime();
  const disabled = !desktop || session.paused || session.busy;
  const canStart = !disabled && name.trim() && (!online || address.trim());
  useEffect(() => {
    if (!desktop || session.paused || edited.current) return;
    let mounted = true;
    void savedOrigin().then(value => {
      if (mounted && !edited.current) { setAddress(value); setSaved(value); }
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [desktop, session.paused]);
  function start(join: boolean) {
    if (!canStart || (join && !code.trim())) return;
    void session.begin(name, identity, online ? address : undefined, join ? code : undefined);
    setCode("");
  }
  return <section className="sbk-remote" aria-label="СБК Remote" data-workspace-viewer-allowed>
    {session.view && !session.paused ? <Room session={session} view={session.view} /> : <>
      <EnotDeskPanel paused={session.paused} />
      <section className="sr-card sr-setup">
        <div className="sr-head">
          <div><h2>Общий черновик и показ экрана</h2><p>Расчёты, заметки и обмен документами внутри СБК.</p></div>
          <div className="sr-id"><ToolIcon name="devices" /><div><small>Это устройство · {identity.platform}</small>
            <strong>{pretty(identity.device)}</strong></div></div>
        </div>
        <div className="sr-form">
          <div className="sr-field">Способ подключения
            <div className="co-methods" role="group" aria-label="Способ подключения">
              {[false, true].map(net => <button type="button" disabled={session.busy} key={String(net)} aria-pressed={online === net}
                onClick={() => { if (net !== online) { setOnline(net); setCode(""); tellAddress(""); session.stop(""); } }}>
                {net ? "Через интернет" : "Общая папка"}</button>)}
            </div>
          </div>
          <label className="sr-field">Ваше имя на втором компьютере
            <input maxLength={40} disabled={disabled} value={name} onChange={e => setName(e.target.value)} autoComplete="off" /></label>
        </div>
        {online ? <>
          <div className="sr-row sr-address"><label className="sr-field">Адрес сервера СБК на обоих компьютерах
            <input value={address} disabled={disabled} spellCheck={false} inputMode="url" autoComplete="off"
              onChange={e => { edited.current = true; setAddress(e.target.value); tellAddress(""); }} placeholder="https://example.org" /></label>
            <button type="button" className="secondary" disabled={disabled || (!saved && !address.trim())} onClick={() => {
              const next = saved === address.trim() ? "" : address.trim();
              try {
                rememberOrigin(next);
                edited.current = true;
                setAddress(next);
                setSaved(next);
                tellAddress(next ? "Адрес сохранён на этом устройстве." : "Сохранённый адрес удалён.");
              } catch (e) { tellAddress(e instanceof Error ? e.message : "Не удалось сохранить адрес."); }
            }}>{saved && (!address.trim() || saved === address.trim()) ? "Забыть адрес" : "Сохранить адрес"}</button>
          </div>
          {addressStatus && <p role="status">{addressStatus}</p>}
        </> : <p>Откройте на обоих компьютерах одну рабочую папку с правом записи. Интернет не требуется.</p>}
      </section>
      {!desktop && <p className="sr-note">Для подключения откройте настольное приложение СБК.</p>}
      {session.notice && <p className="sr-note" role="status">{session.notice}</p>}
      {session.busy ? <div className="sr-bar" role="status">Устанавливаем связь…
        <button type="button" className="secondary" onClick={() => session.stop("Подключение отменено.")}>Отменить</button></div>
      : <div className="sr-duo">
        <section className="sr-card">
          <h3>Пригласить участника</h3>
          <p>Передайте одноразовый код собеседнику. У вас будет 5 минут, чтобы подтвердить его запрос.</p>
          <button type="button" className="primary" disabled={!canStart} onClick={() => start(false)}>Создать сеанс<ToolIcon name="arrow-right" /></button>
        </section>
        <form className="sr-card" onSubmit={e => { e.preventDefault(); start(true); }} autoComplete="off">
          <h3>Подключиться по коду</h3>
          <input type="password" autoComplete="off" aria-label="Код приглашения СБК Remote" disabled={disabled} spellCheck={false}
            maxLength={64} placeholder={online ? "SBK-W-…" : "SBK-L-…"} value={code} onChange={e => setCode(e.target.value)} />
          <button type="submit" className="secondary" disabled={!canStart || !code.trim()}>Запросить подключение</button>
        </form>
      </div>}
      <div className="sr-hint"><ToolIcon name="lock" /><p>В общем черновике можно запросить показ экрана. Управление компьютером и права на базу не передаются.</p></div>
    </>}
  </section>;
}
