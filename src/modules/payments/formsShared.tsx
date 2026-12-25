import { useRef, useState, type ReactNode } from "react";
import { Dialog } from "../../components/Dialog";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import { chooseOpenPath } from "../../lib/files";
import { openDocumentPath } from "../../lib/networkDiagnostics";
import { copyAttachment, discardStagedAttachments, getWorkspaceInfo } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import type { ContractDocument } from "../contracts/types";
import { formatMoney, parseMoney } from "./money";
import type { Change, Commit, ContractResult, PaymentPlan, Snapshot } from "./types";
import "./forms.css";

export interface EditorProps {
  result: ContractResult;
  snapshot: Snapshot;
  token?: string;
  commit: Commit;
  onClose: () => void;
}

export const uid = () => crypto.randomUUID();
export const dateText = (date?: string) => (date ? date.split("-").reverse().join(".") : "—");
export const pct = (value: number | null) =>
  value === null ? "Нет данных" : value.toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + "%";
export function reasonText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
export function invariant(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function planChange(result: ContractResult, values: Partial<PaymentPlan>, action: string): Change {
  return { plans: { [result.id]: { ...result.plan, ...values } }, action };
}

interface ModalProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
  onSave: (asDraft: boolean) => Promise<void>;
  token?: string;
  description?: string;
  width?: string;
  disabled?: boolean;
  withDraft?: boolean;
  saveText?: string;
  summary?: ReactNode;
}
/** Re-check editor access on submit. Keep the draft and show the actual error on a failed write. */
export function EditorModal({
  token,
  title,
  children,
  onClose,
  onSave,
  description,
  width = "860px",
  disabled,
  withDraft,
  saveText = "Сохранить",
  summary,
}: ModalProps) {
  const { editor } = useWorkspaceAccess();
  const openedWith = useRef(token);
  const stale = openedWith.current !== token;
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const { requestClose, confirmation } = useUnsavedChanges(dirty && !busy, () => {
    if (!locked.current) onClose();
  });
  async function submit(draft: boolean) {
    if (locked.current || stale || !editor || disabled) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await onSave(draft);
      onClose();
    } catch (reason) {
      setError(reasonText(reason));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog title={title} description={description} onClose={requestClose} closeDisabled={busy} width={width}>
      <form
        className="pc-form"
        aria-busy={busy}
        onChangeCapture={() => {
          setDirty(true);
          setError("");
        }}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void submit((event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "draft");
        }}
      >
        <div className="dialog-body">
          <fieldset
            disabled={busy || stale || !editor}
            onClickCapture={(e) => {
              if ((e.target as Element).closest("button:not([aria-pressed])")) setDirty(true);
            }}
          >
            {children}
          </fieldset>
        </div>
        <footer className="dialog-actions">
          {!busy && (!editor || stale || error) && (
            <div role="alert" className="pc-error">
              {stale
                ? "С момента открытия формы изменились данные или отчётная дата. Закройте её и проверьте новую версию."
                : !editor
                  ? "Редактирование недоступно. Данные не записаны."
                  : error}
            </div>
          )}
          {summary && <div className="pc-caption">{summary}</div>}
          <button className="secondary" type="button" disabled={busy} onClick={requestClose}>
            Отмена
          </button>
          {withDraft && (
            <button className="secondary" type="submit" value="draft" disabled={busy || stale || !editor || disabled}>
              Сохранить черновик
            </button>
          )}
          <button className="primary" type="submit" value="save" disabled={busy || stale || !editor || disabled}>
            {busy ? "Сохранение…" : saveText}
          </button>
        </footer>
      </form>
      {confirmation}
    </Dialog>
  );
}

export function MoneyField({
  label,
  value,
  onChange,
  disabled = false,
  optional = false,
  allowZero = true,
}: {
  label: string;
  value: number | undefined;
  onChange: (cents: number) => void;
  disabled?: boolean;
  optional?: boolean;
  allowZero?: boolean;
}) {
  const [edit, setEdit] = useState<{ raw: string; cents: number } | null>(null);
  const raw = edit && value === edit.cents ? edit.raw : undefined;
  const invalid = !!raw && parseMoney(raw) == null;
  return (
    <label>
      {label}
      <GroupedNumberInput
        disabled={disabled}
        min={allowZero ? 0 : 0.01}
        step="0.01"
        value={raw ?? (value === undefined ? "" : formatMoney(value, ""))}
        required={!optional}
        aria-invalid={invalid || undefined}
        pattern={invalid ? "(?!)" : undefined}
        maxLength={26}
        onValueChange={(text) => {
          const cents = parseMoney(text);
          setEdit({ raw: text, cents: cents ?? 0 });
          onChange(cents ?? 0);
        }}
        onBlur={() => {
          if (!invalid && raw) setEdit(null);
        }}
      />
      {invalid && <span className="field-error">Введите сумму с точностью до копейки.</span>}
    </label>
  );
}
export function Percentage({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      {label}
      <GroupedNumberInput
        value={value}
        min={0}
        max={100}
        step={0.01}
        required
        disabled={disabled}
        onValueChange={(v) => onChange(Number(v))}
      />
    </label>
  );
}

export interface AttachmentChoice {
  id?: string;
  path?: string;
}
export function AttachmentField({
  documents,
  choice,
  onChange,
}: {
  documents: ContractDocument[];
  choice: AttachmentChoice;
  onChange: (next: AttachmentChoice) => void;
}) {
  const [error, setError] = useState("");
  async function browse() {
    try {
      setError("");
      if (!("__TAURI_INTERNALS__" in window)) throw Error("Новые файлы доступны в установленной программе.");
      const path = await chooseOpenPath("Выберите подтверждающий документ", [
        "pdf",
        "png",
        "jpg",
        "jpeg",
        "doc",
        "docx",
        "xlsx",
      ]);
      if (path) onChange({ path });
    } catch (e) {
      setError(reasonText(e));
    }
  }
  return (
    <div className="pc-attach">
      <label>
        Документ из карточки
        <select
          value={choice.path ? "new" : choice.id || ""}
          onChange={(e) => onChange({ id: e.currentTarget.value || undefined })}
        >
          <option value="">Без вложения</option>
          {choice.path && <option value="new">{choice.path.split(/[\\/]/).pop()}</option>}
          {documents.map((doc) => (
            <option key={doc.id} value={doc.id}>
              {doc.name || doc.fileName || doc.type} {doc.documentNumber}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="secondary" onClick={() => void browse()}>
        Добавить файл
      </button>
      {error && (
        <div className="pc-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

// Copy only once the user confirms. The native transaction finalises this new staged file.
export async function saveWithAttachment(
  result: ContractResult,
  choice: AttachmentChoice,
  type: ContractDocument["type"],
  name: string,
  number: string,
  makeChange: (id?: string) => Change,
  commit: Commit,
) {
  if (!choice.path) {
    await commit(makeChange(choice.id));
    return;
  }
  const id = uid();
  const change = makeChange(id);
  const attachment = await copyAttachment(choice.path, "contract-experience", result.id);
  try {
    await commit({
      ...change,
      documents: {
        [result.id]: [
          ...(result.record.payload.documents || []),
          { ...attachment, id, type, name, comment: "", documentNumber: number },
        ],
      },
    });
  } catch (e) {
    await discardStagedAttachments("contract-experience", result.id).catch(() => undefined);
    throw e;
  }
}

export function AttachmentButton({ file }: { file?: ContractDocument }) {
  const [error, setError] = useState("");
  if (!file?.relativePath) return null;
  const path = file.relativePath;
  async function open() {
    try {
      setError("");
      invariant(
        /^attachments[\\/]contract-experience[\\/]/.test(path) && !path.split(/[\\/]/).includes(".."),
        "Проверьте путь к вложению.",
      );
      const { root } = await getWorkspaceInfo();
      const sep = root.includes("\\") ? "\\" : "/";
      await openDocumentPath(root + sep + path.replace(/[\\/]/g, sep));
    } catch (e) {
      setError(reasonText(e));
    }
  }
  return (
    <>
      <button type="button" className="link-button" onClick={() => void open()}>
        Открыть файл · {file.fileName || file.name}
      </button>
      {error && (
        <span className="field-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
