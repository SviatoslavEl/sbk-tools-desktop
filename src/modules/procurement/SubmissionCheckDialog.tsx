import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Dialog } from "../../components/Dialog";
import { chooseDirectory, chooseOpenPath } from "../../lib/files";
import { vatRates, type VatRate } from "../calculator/types";
import { isValidSentDate } from "./documentComparison";
import { wasSubmissionCaptured, type CheckedSubmissionDocument, type CapturedSubmissionDocument, type SubmissionCapture } from "./submissionCapture";
import { parseSubmissionPrice } from "./submissionWorker";
import type { ProcurementData } from "./types";
import { useSubmissionJob } from "./useSubmissionJob";

type Finding = { level: "error" | "warning" | "review"; file: string; location: string; message: string };
type DocumentCheck = { name: string; gross: number; net: number; vat: number; customer: number; number: number };
type CheckResult = {
  fileCount: number;
  parsedCount: number;
  checks: { price: number; vat: number; customer: number; number: number; required: number };
  findings: Finding[];
  documents: CheckedSubmissionDocument[];
  documentChecks?: DocumentCheck[];
  checkedAt: string;
};

const findingLabels = { error: "Расхождение", warning: "Предупреждение", review: "Ручная проверка" };

export function SubmissionCheckDialog({ item, initialVat, recordId, onSaveCapture, onClose }: {
  item: ProcurementData; initialVat: VatRate | ""; recordId?: string;
  onSaveCapture?: (capture: SubmissionCapture) => Promise<void>;
  onClose: () => void;
}) {
  const [path, setPath] = useState("");
  const [customer, setCustomer] = useState(item.customer);
  const [price, setPrice] = useState("");
  const [vat, setVat] = useState<VatRate | "">(initialVat);
  const [number, setNumber] = useState("");
  const required = item.checklist.filter((entry) => entry.mandatory && entry.text.trim());
  const [files, setFiles] = useState<Record<string, string>>(() => Object.fromEntries(required.map((entry) => [
    entry.id, item.documentVersions.find(({ versionId }) => versionId === entry.fileVersionId)?.fileName ?? "",
  ])));
  const [result, setResult] = useState<CheckResult>();
  const [dragging, setDragging] = useState(false);
  const [proposal, setProposal] = useState("");
  const [technical, setTechnical] = useState("");
  const [sentDate, setSentDate] = useState(() => new Date().toLocaleDateString("sv-SE"));
  const [sentConfirmed, setSentConfirmed] = useState(false);
  const [pendingCapture, setPendingCapture] = useState<SubmissionCapture>();
  const [captured, setCaptured] = useState(false);
  const [saving, setSaving] = useState(false);
  const captureGate = useRef(false);
  const zone = useRef<HTMLDivElement>(null);
  const blocked = useRef(false);
  const job = useSubmissionJob();
  const processing = job.busy || saving;
  const frozen = processing || Boolean(pendingCapture) || captured;
  blocked.current = frozen;
  const priceMinor = parseSubmissionPrice(price);
  const pricesChecked = result?.documentChecks?.filter((row) => row.gross > 0 || (vat === 0 && row.net > 0)).length;
  const incomplete = result && pricesChecked !== undefined && pricesChecked < result.fileCount;
  const resetReport = () => { setResult(undefined); setProposal(""); setTechnical(""); setSentConfirmed(false); };
  const selectPath = (next: string) => { setPath(next); resetReport(); };
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!live) return;
      if (payload.type === "leave" || blocked.current) { setDragging(false); return; }
      const rect = zone.current?.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const x = payload.position.x / scale;
      const y = payload.position.y / scale;
      const inside = Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
      setDragging(inside && payload.type !== "drop");
      if (payload.type === "drop" && inside && payload.paths.length === 1) selectPath(payload.paths[0]);
    }).then((stop) => { if (live) unlisten = stop; else stop(); }).catch(() => undefined);
    return () => { live = false; unlisten?.(); };
  }, []);
  const pick = async (zip: boolean) => {
    try {
      const chosen = zip ? await chooseOpenPath("ZIP с готовой заявкой", ["zip"]) : await chooseDirectory("Папка с готовой заявкой");
      if (chosen) { selectPath(chosen); job.setError(""); }
    } catch (reason) { job.setError(String(reason)); }
  };
  const check = async () => {
    if (!path || !priceMinor || vat === "" || !customer.trim() || frozen) return;
    resetReport();
    const next = await job.run<Omit<CheckResult, "checkedAt">>("Проверка файлов заявки", "checkSubmission", {
      inputPath: path, priceMinor, vatRate: vat, customer: customer.trim(), number: number.trim(),
      required: required.map((entry) => ({ title: entry.text.trim(), file: files[entry.id]?.trim() ?? "" })),
    });
    if (next) setResult({ ...next, documents: next.documents ?? [], checkedAt: new Date().toISOString() });
  };
  const saveCapture = async () => {
    if (captureGate.current || captured || !recordId || !onSaveCapture || !result || !sentConfirmed || !isValidSentDate(sentDate)) return;
    captureGate.current = true;
    setSaving(true);
    job.setError("");
    try {
      let capture = pendingCapture;
      if (!capture) {
        const selectedNames = [proposal, technical].filter(Boolean);
        const selected = selectedNames.map((name) => result.documents.find((document) => document.name === name))
          .filter((document): document is CheckedSubmissionDocument => Boolean(document));
        if (!selected.length || selected.length !== selectedNames.length || selected[0].name !== proposal || technical === proposal) {
          throw new Error("Укажите разные проверенные файлы для КП и ТП.");
        }
        if (wasSubmissionCaptured(item, sentDate, selected)) throw new Error("Эти документы с этой датой уже зафиксированы в карточке.");
        const answer = await job.run<{ documents: CapturedSubmissionDocument[] }>("Копирование отправленных КП и ТП", "captureSubmission", {
          inputPath: path, recordId, selected,
        });
        if (!answer) return;
        capture = { files: answer.documents, selected, sentDate, checkedAt: result.checkedAt, findingsCount: result.findings.length };
        setPendingCapture(capture);
      }
      await onSaveCapture(capture);
      setPendingCapture(undefined);
      setCaptured(true);
    } catch (reason) { job.setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSaving(false); captureGate.current = false; }
  };

  return <Dialog title="Проверка готовой заявки" description="Сверяет документы, которые вы собираетесь отправить" width="960px" closeDisabled={processing} onClose={onClose}>
    <div className="dialog-body module-stack" aria-busy={processing}>
      <fieldset className="procurement-fields module-stack" disabled={frozen} onChange={resetReport}>
        <div ref={zone} className={`submission-dropzone ${dragging ? "active" : ""}`}>
          <strong>Перетащите папку или один ZIP сюда</strong>
          <div className="button-row">
            <button type="button" className="secondary" onClick={() => void pick(false)}>Выбрать папку</button>
            <button type="button" className="secondary" onClick={() => void pick(true)}>Выбрать ZIP</button>
          </div>
          {path && <p className="submission-path">{path}</p>}
        </div>
        <div className="form-grid">
          <label>Утверждённая сумма с НДС, ₽<GroupedNumberInput value={price} placeholder="1 220 000,00" maxLength={24} aria-invalid={Boolean(price && !priceMinor)} onValueChange={(numberText) => { setPrice(numberText); resetReport(); }} /></label>
          <label>Ставка НДС<select value={vat} onChange={(event) => setVat(event.target.value === "" ? "" : Number(event.target.value) as VatRate)}>
            <option value="">Выберите ставку</option>{vatRates.map((rate) => <option key={rate} value={rate}>{rate}%{rate === 0 ? " / без НДС" : ""}</option>)}
          </select></label>
          <label>Заказчик<input value={customer} maxLength={500} onChange={(event) => setCustomer(event.target.value)} /></label>
          <label>Номер закупки (если указан)<input value={number} maxLength={200} onChange={(event) => setNumber(event.target.value)} /></label>
        </div>
        {price && !priceMinor && <p className="notice warning">Введите сумму больше нуля с точностью до двух знаков после запятой.</p>}
        {required.length > 0 && <fieldset className="procurement-fields module-stack">
          <legend>Имена обязательных файлов</legend>
          <p className="help-text">Укажите точное имя или путь внутри пакета. Имена связанных документов уже подставлены из чек-листа.</p>
          {required.map((entry) => <label key={entry.id}>{entry.text}<input placeholder="Акт.pdf" maxLength={1000} value={files[entry.id] ?? ""} onChange={(event) => setFiles((current) => ({ ...current, [entry.id]: event.target.value }))} /></label>)}
        </fieldset>}
      </fieldset>
      {processing && <p role="status">{job.progress?.stage ?? (saving ? "Сохраняем комплект…" : "Открываем комплект…")}{job.progress?.totalPages ? ` · ${job.progress.currentPage} из ${job.progress.totalPages}` : ""}</p>}
      {job.error && <p className="notice error" role="alert">{job.error}</p>}
      {result && <div className="module-stack">
        <div className={`notice ${result.findings.length || incomplete ? "warning" : "success"}`} role="status">
          <strong>{result.findings.length ? `Замечаний: ${result.findings.length}` : incomplete ? "Часть файлов не содержит распознанной суммы" : "В выполненных проверках расхождений нет"}</strong>
          <span>Файлов в пакете: {result.fileCount}. Прочитано документов: {result.parsedCount}. Найдено обязательных файлов: {result.checks.required} из {required.length}.</span>
          {pricesChecked !== undefined && <span>Итоговая цена проверена в {pricesChecked} из {result.fileCount} файлов.</span>}
        </div>
        {Boolean(result.documentChecks?.length) && <details>
          <summary>Что проверено в каждом документе</summary>
          <p className="help-text">Число показывает, сколько значений сверено. Прочерк означает, что значение не найдено или его не удалось прочитать.</p>
          <div className="table-scroll" tabIndex={0} aria-label="Проверенные значения по файлам">
            <table><thead><tr><th>Файл</th><th>К оплате</th><th>Без НДС</th><th>НДС</th><th>Заказчик</th>{number.trim() && <th>Номер закупки</th>}</tr></thead>
              <tbody>{result.documentChecks?.map((row) => <tr key={row.name}>
                <td>{row.name}</td><td>{row.gross || "—"}</td><td>{row.net || "—"}</td><td>{row.vat || "—"}</td>
                <td>{row.customer || "—"}</td>{number.trim() && <td>{row.number || "—"}</td>}
              </tr>)}</tbody>
            </table>
          </div>
        </details>}
        {result.findings.length > 0 && <div className="table-scroll" tabIndex={0} aria-label="Результаты проверки">
          <table className="submission-findings"><thead><tr><th scope="col">Статус</th><th scope="col">Файл и место</th><th scope="col">Что найдено</th></tr></thead>
            <tbody>{result.findings.map((finding, index) => <tr key={index}>
              <td>{findingLabels[finding.level]}</td><td>{finding.file || "Весь комплект"}{finding.location && <div className="help-text">{finding.location}</div>}</td><td>{finding.message}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        {recordId && onSaveCapture && result.documents.length > 0 && !captured && <details className="surface compact-card" open={pendingCapture ? true : undefined}>
          <summary>Зафиксировать отправленные КП и ТП</summary>
          <p className="help-text">Выберите отправленные файлы. В карточке сохранятся их проверенные копии для последующей сверки договора.</p>
          <fieldset className="procurement-fields form-grid" disabled={frozen}>
            <label>Отправленное КП<select value={proposal} onChange={(event) => { setProposal(event.target.value); if (technical === event.target.value) setTechnical(""); }}>
              <option value="">Выберите файл</option>{result.documents.map(({ name }) => <option key={name}>{name}</option>)}
            </select></label>
            <label>Отправленное ТП (если есть)<select value={technical} onChange={(event) => setTechnical(event.target.value)}>
              <option value="">Без отдельного ТП</option>{result.documents.filter(({ name }) => name !== proposal).map(({ name }) => <option key={name}>{name}</option>)}
            </select></label>
            <label>Дата отправки<input type="date" value={sentDate} onChange={(event) => setSentDate(event.target.value)} /></label>
            <label className="checkbox-row"><input type="checkbox" checked={sentConfirmed} onChange={(event) => setSentConfirmed(event.target.checked)} />Эти версии отправлены заказчику</label>
          </fieldset>
          <button className="secondary" type="button" disabled={processing || !sentConfirmed || !proposal || !isValidSentDate(sentDate)} onClick={() => void saveCapture()}>
            {pendingCapture ? "Повторить сохранение в карточке" : "Сохранить отправленный комплект"}
          </button>
        </details>}
        {captured && <p className="notice success" role="status">Комплект сохранён в карточке. Он доступен в разделе «Договор и отправленные КП/ТП».</p>}
      </div>}
    </div>
    <footer className="dialog-actions">
      <button className="secondary" type="button" disabled={processing} onClick={onClose}>Закрыть</button>
      <button className="primary" type="button" disabled={frozen || !path || !priceMinor || vat === "" || !customer.trim()} onClick={() => void check()}>Проверить комплект</button>
    </footer>
  </Dialog>;
}
