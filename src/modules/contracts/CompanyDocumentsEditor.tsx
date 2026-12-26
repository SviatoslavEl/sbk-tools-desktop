import { useState } from "react";
import { CollapsibleEditorBlock } from "../../components/CollapsibleEditorBlock";
import { ConfirmDialog } from "../../components/Dialog";
import { chooseOpenPath, chooseOpenPaths } from "../../lib/files";
import type { AttachmentInfo } from "../../lib/storage";
import { companyDocumentTypes, type CompanyDocument } from "./companies";
import { ReadAttachment } from "./RegistryReadCard";

// Only offer formats accepted by the desktop document opener.
const extensions = ["pdf", "doc", "docx", "xls", "xlsx", "odt", "ods", "rtf", "png", "jpg", "jpeg", "tif", "tiff", "webp", "zip"];
const allowedFormats = `${extensions.slice(0, -1).join(", ").toUpperCase()} или ${extensions[extensions.length - 1].toUpperCase()}`;
const defaultName = (file: AttachmentInfo) => file.fileName.replace(/\.[^.]+$/, "").trim() || file.fileName;
const types = companyDocumentTypes.map((type) => <option key={type}>{type}</option>);

// Native file errors may contain absolute paths. Only show known, safe explanations.
function copyProblem(reason: unknown) {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (message.includes("100 МБ")) return "Размер вложения должен быть больше нуля и не превышать 100 МБ";
  if (message.includes("Выбранный файл не найден")) return "Файл не найден. Выберите его заново";
  return "Проверьте доступ к файлу и рабочей папке, затем повторите попытку";
}

export function CompanyDocumentsEditor({ ownerId, documents, onChange, upload, readOnly, revealKey }: {
  ownerId?:string;
  documents: CompanyDocument[];
  onChange: (documents: CompanyDocument[]) => void;
  upload: (task: (copy: (path: string) => Promise<AttachmentInfo>) => Promise<void>) => Promise<void>;
  readOnly: boolean;
  revealKey: number;
}) {
  const [kind, setKind] = useState<CompanyDocument["type"]>("Учредительный документ");
  const [remove, setRemove] = useState<CompanyDocument | null>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [newDocumentId, setNewDocumentId] = useState("");
  const update = (id: string, patch: Partial<CompanyDocument>) =>
    onChange(documents.map((doc) => doc.id === id ? { ...doc, ...patch,...(("issuedAt" in patch||"expiresAt" in patch||"type" in patch||"number" in patch)?{checkedHash:undefined}:{}) } : doc));
  const pick = (replace?: CompanyDocument) => upload(async (copy) => {
    setError("");
    try {
      const paths = replace
        ? [await chooseOpenPath("Выберите замену документа", extensions)].filter((value): value is string => !!value)
        : await chooseOpenPaths("Выберите документы компании", extensions);
      const added: CompanyDocument[] = [];
      const failures: string[] = [];
      const unsupported: string[] = [];
      for (const [index, path] of paths.entries()) {
        setProgress(`Добавляем файл ${index + 1} из ${paths.length}…`);
        const name = path.split(/[\\/]/).pop() || "";
        if (!extensions.includes(name.split(".").pop()?.toLowerCase() ?? "")) {
          unsupported.push(`«${name}»`);
          continue;
        }
        try {
          const file = await copy(path);
          if (replace) {
            update(replace.id, { ...file, checkedHash:undefined,ownerId:undefined,name: replace.name === defaultName(replace) ? defaultName(file) : replace.name });
          } else {
            added.push({ ...file, id: crypto.randomUUID(), type: kind, name: defaultName(file), number: "", issuedAt: "", expiresAt: "", notes: "" });
          }
        } catch (reason) {
          failures.push(`«${name}» — ${copyProblem(reason)}`);
        }
      }
      if (added.length) {
        setNewDocumentId(added.length === 1 ? added[0].id : "");
        onChange([...added, ...documents]);
      }
      const messages = [];
      if (unsupported.length) messages.push(`Неподдерживаемый формат ${unsupported.length === 1 ? "файла" : "файлов"} ${unsupported.join(", ")}. Выберите файл в формате ${allowedFormats}.`);
      if (failures.length) messages.push(`Не удалось прикрепить ${failures.join(". ")}`);
      if (messages.length) setError(messages.join(" "));
    } catch {
      setError("Не удалось выбрать документ. Проверьте доступ к папке и повторите выбор.");
    } finally { setProgress(""); }
  });
  return <section className="company-documents" aria-label="Документы компании">
    <h3>Документы компании ({documents.length})</h3>
    <div className="company-document-add">
      <label>Вид новых документов
        <select value={kind} onChange={(event) => setKind(event.target.value as CompanyDocument["type"])}>{types}</select>
      </label>
      <button className="secondary" type="button" onClick={() => void pick()}>Добавить файлы</button>
    </div>
    <p className="help-text">Можно выбрать сразу несколько файлов. До 100 МБ на файл.</p>
    {progress && <p role="status">{progress}</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {documents.map((doc) => {
      const pending = doc.relativePath.startsWith("attachment-staging/");
      const datesInvalid = Boolean(doc.issuedAt && doc.expiresAt && doc.expiresAt < doc.issuedAt);
      return <CollapsibleEditorBlock key={doc.id}
        title={doc.name.trim() || doc.fileName}
        summary={[doc.type, doc.number && `№ ${doc.number}`, doc.expiresAt && `до ${doc.expiresAt.split("-").reverse().join(".")}`, pending && "Новый файл"].filter(Boolean).join(" · ")}
        defaultExpanded={doc.id === newDocumentId}
        revealKey={datesInvalid || !doc.name.trim() ? revealKey : 0}
      >
        <div className="form-grid company-document-fields">
          <label className="wide">Название документа *
            <input value={doc.name} aria-invalid={!doc.name.trim()} onChange={(event) => update(doc.id, { name: event.target.value })} />
            {!doc.name.trim() && <small className="field-error">Укажите название документа.</small>}
          </label>
          <label>Вид документа<select value={doc.type} onChange={(event) => update(doc.id, { type: event.target.value as CompanyDocument["type"] })}>{types}</select></label>
          <label>Номер документа<input value={doc.number} onChange={(event) => update(doc.id, { number: event.target.value })} /></label>
          <label>Дата выдачи<input type="date" value={doc.issuedAt} onChange={(event) => update(doc.id, { issuedAt: event.target.value })} /></label>
          <label>Действует до<input type="date" value={doc.expiresAt} min={doc.issuedAt || undefined} aria-invalid={datesInvalid} onChange={(event) => update(doc.id, { expiresAt: event.target.value })} />
            {datesInvalid && <small className="field-error">Укажите дату не раньше даты выдачи.</small>}
          </label>
          {doc.type==="Лицензия"&&<>
            <label>Область действия<input value={doc.licenseScope??""} onChange={e=>update(doc.id,{licenseScope:e.target.value,checkedHash:undefined})}/></label>
            <label>Пункты через запятую<input value={doc.clauses?.join(",")??""} onChange={e=>update(doc.id,{clauses:e.target.value.split(",").map(v=>v.trim()),checkedHash:undefined})}/></label>
            <label className="checkbox-row"><input type="checkbox" checked={!!doc.indefinite} onChange={e=>update(doc.id,{indefinite:e.target.checked,checkedHash:undefined})}/> Бессрочная</label>
            <label className="checkbox-row"><input type="checkbox" disabled={!ownerId||!doc.sha256||!doc.licenseScope?.trim()} checked={!!ownerId&&doc.ownerId===ownerId&&doc.checkedHash===doc.sha256} onChange={e=>update(doc.id,{ownerId:e.target.checked?ownerId:undefined,checkedHash:e.target.checked?doc.sha256:undefined})}/> Владелец и условия сверены с файлом</label>
          </>}
          <label className="wide">Примечание<input value={doc.notes} onChange={(event) => update(doc.id, { notes: event.target.value })} /></label>
        </div>
        <div className="company-stored-document document-file">
          {pending ? <span>{doc.fileName} · открытие после сохранения</span> : <ReadAttachment {...doc} />}
          <div className="button-row">
            <button type="button" className="secondary small" onClick={() => void pick(doc)}>Заменить файл</button>
            <button type="button" className="secondary small danger" onClick={() => setRemove(doc)}>Убрать из карточки</button>
          </div>
        </div>
      </CollapsibleEditorBlock>;
    })}
    {remove && !readOnly && <ConfirmDialog title="Убрать документ из карточки?" confirmLabel="Убрать"
      message={`Документ «${remove.name.trim() || remove.fileName}» исчезнет из карточки после сохранения компании. Исходный файл останется на месте.`}
      onClose={() => setRemove(null)} onConfirm={() => { onChange(documents.filter((item) => item.id !== remove.id)); setRemove(null); }} />}
  </section>;
}
