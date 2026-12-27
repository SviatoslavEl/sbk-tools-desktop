import { writeClipboardText } from "../../lib/clipboard";
import { useState } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import "./jointNotes.css";

export type JointMemo = { note: string; items: { text: string; done: boolean }[] };
export const initialMemo: JointMemo = { note: "", items: [] };
const maxNote = 400;
const maxTask = 60;
const maxItems = 5;

function pair(v: unknown, first: string, second: string): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(v);
  return keys.length === 2 && keys.includes(first) && keys.includes(second);
}

// Keep LF for the note. With /u, a valid surrogate pair is a single code point.
function clean(text: string) {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}\ud800-\udfff]/gu, "");
}

export function validMemo(v: unknown): v is JointMemo {
  if (!pair(v, "note", "items") || typeof v.note !== "string" || v.note.length > maxNote ||
      clean(v.note) !== v.note || !Array.isArray(v.items) || v.items.length > maxItems ||
      Reflect.ownKeys(v.items).length !== v.items.length + 1) return false;
  for (const item of v.items) {
    if (!pair(item, "text", "done") || typeof item.done !== "boolean" || typeof item.text !== "string" ||
        item.text.length > maxTask || item.text.includes("\n") || clean(item.text) !== item.text) return false;
  }
  return true;
}

function NewTask({ add }: { add: (text: string) => void }) {
  const [draft, setDraft] = useState("");
  return <form className="jn-row" onSubmit={event => {
    event.preventDefault();
    if (!draft.trim()) return;
    add(draft.trim());
    setDraft("");
  }}>
    <input type="text" autoComplete="off" maxLength={maxTask} aria-label="Новая задача"
      placeholder="Новая задача" value={draft} onChange={event => setDraft(clean(event.currentTarget.value))} />
    <button className="secondary small" type="submit" disabled={!draft.trim()}>Добавить</button>
  </form>;
}

function CopyMemo({ summary }: { summary: string }) {
  const [copied, setCopied] = useState<boolean>();
  async function copy() {
    setCopied(undefined);
    try {
      await writeClipboardText(summary);
      setCopied(true);
    } catch { setCopied(false); }
  }
  return <>
    <div className="jn-row jn-copy">
      <button type="button" className="secondary small" disabled={!summary} onClick={copy}>Скопировать итог</button>
      <small role="status">{copied === true ? "Скопировано" : copied === false ? "Скопируйте текст вручную." : ""}</small>
    </div>
    {copied === false && <textarea readOnly rows={3} value={summary} aria-label="Итог для копирования"
      autoFocus onFocus={event => event.currentTarget.select()} />}
  </>;
}

export function JointNotes({ value, editable, onChange }: {
  value: JointMemo;
  editable: boolean;
  onChange: (v: JointMemo) => void;
}) {
  const { note, items } = value;
  const tasks = items.filter(item => item.text.trim())
    .map(item => `- [${item.done ? "x" : " "}] ${item.text}`).join("\n");
  const summary = [note.trim(), tasks].filter(Boolean).join("\n\n");

  function update(next: JointMemo) {
    if (editable && validMemo(next)) onChange(next);
  }
  function edit(index: number, patch: Partial<JointMemo["items"][number]>) {
    update({ note, items: items.map((item, i) => i === index ? { ...item, ...patch } : item) });
  }

  return <section className="joint-notes" aria-label="Заметки и задачи">
    <div className="jn-row jn-title">
      <strong><ToolIcon name="proposals" />Заметки и задачи</strong>
      <small>{editable ? `${note.length} / ${maxNote}` : "Только просмотр"}</small>
    </div>
    {editable
      ? <textarea aria-label="Общая заметка" rows={3} maxLength={maxNote} autoComplete="off"
          placeholder="Что решили и о чём договорились" value={note}
          onChange={event => update({ note: clean(event.currentTarget.value), items })} />
      : note.trim() ? <bdi className="jn-note">{note}</bdi> : !items.length && <small>Заметок и задач пока нет.</small>}
    {items.length > 0 && <>
      <small>Выполнено {items.filter(item => item.done).length} из {items.length}</small>
      <ul>
        {items.map((item, i) => <li className="jn-row" key={i}>
          <input type="checkbox" checked={item.done} disabled={!editable} aria-label={`Задача ${i + 1} выполнена`}
            onChange={event => edit(i, { done: event.currentTarget.checked })} />
          {editable ? <>
            <input type="text" autoComplete="off" maxLength={maxTask} aria-label={`Задача ${i + 1}`}
              placeholder="Название задачи" value={item.text} onChange={event => edit(i, { text: clean(event.currentTarget.value) })} />
            <button type="button" className="jn-remove" title="Удалить задачу" aria-label={`Удалить задачу ${i + 1}`}
              onClick={() => update({ note, items: items.filter((_, n) => n !== i) })}>×</button>
          </> : <bdi>{item.text || "Без названия"}</bdi>}
        </li>)}
      </ul>
    </>}
    {editable && (items.length < maxItems
      ? <NewTask add={text => update({ note, items: [...items, { text, done: false }] })} />
      : <small>В списке уже {maxItems} задач. Удалите одну, чтобы добавить новую.</small>)}
    <CopyMemo key={summary} summary={summary} />
  </section>;
}
