import { useEffect, useRef, useState } from "react";
import { chooseOpenPaths } from "../../lib/files";
import { readMail, type MailPart } from "./sources";
import { readTextFile } from "../../lib/storage";
import { invoke } from "../../lib/networkDiagnostics";
import { markSignificantChange, replaceDocumentVersion } from "./domain";
import { ingestPath } from "./documentIngest";
import type { ProcurementData, ProcurementDocumentVersion } from "./types";

type Member = { path?: string; name: string; error?: string };
type Batch = { items: Member[]; token: string };
export function PackageIntake({
  item,
  procurementId,
  source,
  onChange,
  readOnly,
}: {
  item: ProcurementData;
  procurementId?: string;
  source: string;
  onChange: (i: ProcurementData) => void;
  readOnly: boolean;
}) {
  const active = useRef<AbortController | null>(null);
  const latest = useRef({ item, onChange, readOnly });
  latest.current = { item, onChange, readOnly };
  const [status, tell] = useState(""),
    [running, setRunning] = useState(false);
  const [report, setReport] = useState<string[]>([]);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [procurementId],
  );
  async function start() {
    if (!procurementId || readOnly || active.current) return;
    const controller = (active.current = new AbortController());
    const issues: string[] = [],
      seen: string[] = [],
      added: ProcurementDocumentVersion[] = [];
    setRunning(true);
    setReport([]);
    tell("Выберите документы");
    try {
      const paths = await chooseOpenPaths("Документы или архив закупки", [
        "zip",
        "eml",
        "pdf",
        "docx",
        "xlsx",
        "png",
        "jpg",
        "jpeg",
      ]);
      if (!paths.length) {
        tell("");
        return;
      }
      const known = new Set(
        latest.current.item.documentVersions
          .map((v) => v.sha256)
          .filter(Boolean),
      );
      for (const [i, path] of paths.entries()) {
        if (controller.signal.aborted) break;
        let token: string | undefined;
        const label = path.split(/[\\/]/).pop() || "Файл";
        try {
          let entries: Member[] = [{ path, name: label }];
          if (/\.eml$/i.test(path)) {
            const files: MailPart[] = [];
            const [letter] = readMail(
              await readTextFile(path),
              "Входящее",
              files,
            );
            if (
              letter.messageId &&
              latest.current.item.correspondence?.some((l) => l.messageId) &&
              !latest.current.item.correspondence.some(
                (l) => l.messageId === letter.messageId,
              )
            ) {
              issues.push(
                label + " · письмо не найдено в переписке этой закупки",
              );
              continue;
            }
            const batch = await invoke<Batch>("stage_message_files", { files });
            token = batch.token;
            entries = batch.items;
            if (!entries.length) issues.push(label + " · вложения не найдены");
          } else if (/\.zip$/i.test(path)) {
            const batch = await invoke<Batch>("open_bid_zip", { path });
            token = batch.token;
            entries = batch.items;
            if (!entries.length) issues.push(label + " · нет файлов");
          }
          for (const [j, m] of entries.entries()) {
            if (controller.signal.aborted || latest.current.readOnly) break;
            if (!m.path || m.error) {
              issues.push(m.name + " · " + (m.error || "пропущен"));
              continue;
            }
            tell(
              "Источник " +
                (i + 1) +
                " из " +
                paths.length +
                " · файл " +
                (j + 1) +
                " из " +
                entries.length +
                " · " +
                m.name,
            );
            const jobId = crypto.randomUUID();
            const stop = () =>
              void invoke("scanner_cancel", { jobId }).catch(() => undefined);
            controller.signal.addEventListener("abort", stop, { once: true });
            try {
              const version = await ingestPath(
                m.path,
                procurementId,
                source,
                undefined,
                m.name,
                jobId,
                known,
                controller.signal,
              );
              if (!controller.signal.aborted) {
                if (version) {
                  known.add(version.sha256);
                  added.push(version);
                } else seen.push(m.name + " · уже добавлен");
              }
            } catch {
              if (!controller.signal.aborted)
                issues.push(
                  m.name +
                    " · не удалось прочитать. Проверьте формат и защиту файла.",
                );
            } finally {
              controller.signal.removeEventListener("abort", stop);
            }
          }
        } catch {
          issues.push(
            label + " · не удалось разобрать архив. Проверьте размер и защиту.",
          );
        } finally {
          if (token)
            await invoke("close_bid_zip", { token }).catch(() =>
              issues.push(
                "Не удалось очистить временные файлы до закрытия приложения",
              ),
            );
        }
      }
      if (controller !== active.current || latest.current.readOnly) return;
      if (controller.signal.aborted)
        issues.push("Загрузка прервана. Состав комплекта неполный.");
      let result = latest.current.item;
      const hashes = new Set(result.documentVersions.map((v) => v.sha256));
      let inserted = 0;
      for (const v of added) {
        if (hashes.has(v.sha256)) {
          seen.push(v.fileName + " · уже добавлен");
          continue;
        }
        hashes.add(v.sha256);
        result = replaceDocumentVersion(result, v);
        inserted++;
      }
      if (issues.length)
        result = markSignificantChange({
          ...result,
          intakeIssues: [...(result.intakeIssues || []), ...issues],
        });
      if (result !== latest.current.item) latest.current.onChange(result);
      tell(
        "Добавлено " +
          inserted +
          " · повторов " +
          seen.length +
          " · замечаний " +
          issues.length,
      );
      setReport(seen);
    } catch (e) {
      if (controller === active.current) tell(String(e));
    } finally {
      if (controller === active.current) {
        setRunning(false);
        active.current = null;
      }
    }
  }
  return (
    <div className="bid-rule">
      <div className="button-row">
        {!readOnly && (
          <button
            type="button"
            className="primary"
            disabled={running || !procurementId}
            onClick={() => void start()}
          >
            Добавить файлы, EML или ZIP
          </button>
        )}
        {running && (
          <>
            <progress aria-label="Разбор документов" />
            <button
              type="button"
              className="secondary"
              onClick={() => active.current?.abort()}
            >
              Остановить
            </button>
          </>
        )}
        <span role="status">{status}</span>
      </div>
      {report.map((s, i) => (
        <small key={i}>{s}</small>
      ))}
      {!!item.intakeIssues?.length && (
        <div className="notice warning">
          <strong>Предварительный разбор</strong>
          {item.intakeIssues.map((s, i) => (
            <div key={i}>{s}</div>
          ))}
          {!readOnly && (
            <button
              type="button"
              disabled={running}
              className="secondary"
              onClick={() =>
                onChange(markSignificantChange({ ...item, intakeIssues: [] }))
              }
            >
              Проверил пропуски вручную
            </button>
          )}
        </div>
      )}
    </div>
  );
}
