import { useEffect, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import { parseScreenSignal, screenRequestLifetime, screenSignal } from "./screenSignal";

export type Presentation = {
  peerName: string;
  peerSignal?: string;
  send: (value: string) => void;
};

type Props = {
  presentation?: Presentation;
  visible: boolean;
  available: boolean;
  mode: "screen" | "image" | null;
  receiving: boolean;
  choose: (request: string) => void;
  children: ReactNode;
};

export function ScreenRequest({ presentation, visible, available, mode, receiving, choose, children }: Props) {
  const help = useId();
  const [ask, setAsk] = useState("");
  const [declined, setDeclined] = useState("");
  const [notice, setNotice] = useState("");
  const [checked, setChecked] = useState(!presentation);
  const peer = parseScreenSignal(presentation?.peerSignal);
  const incoming = peer?.ask ?? "";
  const send = presentation?.send;
  const status = !visible || !available ? "unavailable" : mode ? "busy" : "ready";
  const waiting = !!ask && !receiving && visible && mode !== "screen" && peer?.declined !== ask;
  const prompt = incoming && incoming !== declined && status === "ready";
  const outgoing = screenSignal({
    status, ask: waiting ? ask : "",
    declined: incoming && mode !== "screen" && (declined === incoming || status === "unavailable" || mode === "image") ? incoming : "",
  });

  useLayoutEffect(() => { send?.(outgoing); }, [outgoing, send]);
  useLayoutEffect(() => {
    if (!incoming) setDeclined("");
    else if (!visible || !available || mode === "image") setDeclined(incoming);
    if (!visible || receiving || mode === "screen") {
      setAsk("");
      setNotice("");
    } else if (ask && peer?.declined === ask) {
      setAsk("");
      setNotice("Собеседник не начал показ. Запрос закрыт.");
    }
  }, [incoming, visible, receiving, available, mode, ask, peer?.declined]);
  useEffect(() => {
    if (checked || peer) return;
    const timer = setTimeout(() => setChecked(true), 5000);
    return () => clearTimeout(timer);
  }, [checked, peer?.status]);

  useEffect(() => {
    if (!ask) return;
    const timer = setTimeout(() => {
      setAsk("");
      setNotice("За минуту показ не начался. Можно запросить его снова.");
    }, screenRequestLifetime);
    return () => clearTimeout(timer);
  }, [ask]);

  if (!visible) return null;
  const canAsk = peer?.status === "ready";
  return <>
    {prompt && <div key={incoming} className="rs-request" role="alert">
      <strong><bdi>{presentation?.peerName}</bdi> просит показать ваш экран</strong>
      <p>Выберите окно или весь экран в системном диалоге. Будет видно всё в выбранной области. Звук и управление компьютером не передаются.</p>
      <div className="rs-actions">
        <button type="button" onClick={() => setDeclined(incoming)}>Отклонить запрос</button>
        <button type="button" className="rs-primary" onClick={() => {
          setDeclined(incoming);
          choose(incoming);
        }}>Выбрать окно или экран</button>
      </div>
    </div>}
    {!receiving && mode !== "screen" && (!prompt || waiting) && <div className="rs-invite">
      {waiting ? <>
        <span role="status">Ждём, пока собеседник выберет окно или экран…</span>
        <button className="rs-clear" type="button" onClick={() => { setAsk(""); setNotice("Запрос отменён."); }}>Отменить запрос показа</button>
      </> : <>
        <button type="button" className="rs-primary" disabled={!canAsk} aria-describedby={help} onClick={() => {
          setNotice("");
          setAsk(crypto.randomUUID().replace(/-/g, "").slice(0, 16));
        }}><ToolIcon name="devices" />Запросить показ экрана</button>
        <p id={help} role="status">{notice || (canAsk ? "Собеседник сам выберет, что показать. Доступен только просмотр."
          : !peer && !checked ? "Проверяем доступность показа на другом устройстве…"
          : !peer ? "Для запроса обновите СБК на обоих устройствах. Собеседник может включить показ сам."
          : peer.status === "busy" ? "Собеседник выбирает источник или уже показывает изображение."
          : "Сейчас на другом устройстве показ экрана недоступен.")}</p>
      </>}
    </div>}
    {!mode && !prompt && !waiting && !receiving && children}
  </>;
}
