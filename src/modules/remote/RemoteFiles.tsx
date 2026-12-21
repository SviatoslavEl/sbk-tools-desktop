import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import { FileTransfer, remoteFileAccept, type FileView } from "./fileTransfer";
import { saveRemoteFile } from "./saveRemoteFile";
import "./remoteFiles.css";

const caption = {
  idle: "Обмен документами", selected: "Вы выбрали документ", preparing: "Подготовка документа…",
  waiting: "Ждём согласия коллеги", offered: "Коллега предлагает документ",
  sending: "Отправка", receiving: "Получение", checking: "Проверка документа…",
  ready: "Целостность документа подтверждена", saving: "Сохранение…",
};

function sizeText(size: number) {
  if (size < 1024) return size + " Б";
  const mb = size >= 1024 * 1024;
  return (size / (mb ? 1024 * 1024 : 1024)).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + (mb ? " МиБ" : " КиБ");
}

export function RemoteFiles({ transfer, publish }: { transfer: RefObject<FileTransfer | null>; publish: (v: string) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<FileView>({ phase: "idle" });

  useLayoutEffect(() => {
    const files = new FileTransfer(publish, setView);
    transfer.current = files;
    setView(files.view);
    return () => { files.dispose(); transfer.current = null; };
  }, [transfer, publish]);

  // A click on a stale prompt must never accept a replacement offer.
  const current = () => transfer.current?.view === view ? transfer.current : null;
  const { phase } = view;
  return <section className="remote-files" aria-label="Обмен документами">
    <div className="rf-line">
      <strong role="status">{caption[phase]}</strong>
      {phase === "idle" && <>
        <button type="button" className="secondary" onClick={() => picker.current?.click()}>
          <ToolIcon name="folder" />Выбрать файл
        </button>
        <input hidden ref={picker} type="file" accept={remoteFileAccept} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) current()?.select(file);
        }} />
      </>}
    </div>
    {phase === "idle" ? <p>Один файл до 8 МиБ. PDF, DOCX, XLSX, PPTX, TXT, CSV, PNG или JPEG.</p> : <>
      <div className="rf-line rf-document">
        <bdi>{view.name}</bdi>
        <span title={view.size.toLocaleString("ru-RU") + " Б"}>{sizeText(view.size)}</span>
      </div>
      {(phase === "sending" || phase === "receiving" || phase === "checking") && <div className="rf-line">
        <progress value={view.transferred} max={view.size} aria-label={caption[phase]} />
        <span>{Math.floor(view.transferred * 100 / view.size)}%</span>
      </div>}
      {phase === "selected" && <p>Коллега увидит имя и размер. Передача начнётся после его согласия.</p>}
      {phase === "offered" && <p>После приёма вы сможете сохранить документ отдельно.</p>}
      {phase === "ready" && <p>Папка для сохранения — «Загрузки → СБК Инструменты». Несохранённый файл исчезнет при выходе из сеанса.</p>}
      {phase !== "saving" && <div className="rf-line" key={view.offerId}>
        {phase === "selected" && <button type="button" className="primary" onClick={() => void current()?.offer()}>Предложить файл</button>}
        {phase === "offered" && <button type="button" className="primary" onClick={() => current()?.accept()}>Принять</button>}
        {phase === "ready" && <button type="button" className="primary" onClick={() => void current()?.save(saveRemoteFile)}>Сохранить</button>}
        <button type="button" className="secondary" onClick={() => current()?.cancel()}>
          {phase === "offered" ? "Отклонить" : phase === "ready" ? "Удалить из сеанса" : "Отменить"}
        </button>
      </div>}
    </>}
    {view.note && <p className="rf-note" role="status">{view.note}</p>}
  </section>;
}
