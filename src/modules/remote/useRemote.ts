import { useCallback, useEffect, useRef, useState } from "react";
import { networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { Session, type RemoteData, type RemoteIdentity, type SessionView } from "../collaboration/session";
import type { FileTransfer } from "./fileTransfer";

const empty: RemoteData = { file: "", share: "", text: "" };

function explain(error: unknown) {
  const hint = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return hint && /[А-Яа-я]/.test(hint) ? hint : "Не удалось связаться со вторым компьютером. Проверьте подключение и создайте новое приглашение.";
}

function sameView(a: SessionView | null, b: SessionView) {
  return a?.phase === b.phase && a.peer === b.peer && a.code === b.code &&
    a.remote?.share === b.remote?.share && a.remote?.file === b.remote?.file && a.remote?.text === b.remote?.text &&
    a.remote?.joint === b.remote?.joint && a.remote?.screen === b.remote?.screen;
}

export function useRemote() {
  const paused = useNetworkAccess().phase !== "connected";
  const [view, setView] = useState<SessionView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const ref = useRef<Session | null>(null);
  const generation = useRef(0);
  const acting = useRef(false);
  const data = useRef(empty);
  const transfer = useRef<FileTransfer | null>(null);

  const detach = useCallback(() => {
    generation.current++;
    const session = ref.current;
    ref.current = null;
    acting.current = false;
    data.current = empty;
    return session;
  }, []);

  const stop = useCallback((reason: string) => {
    const session = detach();
    const id = generation.current;
    setView(null);
    setBusy(false);
    setNotice(reason);
    if (session) void session.close().catch(() => {
      if (id === generation.current) setNotice(reason + " Не удалось убрать временные данные канала.");
    });
  }, [detach]);

  useEffect(() => {
    const leave = () => stop("Сеанс завершён.");
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      void detach()?.close().catch(() => undefined);
    };
  }, [detach, stop]);

  useEffect(() => {
    if (paused) stop("Обмен остановлен. Сетевой доступ выключен.");
    else setNotice("");
  }, [paused, stop]);

  const connected = !!view;
  useEffect(() => {
    const session = ref.current;
    if (!session || paused || !connected) return;
    let cancelled = false;
    let lastFile = "";
    let activeUntil = 0;
    let sentDraft: string | undefined;
    let seenDraft: string | undefined;
    const receive = async (raw: string) => {
      if (raw === lastFile || cancelled || ref.current !== session || !transfer.current) return;
      lastFile = raw;
      await transfer.current.receive(raw);
    };
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (cancelled || ref.current !== session) return;
      if (networkAccessIsPaused()) return stop("Обмен остановлен. Сетевой доступ выключен.");
      try {
        if (!acting.current) {
          const next = await (session.view().phase === "active"
            ? session.tick(() => data.current, receive) : session.tick());
          if (cancelled || ref.current !== session) return;
          setView(old => sameView(old, next) ? old : next);
        }
        const { phase, online, remote } = session.view();
        // One outstanding read at a time. Avoid fast polling of idle network drives.
        if (remote?.joint !== seenDraft || data.current.joint !== sentDraft) {
          seenDraft = remote?.joint;
          sentDraft = data.current.joint;
          activeUntil = Date.now() + 4000;
        }
        const transferring = phase === "active" && (remote?.file || remote?.share || data.current.file || data.current.share ||
          Date.now() < activeUntil);
        timer = setTimeout(poll, transferring ? (online ? 520 : 220) : 960);
      } catch (e) {
        if (!cancelled && ref.current === session) stop(explain(e));
      }
    };
    timer = setTimeout(poll, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [connected, paused, stop]);

  async function begin(name: string, identity: RemoteIdentity, origin?: string, code?: string) {
    if (ref.current || acting.current || networkAccessIsPaused()) return;
    acting.current = true;
    const id = ++generation.current;
    setBusy(true);
    setNotice("");
    try {
      const session = code === undefined
        ? await Session.invite(name, origin, undefined, identity)
        : await Session.join(name, code, origin, undefined, identity);
      if (id !== generation.current || networkAccessIsPaused()) {
        await session.close().catch(() => undefined);
        return;
      }
      ref.current = session;
      setView(session.view());
    } catch (e) {
      if (id === generation.current) stop(explain(e));
    } finally {
      if (id === generation.current) {
        acting.current = false;
        setBusy(false);
      }
    }
  }

  async function accept() {
    const session = ref.current;
    if (!session || acting.current || networkAccessIsPaused()) return;
    acting.current = true;
    setBusy(true);
    try {
      const next = await session.accept();
      if (session === ref.current) setView(next);
    } catch (e) {
      if (session === ref.current) stop(explain(e));
    } finally {
      if (session === ref.current) {
        acting.current = false;
        setBusy(false);
      }
    }
  }

  const publish = useCallback((field: keyof RemoteData, value: string) => {
    if (ref.current && ref.current.view().phase === "active") data.current = { ...data.current, [field]: value };
  }, []);
  const file = useCallback((v: string) => publish("file", v), [publish]);
  const share = useCallback((v: string) => publish("share", v), [publish]);
  const text = useCallback((v: string) => publish("text", v), [publish]);
  const screen = useCallback((v: string) => publish("screen", v), [publish]);
  const joint = useCallback((v: string) => publish("joint", v), [publish]);

  return { view, busy, paused, notice, stop, begin, accept, file, share, text, transfer, joint, screen };
}
