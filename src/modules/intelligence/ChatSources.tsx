import { useState } from "react";
import { Dialog } from "../../components/Dialog";
import { fileKey, type ChatFileReference } from "./chatModel";

interface SourceListProps {
  files: readonly ChatFileReference[];
  selected: readonly ChatFileReference[];
  onToggle: (file: ChatFileReference, include: boolean) => void;
  onLocate?: (file: ChatFileReference) => void;
  changedFiles?: string[];
  onRead?: (file: ChatFileReference, display: (text: string) => void) => void;
  disabled: boolean;
}

export function SourceList({ files, selected, onToggle, onLocate, onRead, changedFiles, disabled }: SourceListProps) {
  const [preview, setPreview] = useState<{ key: string; text: string }>();
  return <div className="iw-source-list">{files.map((file) => <div key={fileKey(file)}>
    <label title={file.path}>
      <input type="checkbox" checked={selected.some((f) => fileKey(f) === fileKey(file))} disabled={disabled}
        onChange={(event) => onToggle(file, event.target.checked)} />
      <span>{file.name}</span>
    </label>
    {onRead && <button className="secondary" type="button" disabled={disabled}
      aria-expanded={preview?.key === fileKey(file)}
      onClick={() => {
        const open = preview?.key === fileKey(file);
        setPreview(undefined);
        if (!open) onRead(file, text => setPreview({key: fileKey(file), text}));
      }}>{preview?.key === fileKey(file) ? "Свернуть" : "Сверить текст"}</button>}
    {onLocate && <button className="secondary" type="button" disabled={disabled} onClick={() => onLocate(file)}>Указать путь</button>}
    {changedFiles?.includes(fileKey(file)) && <p className="iw-chat-error">Файл изменился. Для этой версии нужен исходный документ.</p>}
    {preview?.key === fileKey(file) && !changedFiles?.includes(fileKey(file)) &&
      <div role="region" tabIndex={0} aria-label={"Текст файла " + file.name} className="iw-source-text-check">{preview.text}</div>}
    {file.warnings?.map((warning) => <p key={warning} className="help-text">{warning}</p>)}
  </div>)}</div>;
}

export function ChatSources({ projectFiles, onClose, error, onAnalyze, onShare, ...props }: SourceListProps & {
  projectFiles: readonly ChatFileReference[];
  onClose: () => void;
  error: string;
  onAnalyze?: () => void;
  onShare?: () => void;
}) {
  const inThread = new Set(props.files.map(fileKey));
  const shared = projectFiles.filter((file) => !inThread.has(fileKey(file)));
  return <Dialog title="Источники чата" width="560px" onClose={onClose} closeDisabled={props.disabled}>
    <div className="dialog-body iw-chat-sources">
      <p>В запрос и черновик войдут отмеченные файлы. Снятие отметки не удаляет упоминания из переписки.</p>
      {props.files.length > 0 && <><h3>В этом чате</h3><SourceList {...props} /></>}
      {shared.length > 0 && <><h3>Материалы проекта</h3><SourceList {...props} files={shared} /></>}
      {onShare && <button className="secondary" type="button" disabled={props.disabled} onClick={onShare}>
        Использовать отмеченные в новых чатах проекта
      </button>}
      {error && <p role="alert" className="iw-chat-error">{error}</p>}
    </div>
    <footer className="dialog-actions">
      {onAnalyze && <button className="secondary" type="button" disabled={props.disabled || !props.selected.length} onClick={onAnalyze}>Разобрать по частям</button>}
      <button type="button" className="primary" disabled={props.disabled} onClick={onClose}>Готово</button>
    </footer>
  </Dialog>;
}
