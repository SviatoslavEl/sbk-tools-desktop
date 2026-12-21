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
    <button className="primary small" type="button" onClick={() => act({ type: "revoke" })}>Забрать управление</button> : null;
  if (mode === "return") return null;
  if (mode === "edit") return <button className="secondary small" type="button" onClick={() => act({ type: "return" })}>Вернуть управление</button>;
  if (mode === "ask") return <button className="secondary small" type="button" onClick={() => act({ type: "cancel" })}>Отменить запрос</button>;
  return <button className="primary small" type="button" onClick={() => act({ type: "request" })}>Запросить управление</button>;
}

export function JointConsent({ state, peer, act }: { state: JointState; peer: string; act: Act }) {
  const { mode, seq, host, supported, notice } = state;
  if (host && mode === "ask") return <section className="sr-card sj-request" key={seq} role="alert" aria-label="Запрос управления">
    <strong><bdi>{peer}</bdi> запрашивает управление общим окном</strong>
    <p>Участник сможет менять масштаб и поворот вашей картинки, вводить суммы, редактировать заметки и задачи. Ваш экран, файлы и рабочая база остаются под вашим управлением.</p>
    <div className="sr-row">
      <button type="button" className="secondary small" onClick={() => act({ type: "decline", seq })}>Отказать</button>
      <button type="button" className="primary small" onClick={() => act({
        type: "approve", seq, grant: crypto.randomUUID().replace(/-/g, ""),
      })}>Разрешить управление</button>
    </div>
  </section>;
  if (!supported) return <p role="status">{notice || "Проверяем поддержку совместного управления…"}</p>;
  const label = mode === "ask" ? "Ожидаем разрешения ведущего" : mode === "return" ? "Возвращаем управление…" :
    canEdit(state) ? "Управляете вы" : host ? "Управляет собеседник" : "Управляет ведущий";
  return <div className="sj-indicator" role="status">
    <strong><ToolIcon name={canEdit(state) ? "check" : "devices"} />{label}</strong>
    <span>{notice || (mode === "edit" ? "Доступно только общее окно СБК." : "Общий черновик виден обоим и не записывается в базу.")}</span>
  </div>;
}

export function JointTools({ current, editable, choose }: { current: JointPage; editable: boolean; choose: (p: JointPage) => void }) {
  return <div className="sj-tabs" role="group" aria-label="Общий инструмент">
    {tools.map(([key, title, icon]) => <button key={key} type="button" disabled={!editable} aria-pressed={key === current}
      onClick={() => choose(key)}><ToolIcon name={icon} />{title}</button>)}
  </div>;
}

export function JointWorkspace({ session, view, bar, children }: {
  session: ReturnType<typeof useRemote>; view: SessionView; bar: (controls: ReactNode) => ReactNode; children: ReactNode;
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
    {bar(<JointActions state={state} act={act} />)}
    <JointConsent state={state} peer={view.peer} act={act} />
    <div className="sr-work">
      <div className="sr-stack">
        {state.supported && <JointTools current={draft.page} editable={editable} choose={page => change({ page })} />}
        {state.supported && draft.page === "numbers" && <div className="sj-sheet">
          <JointCalculation value={draft.numbers} editable={editable} onChange={numbers => change({ numbers })} />
        </div>}
        {state.supported && draft.page === "notes" && <div className="sj-sheet">
          <JointNotes value={draft.memo} editable={editable} onChange={memo => change({ memo })} />
        </div>}
        <RemoteShare incoming={remote.share} publish={session.share} joint={state.supported ? image : undefined} />
      </div>
      <div className="sr-stack">{children}</div>
    </div>
    <p className="sr-sub">Выход из вкладки завершит сеанс. Скопируйте нужные заметки и сохраните полученные файлы до выхода.</p>
  </>;
}
