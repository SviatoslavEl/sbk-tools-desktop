import { useLayoutEffect, useReducer, type Dispatch, type ReactNode } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import type { SessionView } from "../collaboration/session";
import { JointCalculation } from "./JointCalculation";
import { JointNotes } from "./JointNotes";
import { RemoteShare } from "./RemoteShare";
import { canEdit, initialJoint, jointPacket, jointReducer, type JointDraft, type JointPage, type JointState } from "./joint";
import type { useRemote } from "./useRemote";
import "./joint.css";

type Act = Dispatch<Parameters<typeof jointReducer>[1]>;
const tools = [
  ["document", "Документ", "scanner"],
  ["numbers", "Расчёт", "calculator"],
  ["notes", "Заметки", "contracts"],
] as const;

export function JointActions({ state, act }: { state: JointState; act: Act }) {
  const { host, mode, supported } = state;
  if (!supported) return null;
  if (host) return mode === "edit" ?
    <button className="primary small" type="button" onClick={() => act({ type: "revoke" })}>Отозвать право на правку</button> : null;
  if (mode === "return") return null;
  if (mode === "edit") return <button className="secondary small" type="button" onClick={() => act({ type: "return" })}>Завершить правку</button>;
  if (mode === "ask") return <button className="secondary small" type="button" onClick={() => act({ type: "cancel" })}>Отменить запрос на правку</button>;
  return <button className="primary small" type="button" onClick={() => act({ type: "request" })}>Запросить правку черновика</button>;
}

export function JointConsent({ state, peer, act }: { state: JointState; peer: string; act: Act }) {
  const { mode, seq, host, supported, notice } = state;
  if (host && mode === "ask") return <section className="sr-card sj-request" key={seq} role="alert" aria-label="Запрос на правку черновика">
    <strong><bdi>{peer}</bdi> просит разрешения редактировать общий черновик</strong>
    <p>Участник сможет менять масштаб и поворот изображения, редактировать расчёт, заметки и задачи. Это разрешение не включает показ экрана или управление компьютером.</p>
    <div className="sr-row">
      <button type="button" className="secondary small" onClick={() => act({ type: "decline", seq })}>Отказать</button>
      <button type="button" className="primary small" onClick={() => act({
        type: "approve", seq, grant: crypto.randomUUID().replace(/-/g, ""),
      })}>Разрешить правку</button>
    </div>
  </section>;
  if (!supported) return <p role="status">{notice || "Проверяем доступность общего черновика…"}</p>;
  const label = mode === "ask" ? "Ждём разрешения на правку черновика" : mode === "return" ? "Завершаем правку черновика…" :
    canEdit(state) ? "Черновик редактируете вы" : host ? "Черновик редактирует собеседник" : "Черновик редактирует ведущий";
  return <div className="sj-indicator" role="status">
    <strong><ToolIcon name={canEdit(state) ? "check" : "devices"} />{label}</strong>
    <span>{notice || (mode === "edit" ? "Правка черновика не даёт доступа к рабочему столу." : "Общий черновик виден обоим и не записывается в базу.")}</span>
  </div>;
}

export function JointTools({ current, editable, choose }: { current: JointPage; editable: boolean; choose: (p: JointPage) => void }) {
  return <div className="sj-tabs" role="group" aria-label="Инструменты общего черновика">
    {tools.map(([key, title, icon]) => <button key={key} type="button" disabled={!editable} aria-pressed={key === current}
      onClick={() => choose(key)}><ToolIcon name={icon} />{title}</button>)}
  </div>;
}

export function JointWorkspace({ session, view, bar, children }: {
  session: ReturnType<typeof useRemote>; view: SessionView; bar: () => ReactNode; children: ReactNode;
}) {
  const [state, act] = useReducer(jointReducer, !!view.remoteHost, initialJoint);
  const remote = view.remote!;
  const incoming = remote.joint;
  const outgoing = jointPacket(state);
  const publish = session.joint;
  useLayoutEffect(() => {
    if (incoming !== undefined) {
      act({ type: "receive", raw: incoming });
      return;
    }
    if (state.supported) {
      act({ type: "receive", raw: "" });
      return;
    }
    const timer = setTimeout(() => act({ type: "receive", raw: "" }), 6000);
    return () => clearTimeout(timer);
  }, [incoming, state.supported]);
  useLayoutEffect(() => { publish(outgoing); }, [outgoing, publish]);

  const editable = canEdit(state);
  const { draft, host, grant } = state;
  const change = (patch: Partial<JointDraft>) => act({ type: "change", patch, grant });
  const image = { value: draft.image, editable, host, onChange: (image: JointDraft["image"]) => change({ image }) };
  return <>
    {bar()}
    <RemoteShare incoming={remote.share} publish={session.share} joint={state.supported ? image : undefined}
      presentation={{ peerName: view.peer, peerSignal: remote.screen, send: session.screen }} />
    <div className="sr-work">
      <div className="sr-stack">
        <div className="sr-row sj-heading"><h3>Общий черновик</h3><JointActions state={state} act={act} /></div>
        <JointConsent state={state} peer={view.peer} act={act} />
        {state.supported && <JointTools current={draft.page} editable={editable} choose={page => change({ page })} />}
        {state.supported && draft.page === "document" && <p className="sr-sub">
          Ведущий может показать PNG или JPEG. Масштаб и поворот изображения меняет тот, кто редактирует черновик.
        </p>}
        {state.supported && draft.page === "numbers" && <div className="sj-sheet">
          <JointCalculation value={draft.numbers} editable={editable} onChange={numbers => change({ numbers })} />
        </div>}
        {state.supported && draft.page === "notes" && <div className="sj-sheet">
          <JointNotes value={draft.memo} editable={editable} onChange={memo => change({ memo })} />
        </div>}
      </div>
      <div className="sr-stack">{children}</div>
    </div>
    <p className="sr-sub">Выход из вкладки завершит сеанс. Скопируйте нужные заметки и сохраните полученные файлы до выхода.</p>
  </>;
}
