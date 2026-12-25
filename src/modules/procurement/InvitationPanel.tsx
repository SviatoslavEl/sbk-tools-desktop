import { useState } from "react";
import { Dialog } from "../../components/Dialog";
import { chooseOpenPath } from "../../lib/files";
import { parseCsv } from "../../lib/csv";
import { reviewDeadline } from "./deadlineReview";
import { decodeInvitation, procurementCurrency } from "./invitationPrice";
import { type StoredRecord } from "../../lib/storage";
import { invoke } from "../../lib/networkDiagnostics";
import {
  mergeInvitation,
  monitorRows,
  procedureKey,
  readMail,
  stages,
  type Invitation,
} from "./sources";
import { emptyProcurement, type ProcurementData } from "./types";
import { markSignificantChange } from "./domain";

export function InvitationPanel({
  records,
  open,
}: {
  records: StoredRecord<ProcurementData>[];
  open: (
    value: ProcurementData,
    record?: StoredRecord<ProcurementData>,
  ) => void;
}) {
  const [dialog, show] = useState(false),
    [items, set] = useState<Invitation[]>([]),
    [index, pick] = useState(0);
  const [manual, choose] = useState(""),
    [error, warn] = useState(""),
    [busy, wait] = useState(false);
  const [kind, select] = useState<Invitation["kind"]>("Входящее");
  const source = items[index],
    key = source && procedureKey(source);
  const found = key
    ? records.filter((r) => procedureKey(r.payload) === key)
    : [];
  const current =
    found.length === 1 ? found[0] : records.find((r) => r.id === manual);
  const target = current?.payload ?? emptyProcurement();
  const diff = source ? mergeInvitation(target, source) : null;
  const [file, setFile] = useState("");
  const read = async (path: string) => {
    if (/\.xlsx$/i.test(path)) {
      const sheet = await invoke<string[][]>("monitor_sheet", { path });
      return monitorRows(sheet, "Тендера в работе");
    }
    const data = await invoke<string>("read_binary_file",{path,maxBytes:20*1024*1024});
    const raw=decodeInvitation(Uint8Array.from(atob(data.slice(data.indexOf(",")+1)),c=>c.charCodeAt(0)));
    return /\.csv$/i.test(path)
      ? monitorRows(parseCsv(raw), "CSV")
      : readMail(raw, kind);
  };
  const load = async () => {
    wait(true);
    warn("");
    try {
      const path = await chooseOpenPath("Письмо или выгрузка монитора", [
        "eml",
        "txt","html","htm",
        "csv",
        "xlsx",
      ]);
      if (!path) return;
      const rows = await read(path);
      setFile(path);
      set(rows);
      pick(0);
      choose("");
      if (!rows.length) warn("В рабочем блоке нет строк.");
    } catch (e) {
      set([]);
      warn(String(e));
    } finally {
      wait(false);
    }
  };
  const review = async () => {
    if (!source || !file || !diff || busy) return;
    wait(true);
    warn("");
    try {
      const rows = await read(file);
      if (JSON.stringify(rows[index]) !== JSON.stringify(source)) {
        const position = key
          ? rows.findIndex((r) => procedureKey(r) === key)
          : -1;
        set(rows);
        pick(Math.max(0, position));
        choose("");
        warn(
          "Источник изменился после чтения. Сверьте обновлённую строку и выберите карточку ещё раз.",
        );
        return;
      }
      open(
        JSON.stringify(target) === JSON.stringify(diff.next)
          ? target
          : markSignificantChange(diff.next),
        current,
      );
      show(false);
      set([]);
      setFile("");
    } catch (e) {
      warn(
        "Не удалось повторно проверить источник. Запись не выполнялась. " +
          String(e),
      );
    } finally {
      wait(false);
    }
  };
  return (
    <>
      <button type="button" className="secondary" onClick={() => show(true)}>
        Из письма или таблицы
      </button>
      {dialog && (
        <Dialog
          title="Сверить с закупками"
          onClose={() => show(false)}
          closeDisabled={busy}
        >
          <p>
            Локальные файлы EML, HTML, TXT, CSV и XLSX. Почта и Google Таблицы
            отключены. Запись возможна только в карточке СБК.
          </p>
          <div className="form-grid">
            <label>
              Тип письма
              <select
                disabled={busy}
                value={kind}
                onChange={(e) => {
                  select(e.target.value as Invitation["kind"]);
                  set([]);
                }}
              >
                {["Входящее", "Пересылка", "Черновик", "Отправленное"].map(
                  (v) => (
                    <option key={v}>{v}</option>
                  ),
                )}
              </select>
            </label>
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={() => void load()}
            >
              {busy ? "Чтение…" : "Открыть файл"}
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {source && diff && (
            <>
              <label>
                Найдено {items.length}
                <select
                  disabled={busy}
                  value={index}
                  onChange={(e) => {
                    pick(+e.target.value);
                    choose("");
                  }}
                >
                  {items.map((s, i) => (
                    <option key={i} value={i}>
                      {i + 1}. {s.procedureId} · {s.customer} · {s.subject}
                    </option>
                  ))}
                </select>
              </label>
              <p>
                {source.kind} · {source.sender} · {source.sentAt} ·{" "}
                {source.stage}. Участие подтверждается отдельно.
              </p>
              <details>
                <summary>Источник и цитаты</summary>
                <p style={{ whiteSpace: "pre-wrap" }}>{source.evidence}</p>
                <p>{source.quote}</p>
                {source.attachments?.map((a, i) => (
                  <p key={i}>
                    {a} · добавьте EML на этапе «Документы» для проверки
                  </p>
                ))}
                {Object.entries(source.table ?? {}).map(([k, v]) => (
                  <p key={k}>
                    {k} · {v}
                  </p>
                ))}
              </details>
              {reviewDeadline(source,[...items,...records.map(r=>r.payload)],new Date(),current?.payload.status)
                .map(m=><p className="notice warning" key={m}>{m}</p>)}
              {source.deadlineRaw && <p>Исходный срок · {source.deadlineRaw} · {source.kind==="Таблица" ? source.messageId : source.sourceUrl}</p>}
              {found.length === 1 ? (
                <p>Связать существующую закупку «{current?.title}»</p>
              ) : (
                <label>
                  Сопоставление вручную
                  <select
                    disabled={busy}
                    value={manual}
                    onChange={(e) => choose(e.target.value)}
                  >
                    <option value="">Выберите запись</option>
                    {!found.length && (
                      <option value="+">Новая предварительная карточка</option>
                    )}
                    {(found.length ? found : records).map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.payload.customer} · {r.payload.subject} ·{" "}
                        {r.payload.submissionDeadline}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p>
                Валюта · {source.currency || "уточнить"} · НДС ·{" "}
                {source.vat || "уточнить"} · Документы ·{" "}
                {source.documents || "сверить комплект"}
              </p>
              <table>
                <thead>
                  <tr>
                    <th>Поле</th>
                    <th>Сейчас</th>
                    <th>Из файла → СБК</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ["organizer", "Организатор"],
                      ["platform", "Площадка"],
                      ["procedureId", "Процедура"],
                      ["lot", "Лот"],
                      ["sourceUrl", "Ссылка"],
                      ["customer", "Клиент"],
                      ["subject", "Предмет"],
                      ["nmc", "НМЦ"],
                      ["submissionDeadline", "Срок"],
                      ["submissionTime", "Время"],
                      ["timeZone", "Часовой пояс"],
                      ["questionDeadline", "Срок вопросов"],
                      ["responsible", "Ответственный"],
                    ] as const
                  ).map(([k, title]) => (
                    <tr key={k}>
                      <td>{title}</td>
                      <td>{target[k] || "—"} {k==="nmc" && !!target.nmc && procurementCurrency(target)}</td>
                      <td>
                        {source[k] || "—"} {k==="nmc" && <>{source.currency} <small>{source.priceRaw} {source.priceIssue}</small></>}
                        {k==="submissionDeadline" && <small>{source.deadlineRaw}</small>}
                        {diff.conflicts.includes(k) &&
                          "· конфликт, сохранено текущее"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                type="button"
                className="primary"
                disabled={busy || (!current && manual !== "+")}
                onClick={() => void review()}
              >
                Открыть на проверку
              </button>
            </>
          )}
        </Dialog>
      )}
    </>
  );
}

export function Correspondence({
  item,
  change,
}: {
  item: ProcurementData;
  change: (p: ProcurementData) => void;
}) {
  const s = item.invitation;
  if (!s) return null;
  return (
    <details className="bid-rule">
      <summary>
        Переписка и проект ответа · {item.correspondence?.length || 1}
      </summary>
      {item.correspondence?.map((entry, i) => (
        <p key={i}>
          {entry.kind} · {entry.sentAt} · {entry.sender} · {entry.messageId} ·{" "}
          {entry.subject} · {entry.stage} · {entry.submissionDeadline}{" "}
          {entry.submissionTime} {entry.timeZone} · {entry.nmc} {entry.currency}{" "}
          · {entry.vat} · {entry.documents}
        </p>
      ))}
      <p>
        Предложение из источника не изменяет ваше решение. При расхождении
        проверьте последнюю переписку.
      </p>
      <label>
        Состояние рассмотрения
        <select
          value={item.reviewStage || s.stage}
          onChange={(e) =>
            change({
              ...item,
              reviewStage: e.target.value as (typeof stages)[number],
            })
          }
        >
          {stages.map((st) => (
            <option key={st}>{st}</option>
          ))}
        </select>
      </label>
      <button
        className="secondary"
        type="button"
        onClick={() =>
          change({
            ...item,
            responseDraft: [
              item.goNoGoDecision.confirmed,
              item.goNoGoDecision.comment || "Нужно уточнить основания",
              ...item.requirements
                .filter((r) => r.mandatory && r.status !== "Подтверждено")
                .slice(0, 3)
                .map((r) =>
                  [r.text, r.responsible, r.internalDeadline].join(" · "),
                ),
            ].join("\n"),
          })
        }
      >
        Составить черновик
      </button>
      <label>
        Текст ответа без отправки
        <textarea
          value={item.responseDraft ?? ""}
          rows={4}
          onChange={(e) => change({ ...item, responseDraft: e.target.value })}
        />
      </label>
    </details>
  );
}
