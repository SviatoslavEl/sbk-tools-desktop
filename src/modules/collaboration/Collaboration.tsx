import { writeClipboardText } from "../../lib/clipboard";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import { isDesktopRuntime, networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { MyDevices } from "../devices/MyDevices";
import { EnotDeskPanel } from "../remote/EnotDeskPanel";
import { GlobalSearch } from "../search/GlobalSearch";
import { isSection, messageError, nameError, relayOrigin, rememberOrigin, savedOrigin, sections, Session, type Content, type Section, type SessionView } from "./session";
import "./collaboration.css";

type Open = (section: Section, id?: string) => void;

function explain(e: unknown) {
  return typeof e === "string" ? e : e instanceof Error ? e.message : "Не удалось связаться со вторым компьютером.";
}

function useSession() {
  const paused = useNetworkAccess().phase !== "connected";
  const [joint, setJoint] = useState(false);
  const [view, setView] = useState<SessionView | null>(null);
  const [notice, setNotice] = useState("");
  const [interrupted, setInterrupted] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = useRef<Session | null>(null);
  const generation = useRef(0);
  const acting = useRef(false);

  function stop(reason: string, unexpected = false) {
    const session = current.current;
    current.current = null;
    const token = ++generation.current;
    acting.current = false;
    setView(null);
    setBusy(false);
    setInterrupted(unexpected);
    setNotice(reason);
    if (session) void session.close().catch(() => {
      if (token === generation.current && !networkAccessIsPaused()) setNotice(reason + " Проверьте доступ к месту обмена.");
    });
  }

  useEffect(() => {
    const leave = () => {
      generation.current++;
      const session = current.current;
      current.current = null;
      if (session) void session.close().catch(() => undefined);
    };
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); leave(); };
  }, []);
  useEffect(() => {
    if (paused && (current.current || acting.current)) stop("Сеанс завершён при отключении сети.", true);
  }, [paused]);

  async function start(name: string, origin: string | undefined, invite?: string) {
    if (current.current || acting.current || networkAccessIsPaused()) return;
    const token = ++generation.current;
    acting.current = true;
    setBusy(true);
    setNotice("");
    setInterrupted(false);
    try {
      const session = invite === undefined
        ? await Session.invite(name, origin)
        : await Session.join(name, invite, origin);
      if (token !== generation.current || networkAccessIsPaused()) { await session.close(); return; }
      current.current = session;
      setView(session.view());
    } catch (e) {
      if (token === generation.current) setNotice(explain(e));
    } finally {
      if (token === generation.current) { acting.current = false; setBusy(false); }
    }
  }

  const session = current.current;
  useEffect(() => {
    if (!session) return;
    let timer: number;
    const update = async () => {
      if (current.current !== session) return;
      try {
        const next = await session.tick();
        if (current.current === session) setView(next);
      } catch (e) {
        if (current.current === session) stop(explain(e), true);
      }
      if (current.current === session) timer = window.setTimeout(update, 1500);
    };
    timer = window.setTimeout(update, 800);
    return () => window.clearTimeout(timer);
  }, [session]);

  async function act(action: "accept" | Content | number) {
    if (!session || acting.current || paused || current.current !== session) return false;
    acting.current = true;
    setBusy(true);
    try {
      const next = await (action === "accept" ? session.accept()
        : typeof action === "number" ? session.complete(action) : session.send(action));
      if (current.current !== session) return false;
      setView(next);
      return true;
    } catch (e) {
      if (current.current === session) stop(explain(e), true);
      return false;
    } finally {
      if (current.current === session) { acting.current = false; setBusy(false); }
    }
  }
  return { view, busy, notice, setNotice, interrupted, start, act, stop, paused, joint, setJoint };
}

const Collaboration = createContext<ReturnType<typeof useSession> | null>(null);

export function CollaborationProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  return <Collaboration.Provider value={session}>{children}</Collaboration.Provider>;
}

export function DeviceHub() {
  const session = useContext(Collaboration);
  const workspace = Boolean(session?.joint);
  const [portal, setPortal] = useState<"rust" | "enot">("rust");
  const paused = useNetworkAccess().phase !== "connected";
  function showPortal(next: typeof portal) {
    setPortal(next);
    session?.setJoint(false);
  }
  return <>
    <div className="co-tools" role="group" aria-label="Инструменты подключения" data-network-offline-allowed>
      <button type="button" aria-pressed={!workspace && portal === "rust"} onClick={() => showPortal("rust")}><ToolIcon name="devices" />RustDesk</button>
      {isDesktopRuntime() && <button type="button" aria-pressed={!workspace && portal === "enot"} onClick={() => showPortal("enot")}><ToolIcon name="devices" />EnotDesk</button>}
      <button type="button" aria-pressed={workspace} onClick={() => session?.setJoint(true)}><ToolIcon name="staff" />Совместная работа</button>
    </div>
    {session && workspace ? <PairPanel session={session} /> : portal === "enot" ? <EnotDeskPanel paused={paused} /> : <MyDevices />}
  </>;
}

function PairPanel({ session }: { session: ReturnType<typeof useSession> }) {
  const { view, busy, start, act, paused, stop } = session;
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [online, setOnline] = useState(false);
  const [saved, setSaved] = useState("");
  const [draftAddress, setAddress] = useState<string | null>(null);
  const address = draftAddress ?? saved;
  const [addressError, setAddressError] = useState("");
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState("");
  const [copying, setCopying] = useState(false);
  const pendingCopy = useRef<string | null>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const reading = online && !paused && !view;
  useEffect(() => {
    if (!reading || draftAddress !== null) return;
    let active = true;
    setChecking(true);
    setAddressError("");
    void savedOrigin().then(value => {
      if (active) setSaved(value);
    }).catch(() => { if (active) setAddressError("Укажите адрес сервера совместной работы."); })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [reading, draftAddress]);
  let origin = "", serverError = "";
  if (online && address.trim()) {
    try { origin = relayOrigin(address); } catch (e) { serverError = explain(e); }
  }
  function saveAddress() {
    if (serverError || checking || busy || networkAccessIsPaused()) return;
    try {
      rememberOrigin(origin);
      setSaved(origin);
      setAddress(origin);
      setAddressError("");
    } catch { setAddressError("Не удалось изменить адрес на этом компьютере. Проверьте доступ к настройкам."); }
  }
  useEffect(() => {
    if (view) setCode("");
  }, [Boolean(view)]);
  useEffect(() => {
    pendingCopy.current = null;
    setCopying(false);
    setCopied("");
    return () => { pendingCopy.current = null; };
  }, [view?.code]);
  async function copy() {
    if (!view?.code || pendingCopy.current || networkAccessIsPaused()) return;
    pendingCopy.current = view.code;
    setCopying(true);
    setCopied("");
    try {
      await writeClipboardText(view.code);
      if (pendingCopy.current === view.code) setCopied("Код скопирован");
    } catch {
      if (pendingCopy.current !== view.code) return;
      codeField.current?.select();
      setCopied("Скопируйте выделенный код вручную");
    } finally {
      if (pendingCopy.current === view.code) {
        pendingCopy.current = null;
        setCopying(false);
      }
    }
  }
  if (!isDesktopRuntime()) return <p className="notice">Откройте раздел в настольном приложении СБК.</p>;
  const offline = paused || busy;
  const invalidName = nameError(name);
  const disabled = offline || !!invalidName || (online && (!origin || checking));
  const target = online ? origin : undefined;
  return <div className="co-panel" data-workspace-managed-disabled="true">
    {!view ? <>
      <div className="co-head">
        <h2>Работа вдвоём в СБК</h2>
        <p>Обсуждайте задачи и делитесь ссылками на разделы. Каждый работает со своими правами.</p>
      </div>
      <div className="co-connect">
        <div className="co-methods" role="group" aria-label="Способ подключения" data-network-offline-allowed>
          {[false, true].map(net => <button key={String(net)} type="button" disabled={busy} aria-pressed={online === net}
            onClick={() => { setOnline(net); setAddressError(""); if (!session.interrupted) session.setNotice(""); }}>{net ? "Через интернет" : "Общая папка"}</button>)}
        </div>
        <label>Ваше имя<input type="text" autoComplete="off" maxLength={40} value={name} disabled={offline}
          aria-invalid={!!name && !!invalidName} placeholder="Как вас увидит коллега" onChange={e => setName(e.target.value)} />
          {name && invalidName && <span className="field-error" role="alert">{invalidName}</span>}</label>
      </div>
      <p className="co-hint">{online
        ? "Внешний компьютер подключается через отдельный канал СБК. На обоих устройствах укажите один адрес сервера."
        : "В обеих копиях СБК выберите одну рабочую папку. Для обмена нужны права на создание временных файлов."}</p>
      {online && <div className="co-server">
        <label>Сервер совместной работы
          <input type="text" autoComplete="off" spellCheck={false} inputMode="url" disabled={offline || checking} aria-invalid={!!serverError} value={address}
            placeholder="https://example.org" onChange={e => { setAddress(e.target.value); setAddressError(""); }} />
        </label>
        <button type="button" className="secondary small" disabled={offline || checking || !!serverError || origin === saved}
          onClick={saveAddress}>{origin && saved === origin ? "Адрес сохранён" : address.trim() || !saved ? "Запомнить адрес" : "Забыть адрес"}</button>
        {checking && <span role="status">Проверяем настройки сервера…</span>}
        {(serverError || addressError) && <p role="alert">{serverError || addressError}</p>}
      </div>}
      <div className="co-options">
        <section>
          <h3>Пригласить коллегу</h3>
          <p>Передайте код лично. Когда появится запрос, сверьте имя и номер и подтвердите вход.</p>
          <button type="button" className="primary" disabled={disabled}
            onClick={() => { if (!disabled) void start(name, target); }}>Создать приглашение</button>
        </section>
        <section>
          <h3>Присоединиться</h3>
          <label>Код приглашения<input type="text" value={code} disabled={offline} maxLength={80}
            placeholder="Вставьте код коллеги" autoComplete="off" spellCheck={false} onChange={e => setCode(e.target.value)} /></label>
          <button type="button" className="secondary" disabled={disabled || !code.trim()}
            onClick={() => { if (!disabled && code.trim()) void start(name, target, code); }}>Запросить доступ</button>
        </section>
      </div>
      {busy && <p role="status">Устанавливаем связь…</p>}
    </> : <div className="co-current">
      <small>{view.online ? "Через интернет" : "Общая папка"} · СБК</small>
      {view.phase === "inviting" ? <>
        <h2>Приглашение действует 5 минут</h2>
        <p>Передайте код только тому, с кем будете работать. Код даёт доступ к переписке этого сеанса.</p>
        <div className="co-code">
          <input ref={codeField} readOnly aria-label="Код приглашения" value={view.code} onFocus={e => e.currentTarget.select()} />
          <button type="button" className="primary" disabled={copying || offline} onClick={e => { if (e.detail < 2) void copy(); }}>Скопировать</button>
        </div>
        <p role="status">{copying ? "Копируем код…" : copied || "Ожидаем запрос второго участника…"}</p>
      </> : view.phase === "request" ? <>
        <h2><bdi>{view.peer}</bdi> просит подключиться</h2>
        <p>Имя указал участник. До подтверждения сверьте с ним номер запроса <strong>{view.verification}</strong>.</p>
        <p>Общими станут сообщения, задачи и ссылки, которые вы сами отправите в обсуждение.</p>
        <div className="co-actions">
          <button type="button" className="primary" disabled={offline} onClick={() => void act("accept")}>Принять</button>
          <button type="button" className="secondary" onClick={() => stop("Запрос отклонён.")}>Отклонить</button>
        </div>
      </> : view.phase === "active" ? <>
        <h2>На связи · <bdi>{view.peer}</bdi></h2>
        <p>Откройте «Обсуждение» на полосе под заголовком. Она останется на экране при переходах между инструментами.</p>
      </> : <>
        <h2>Ожидаем подтверждения · <bdi>{view.peer}</bdi></h2>
        <p role="status">Номер запроса <strong>{view.verification}</strong>. Сверьте его с коллегой.</p>
      </>}
    </div>}
    <div className="co-privacy"><ToolIcon name="lock" /><p>Экран, файлы и пароли не передаются. При завершении сеанса обсуждение закроется у обоих участников.</p></div>
  </div>;
}

const emptyDraft = { text: "", task: false };

export function SessionStrip({ current, onOpen, onSettings }: { current: string; onOpen: Open; onSettings: () => void }) {
  const session = useContext(Collaboration);
  const [discussion, setDiscussion] = useState(false);
  const [draft, setDraft] = useState(emptyDraft);
  const [seen, setSeen] = useState(0);
  const view = session?.view;
  const latest = view?.theirs[view.theirs.length - 1]?.seq ?? 0;
  useEffect(() => {
    if (!view) { setDiscussion(false); setSeen(0); }
    else if (discussion) setSeen(latest);
  }, [view, discussion, latest]);
  // Keep unsent text in memory while navigating. Never send it to the next participant.
  const recover = session?.interrupted && !!session.notice;
  useEffect(() => {
    if (!recover && view?.phase !== "active") setDraft(emptyDraft);
  }, [view?.phase, recover]);
  if (!session) return null;
  if (!view) return session.notice ? <div className="co-strip is-notice" data-workspace-viewer-allowed data-network-offline-allowed>
    <span role="status">{session.notice}</span>
    {recover && draft.text.trim() && <details><summary>Показать черновик</summary>
      <label>Скопируйте текст до закрытия уведомления<textarea readOnly value={draft.text} rows={2} onFocus={e => e.currentTarget.select()} /></label>
    </details>}
    <button type="button" className="secondary" onClick={() => session.setNotice("")}>Закрыть</button>
  </div> : null;
  const ready = view.phase === "active";
  const count = view.theirs.filter(p => p.seq > seen).length;
  return <div className="co-strip" data-workspace-viewer-allowed>
    <strong><i />{ready ? <bdi>{view.peer}</bdi> : view.phase === "request" ? "Запрос на подключение" : "Ожидание участника"}</strong>
    <span>{view.online ? "Через интернет" : "Общая папка"}</span>
    {ready ? <button type="button" className="secondary" onClick={() => setDiscussion(true)}>
      Обсуждение{count > 0 && <span className="co-badge"> {count}</span>}
    </button> : <button type="button" className="secondary" onClick={() => { session.setJoint(true); onSettings(); }}>К приглашению</button>}
    <button className="secondary co-stop" type="button" onClick={() => session.stop(ready ? "Совместная работа завершена." : "Приглашение отменено.")}>
      {ready ? "Завершить" : "Отменить"}
    </button>
    {ready && discussion && <Discussion draft={draft} setDraft={setDraft} session={session} view={view} current={current} open={onOpen} close={() => setDiscussion(false)} />}
  </div>;
}

function Discussion({ session, view, current, open, close, draft, setDraft }: {
  draft: typeof emptyDraft; setDraft: (draft: typeof emptyDraft) => void;
  session: ReturnType<typeof useSession>; view: SessionView; current: string; open: Open; close: () => void;
}) {
  const { text, task } = draft;
  const invalid = messageError(text);
  const [picking, setPicking] = useState(false);
  const history = useRef<HTMLDivElement>(null);
  const posts = [...view.mine.map(post => ({ post, own: true })), ...view.theirs.map(post => ({ post, own: false }))]
    .sort((a,b) => a.post.time - b.post.time);
  const tail = posts[posts.length - 1];
  useEffect(() => {
    if (history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [tail?.own, tail?.post.seq, picking]);
  const send = async () => {
    if (invalid || session.busy) return;
    if (await session.act({ kind: task ? "task" : "message", text })) setDraft(emptyDraft);
  };
  if (picking) return <GlobalSearch onClose={() => setPicking(false)} onNavigate={() => undefined}
    onShareRecord={(tool, id) => session.act({ kind: "record", tool, id })} />;
  return <Dialog title={`Обсуждение · ${view.peer}`} onClose={close} width="620px">
    <div className="dialog-body co-discussion" data-workspace-viewer-allowed>
      <div ref={history} className="co-history" role="log" aria-label="Сообщения сеанса">
        {!posts.length && <p>Напишите коллеге или отправьте задачу. В обсуждении видны последние 24 сообщения от каждого участника.</p>}
        {posts.map(({ own, post }) => <article key={String(own) + post.seq} className={own ? "mine" : ""}>
          <small>{own ? "Вы" : <bdi>{view.peer}</bdi>} · {new Date(post.time).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</small>
          {post.kind === "message" && <p>{post.text}</p>}
          {post.kind === "task" && <label className="co-task">
            <input type="checkbox" checked={(own ? view.peerDone : view.done).includes(post.seq)} disabled={own || session.busy}
              onChange={() => void session.act(post.seq)} />
            <span>{post.text}<small>{own ? view.peerDone.includes(post.seq) ? "Коллега выполнил задачу" : "Задача для коллеги" : "Задача для вас"}</small></span>
          </label>}
          {"tool" in post && <button className="secondary" type="button" onClick={() => {
            if (networkAccessIsPaused()) return;
            close(); open(post.tool, post.kind === "record" ? post.id : undefined);
          }}>{post.kind === "record" ? "Открыть карточку" : "Открыть раздел"} · {sections[post.tool]}</button>}
        </article>)}
      </div>
      <div className="co-actions">
        {isSection(current) && <button className="secondary small" type="button" disabled={session.busy} onClick={() => void session.act({ kind: "section", tool: current })}>
          Отправить ссылку · {sections[current]}
        </button>}
        {!view.online && <button className="secondary small" type="button" disabled={session.busy} onClick={() => setPicking(true)}>Поделиться карточкой</button>}
      </div>
      <form onSubmit={e => { e.preventDefault(); void send(); }}>
        <textarea data-autofocus aria-label="Сообщение" maxLength={500} rows={2} placeholder={task ? "Задача для коллеги" : "Сообщение коллеге"} value={text}
          readOnly={session.busy} aria-invalid={!!text && !!invalid} onChange={e => setDraft({ text: e.target.value, task })} onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
          }} />
        {text && invalid && <span role="alert" className="field-error">{invalid}</span>}
        <div className="co-actions">
          <label className="co-task"><input type="checkbox" checked={task} disabled={session.busy} onChange={e => setDraft({ text, task: e.target.checked })} />Как задачу</label>
          <button type="submit" className="primary" disabled={session.busy || !!invalid}>Отправить</button>
        </div>
      </form>
    </div>
  </Dialog>;
}
