import { useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { invoke } from "../../lib/networkDiagnostics";

export function printablePdfs(results: readonly { outputPath: string; status: string }[]) {
  return results.filter((row) => row.status === "done" && /\.pdf$/iu.test(row.outputPath)).map((row) => row.outputPath);
}

export function printScannerPdf(path: string) {
  if (!/\.pdf$/iu.test(path)) throw new Error("Для печати выберите сохранённый PDF.");
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    throw new Error("Печать PDF доступна в установленном приложении СБК для Windows и macOS.");
  }
  return invoke<boolean>("print_scanner_output", { path });
}

export function ScannerPrintButton({ paths, disabled }: { paths: readonly string[]; disabled?: boolean }) {
  const running = useRef(false);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null);
  const pdfs = paths.filter((path) => /\.pdf$/iu.test(path));
  if (!pdfs.length) return null;
  const print = async (path: string) => {
    if (disabled || running.current || !pdfs.includes(path)) return;
    running.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const submitted = await printScannerPdf(path);
      setNotice({
        error: false,
        message: submitted ? "Задание передано системе печати." : "Печать отменена или не завершена.",
      });
    } catch (reason) {
      setNotice({ error: true, message: reason instanceof Error ? reason.message : String(reason) });
    } finally {
      running.current = false;
      setBusy(false);
      setSelected("");
    }
  };
  return (
    <>
      <button
        className="secondary small scanner-print-action"
        type="button"
        disabled={disabled || busy}
        title={pdfs.length === 1 ? "Открыть окно печати сохранённого PDF" : "Выбрать PDF для печати"}
        onClick={() => (pdfs.length === 1 ? void print(pdfs[0]) : setSelected(pdfs[0]))}
      >
        <svg
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinejoin="round"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M6 9V3h12v6M6 17H3V9h18v8h-3M6 14h12v7H6zM17 11.5h1" />
        </svg>
        {busy ? "Окно печати…" : "Печать"}
      </button>
      {selected && pdfs.includes(selected) && (
        <Dialog title="Печать PDF" width="510px" closeDisabled={busy} onClose={() => setSelected("")}>
          <div className="dialog-body">
            <label>
              Сохранённый файл
              <select value={selected} disabled={busy} onChange={(event) => setSelected(event.target.value)}>
                {pdfs.map((path) => (
                  <option key={path} value={path}>
                    {path.split(/[\\/]/).pop()}
                  </option>
                ))}
              </select>
            </label>
            <p className="help-text" style={{ overflowWrap: "anywhere" }}>
              {selected}
            </p>
          </div>
          <footer className="dialog-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => setSelected("")}>
              Отмена
            </button>
            <button type="button" className="primary" disabled={disabled || busy} onClick={() => void print(selected)}>
              {busy ? "Окно печати…" : "Открыть окно печати"}
            </button>
          </footer>
        </Dialog>
      )}
      {notice && (
        <span className="scanner-print-status" role={notice.error ? "alert" : "status"}>
          {notice.message}
        </span>
      )}
    </>
  );
}
