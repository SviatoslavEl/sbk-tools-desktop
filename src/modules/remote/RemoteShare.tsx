import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import {
  imagePoint, initialImage, maxZoom, panImage, panWithArrow, turnImage, validJointImage, viewportPoint, zoomImage, type JointImage,
} from "./jointImage";
import { JPEG_PREFIX, movePoint, packShare, position, readShare, type Frame, type Point, type Snapshot } from "./share";
import { FILE_LIMIT_MB, canShowScreen, fileFrame, showScreen } from "./shareMedia";
import { ScreenRequest, type Presentation } from "./ScreenRequest";
import { parseScreenSignal } from "./screenSignal";
import "./share.css";

const empty: Snapshot = { frame: null, pointer: null };

type Joint = { value: JointImage; editable: boolean; host: boolean; onChange: (v: JointImage) => void };

function ImageTools({ view, onChange }: { view: JointImage; onChange?: Joint["onChange"] }) {
  if (!onChange) return <p>Общий вид · {view.zoom}% · {view.turn * 90}°</p>;
  return <>
    <div className="rs-tools" role="group" aria-label="Общий вид изображения">
      <button type="button" aria-label="Уменьшить" title="Уменьшить" disabled={view.zoom === 100}
        onClick={() => onChange(zoomImage(view, -25))}>−</button>
      <span>{view.zoom}%</span>
      <button type="button" aria-label="Увеличить" title="Увеличить" disabled={view.zoom === maxZoom}
        onClick={() => onChange(zoomImage(view, 25))}>+</button>
      <button type="button" aria-label="Повернуть влево" title="Повернуть влево на 90°"
        onClick={() => onChange(turnImage(view, -1))}>↶</button>
      <button type="button" aria-label="Повернуть вправо" title="Повернуть вправо на 90°"
        onClick={() => onChange(turnImage(view, 1))}>↷</button>
      <button type="button" disabled={view.zoom === 100 && !view.turn}
        onClick={() => onChange({ ...initialImage, id: view.id })}>Сбросить</button>
    </div>
    <p>Вид меняется у обоих участников. Увеличенную картинку можно сдвигать мышью или сочетанием Shift и стрелок.</p>
  </>;
}

function Board({ frame, title, mine, theirs, onPoint, help, joint, large }: {
  frame: Frame;
  title: string;
  mine: Point | null;
  theirs: Point | null;
  onPoint: (point: Point | null) => void;
  help: string;
  joint?: Joint;
  large?: boolean;
}) {
  const [ratio, setRatio] = useState(1);
  const drag = useRef<{ pointer: number; left: number; top: number; view: JointImage } | null>(null);
  const dragged = useRef(false);
  const view = joint && validJointImage(joint.value) && joint.value.id === frame.id ?
    joint.value : { ...initialImage, id: frame.id };
  const change = joint?.editable ? joint.onChange : undefined;
  const canPan = !!change && view.zoom > 100;
  const sideways = view.turn % 2 !== 0;
  const aspect = sideways ? 1 / ratio : ratio;

  useLayoutEffect(() => {
    drag.current = null;
  }, [canPan, view.zoom, view.turn]);

  function mark(point: Point | null, kind: string) {
    const here = point && viewportPoint(view, point);
    return here && <span aria-hidden="true" className={`rs-mark ${kind}`}
      style={{ left: `${here[0] / 10}%`, top: `${here[1] / 10}%` }} />;
  }
  return <div className="rs-board">
    <div className="rs-row">
      <strong>{title}</strong>
      {mine && <button className="rs-clear" type="button" onClick={() => onPoint(null)}>Убрать указку</button>}
    </div>
    {joint && <ImageTools view={view} onChange={change} />}
    <div className="rs-mat">
      <button className={joint ? "rs-image rs-viewport" : "rs-image"} type="button"
        aria-label={`Поставить указку · ${title}`} aria-describedby={help}
        style={joint ? { width: `min(100%, ${46 * aspect}vh)`, aspectRatio: aspect, touchAction: canPan ? "none" : undefined } :
          large ? { width: `min(100cqw, ${100 * ratio}cqh)`, aspectRatio: ratio } : undefined}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          dragged.current = false;
          if (!canPan) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, left: event.clientX, top: event.clientY, view };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (!change || !start || start.pointer !== event.pointerId) return;
          const dx = event.clientX - start.left;
          const dy = event.clientY - start.top;
          if (!dragged.current && Math.hypot(dx, dy) < 4) return;
          dragged.current = true;
          const { width, height } = event.currentTarget.getBoundingClientRect();
          if (!width || !height) return;
          const next = panImage(start.view, dx * 1000 / width, dy * 1000 / height);
          if (next.x !== view.x || next.y !== view.y) change(next);
        }}
        onLostPointerCapture={event => {
          if (drag.current?.pointer === event.pointerId) drag.current = null;
        }}
        onClick={event => {
          if (event.detail === 0) return onPoint(imagePoint(view, [500, 500]));
          if (dragged.current) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          onPoint(imagePoint(view, position((event.clientX - rect.left) * 1000 / rect.width,
            (event.clientY - rect.top) * 1000 / rect.height)));
        }}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === "Escape" && event.currentTarget.closest("dialog")) return;
          if (event.shiftKey) {
            if (!change || !canPan) return;
            const next = panWithArrow(view, event.key);
            if (!next) return;
            event.preventDefault();
            event.stopPropagation();
            return change(next);
          }
          const point = movePoint(mine && viewportPoint(view, mine), event.key);
          if (point === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          onPoint(point && imagePoint(view, point));
        }}>
        <img draggable={false} src={JPEG_PREFIX + frame.jpeg} alt={title}
          onLoad={large || frame.kind === "image" ? ({ currentTarget }) => setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight) : undefined}
          style={joint ? {
            width: sideways ? `${100 * ratio}%` : "100%",
            left: `${50 + view.x / 10}%`, top: `${50 + view.y / 10}%`,
            transform: `translate(-50%, -50%) rotate(${view.turn * 90}deg) scale(${view.zoom / 100})`,
          } : undefined} />
        {mark(theirs, "rs-peer")}
        {mark(mine, "rs-mine")}
      </button>
    </div>
  </div>;
}

function showing(element: HTMLElement | null) {
  return !!element && !document.hidden && !element.closest("[hidden], [inert], [aria-hidden=true]") &&
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

export function RemoteShare({ incoming, publish, joint, presentation }: {
  incoming: string; publish: (v: string) => void; joint?: Joint; presentation?: Presentation;
}) {
  const hint = useId();
  const responding = useRef("");
  const viewer = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const request = useRef<AbortController | null>(null);
  const send = useRef(publish);
  const last = useRef("");
  const [visible, setVisible] = useState(true);
  const [mode, setMode] = useState<Frame["kind"] | null>(null);
  const [message, setMessage] = useState("");
  const [local, setLocal] = useState<Snapshot>(empty);
  const peer = useMemo(() => visible ? readShare(incoming) : empty, [incoming, visible]);
  const help = useId();
  const screen = canShowScreen();

  useLayoutEffect(() => { send.current = publish; }, [publish]);

  const release = useCallback(() => {
    responding.current = "";
    request.current?.abort();
    request.current = null;
    if (last.current) {
      last.current = "";
      send.current("");
    }
  }, []);

  const stop = useCallback((reason = "") => {
    release();
    setMode(null);
    setLocal(empty);
    setMessage(reason);
  }, [release]);

  useLayoutEffect(() => {
    const hide = () => {
      setVisible(false);
      stop();
    };
    const check = () => showing(panel.current) ? setVisible(true) : hide();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    // App tabs can hide a mounted pane without hiding the document.
    const observer = new MutationObserver(check);
    for (let node = panel.current; node; node = node.parentElement) {
      observer.observe(node, { attributeFilter: ["hidden", "inert", "aria-hidden", "class", "style", "open"] });
    }
    const resize = new ResizeObserver(check);
    if (panel.current) resize.observe(panel.current);
    check();
    return () => {
      observer.disconnect();
      resize.disconnect();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
      release();
    };
  }, [release, stop]);

  useLayoutEffect(() => {
    if (!visible || !showing(panel.current)) return;
    if (local.pointer && local.pointer.id !== peer.frame?.id) {
      setLocal(current => ({ ...current, pointer: null }));
      return;
    }
    const value = packShare(local);
    if (value !== last.current) {
      last.current = value;
      send.current(value);
    }
  }, [visible, local, peer.frame?.id]);

  const requested = parseScreenSignal(presentation?.peerSignal)?.ask ?? "";
  useLayoutEffect(() => {
    if (responding.current && requested !== responding.current) {
      stop("Запрос показа отменён. Чтобы начать показ, выберите источник заново.");
    }
  }, [requested, stop]);

  const receiving = peer.frame?.kind === "screen";
  useLayoutEffect(() => {
    const dialog = viewer.current;
    if (!expanded || !receiving || !visible) {
      if (dialog?.open) dialog.close();
      if (expanded) setExpanded(false);
    } else if (dialog && !dialog.open) dialog.showModal();
  }, [expanded, receiving, visible]);

  function start(file?: File, invitation = "") {
    if (request.current || !visible || !showing(panel.current)) return;
    if (invitation && invitation !== requested) return;
    responding.current = invitation;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const kind = file ? "image" : "screen";
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, "0")).join("");
    setMode(kind);
    setMessage("");
    const emit = (jpeg: string) => {
      if (signal.aborted) return;
      if (!showing(panel.current)) return stop();
      responding.current = "";
      setLocal(current => ({ ...current, frame: { id, kind, jpeg, point: current.frame?.point ?? null } }));
    };
    const end = (reason: string) => { if (!signal.aborted) stop(reason); };
    if (file) {
      void fileFrame(file, signal).then(jpeg => { if (jpeg) emit(jpeg); })
        .catch(() => end(`Выберите изображение PNG или JPEG до ${FILE_LIMIT_MB} МБ и 24 Мп.`));
    } else {
      void showScreen(signal, emit, end).catch(() =>
        end("Экран не показан. Разрешите показ в системном окне или выберите изображение."));
    }
  }

  const peerBoard = peer.frame && <Board key={`peer-${peer.frame.id}`} frame={peer.frame}
    title={receiving ? "Экран собеседника" : "Изображение собеседника"}
    joint={!joint?.host && peer.frame.kind === "image" ? joint : undefined}
    large={expanded && receiving} help={help} mine={local.pointer?.id === peer.frame.id ? local.pointer.point : null} theirs={peer.frame.point}
    onPoint={point => {
      const id = peer.frame?.id;
      setLocal(current => ({ ...current, pointer: point && id ? { id, point } : null }));
    }} />;
  return <section className="remote-share" aria-label="Показ экрана" ref={panel}>
    <div className={mode ? "rs-row rs-broadcast" : "rs-row"}>
      <strong role="status" className={mode ? "rs-live" : ""}>
        {!mode ? receiving ? "Идёт показ · только просмотр" : "Показ экрана" : !local.frame ? (mode === "screen" ? "Запуск показа экрана…" : "Подготовка…")
          : mode === "screen" ? "Вы показываете экран" : "Вы показываете изображение"}
      </strong>
      {receiving && <button type="button" className="rs-clear" onClick={() => setExpanded(true)}>На всё окно</button>}
      {mode && <button className="rs-stop" type="button" data-network-offline-allowed onClick={() => stop()}>
        {local.frame ? "Остановить показ" : "Отменить"}
      </button>}
    </div>
    <ScreenRequest presentation={presentation} visible={visible} available={screen} mode={mode}
      receiving={receiving} choose={id => start(undefined, id)}>
      <div className="rs-actions">
        <button type="button" disabled={!screen} aria-describedby={hint} onClick={() => start()}>
          <ToolIcon name="devices" />Показать свой экран</button>
        <label className="rs-picker"><ToolIcon name="folder" />Показать изображение
          <input type="file" accept="image/png,image/jpeg" onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) start(file);
          }} />
        </label>
      </div>
      <p id={hint}>{screen ? "Для показа выберите окно или экран в системном диалоге. Звук не передаётся." :
        "Показ экрана здесь недоступен. Можно выбрать снимок экрана."} Выбранное изображение PNG или JPEG сразу увидит собеседник.</p>
    </ScreenRequest>
    {receiving && !expanded && peerBoard}
    {receiving && expanded && <dialog className="rs-viewer" aria-label="Экран собеседника" ref={viewer} onClose={() => setExpanded(false)}>
      <div className="rs-row">
        <strong>Только просмотр · щелчок ставит указку</strong>
        {mode && <button type="button" className="rs-stop" onClick={() => stop()}>Остановить свой показ</button>}
        <button type="button" className="rs-clear" onClick={() => viewer.current?.close()}>Свернуть · Esc</button>
      </div>
      {peerBoard}
    </dialog>}
    {message && <p role="status">{message}</p>}
    {visible && local.frame && <Board key={`local-${local.frame.id}`} frame={local.frame} title="Ваш показ" help={help}
      joint={joint?.host && local.frame.kind === "image" ? joint : undefined}
      mine={local.frame.point} theirs={peer.pointer?.id === local.frame.id ? peer.pointer.point : null}
      onPoint={point => setLocal(current => current.frame ?
        { ...current, frame: { ...current.frame, point } } : current)} />}
    {!receiving && peerBoard}
    {visible && (local.frame || peer.frame) && <>
      <div className="rs-key"><span className="rs-mine">Вы</span><span className="rs-peer">Собеседник</span></div>
      <p id={help}>Щёлкните по изображению или передвигайте указку стрелками. Esc убирает указку. Управление компьютером не передаётся.</p>
    </>}
  </section>;
}
