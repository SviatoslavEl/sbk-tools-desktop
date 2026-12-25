import { ScannerPrintButton } from "./ScannerPrintButton";
import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Dialog } from "../../components/Dialog";
import { trackedOperation } from "../../lib/activity";
import { chooseSavePath } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import type { ScannerProgress } from "./scannerOperationState";

type Mask = { pages: number[]; x: number; y: number; width: number; height: number; color: "black" | "white" };
type Result = { outputPath: string; pageCount: number; termCount: number; pagesWithoutRecognizedText: number[]; blankPages?: number[] };

export function PdfAnonymizationDialog({ inputPath, fingerprint, masks, rotations, onClose }: {
  inputPath: string; fingerprint: string; masks: Mask[]; rotations: Record<number, number>; onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ScannerProgress>();
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const active = useRef("");
  const starting = useRef(false);
  const terms = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const valid = terms.length >= 1 && terms.length <= 40 && terms.every((term) => term.length <= 200 && (term.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let mounted = true;
    let stop: (() => void) | undefined;
    void listen<{ jobId: string; event: ScannerProgress & { type: string } }>("scanner-progress", ({ payload }) => {
      if (mounted && active.current === payload.jobId && payload.event.type === "progress") setProgress(payload.event);
    }).then((dispose) => { if (mounted) stop = dispose; else dispose(); }).catch(() => undefined);
    return () => { mounted = false; stop?.(); };
  }, []);

  const save = async () => {
    if (!valid || !masks.length || starting.current) return;
    starting.current = true;
    setBusy(true);
    setError("");
    setProgress(undefined);
    try {
      const outputPath = await chooseSavePath("Сохранить проверенную копию PDF", "Обезличенная копия.pdf", ["pdf"]);
      if (!outputPath) return;
      const jobId = crypto.randomUUID();
      active.current = jobId;
      setResult(undefined);
      const saved = await trackedOperation("Обезличивание PDF", () => invoke<Result>("scanner_run", {
        jobId, operation: "anonymizePdf", config: {
          protocolVersion: 2, inputPath, outputPath, expectedSourceFingerprint: fingerprint,
          redactions: masks, pageRotations: rotations, sensitiveTerms: terms,
        },
      }));
      setResult(saved);
      setText("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      active.current = "";
      starting.current = false;
      setBusy(false);
      setCancelling(false);
    }
  };
  const cancel = async () => {
    if (!active.current || cancelling) return;
    setCancelling(true);
    try { await invoke("scanner_cancel", { jobId: active.current }); }
    catch (reason) { setError(String(reason)); setCancelling(false); }
  };
  const open = async (reveal: boolean) => {
    if (!result) return;
    try { await invoke("open_scanner_output", { path: result.outputPath, reveal }); }
    catch (reason) { setError(String(reason)); }
  };

  return <Dialog title="Обезличивание PDF" onClose={onClose} closeDisabled={busy}>
    <div className="dialog-body module-stack" aria-busy={busy}>
      <p>Отмечено областей: {masks.length}. В копию войдут все страницы исходного PDF. Отмеченные области будут закрашены в изображениях страниц, а текстовый слой, формы, вложения и исходные метаданные удалены.</p>
      {!result && <label>Реквизиты для проверки<textarea rows={5} maxLength={8040} value={text} disabled={busy} onChange={(event) => setText(event.target.value)}
        spellCheck={false} autoComplete="off" placeholder={"Один реквизит на строку\nНапример, номер договора или название компании"} /></label>}
      {!result && <p className="help-text">Укажите до 40 реквизитов, минимум три буквы или цифры в каждом. Если найдётся совпадение или не удастся прочитать непустую страницу, копия не сохранится.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {busy && <div className="notice" role="status"><strong>{progress?.stage ?? "Подготовка копии…"}</strong>
        {progress && <><span>Страница {progress.currentPage} из {progress.totalPages}</span><progress max={100} value={progress.percent} /></>}
      </div>}
      {result && <div className={`notice ${result.pagesWithoutRecognizedText.length ? "warning" : "success"}`} role="status">
        <strong>{result.pagesWithoutRecognizedText.length ? "Копия сохранена, но проверена частично. Не отправляйте её без проверки." : "Копия сохранена. В распознанном тексте совпадений не найдено."}</strong>
        <span>Всего страниц: {result.pageCount} · реквизитов: {result.termCount}</span>
        <span>{result.outputPath}</span>
        {Boolean(result.blankPages?.length) && <span>Страницы без видимого содержимого — {result.blankPages?.join(", ")}.</span>}
        {result.pagesWithoutRecognizedText.length > 0 && <span>OCR не распознал текст на стр. {result.pagesWithoutRecognizedText.join(", ")}.</span>}
        <span>Перед отправкой откройте копию и проверьте закрытие реквизитов, подписей и изображений на страницах.</span>
        <div className="button-row">
          <button type="button" className="secondary" onClick={() => void open(false)}>Открыть копию</button>
          <ScannerPrintButton key={result.outputPath} paths={[result.outputPath]} />
          <button type="button" className="secondary" onClick={() => void open(true)}>Открыть папку</button>
        </div>
      </div>}
    </div>
    <footer className="dialog-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onClose}>{result ? "Закрыть" : "Вернуться к разметке"}</button>
      {busy && active.current && <button type="button" className="secondary" disabled={cancelling} onClick={() => void cancel()}>Отменить проверку</button>}
      {!result && <button type="button" className="primary" disabled={!valid || busy} onClick={() => void save()}>Выбрать файл и проверить копию</button>}
    </footer>
  </Dialog>;
}
