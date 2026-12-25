import { useMemo, useRef, useState } from "react";
import { ConfirmDialog, Dialog } from "../../components/Dialog";
import { chooseOpenPath } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import {
  cancelBatch,
  columns,
  fields,
  findHeader,
  headerMapping,
  importChange,
  previewStatement,
  readStatement,
  type Mapping,
  type PreviewRow,
  type Sheet,
  type StatementMode,
} from "./importPayments";
import { formatMoney } from "./money";
import type { Change, Commit, ContractResult, Ledger, Snapshot } from "./types";
import "./import.css";

interface Props {
  snapshot: Snapshot;
  ledger: Ledger;
  commit: Commit;
  onClose: () => void;
  inns: Record<string, string>;
  readOnly?: boolean;
}
const pageSize = 30;
function toggle(set: Set<number>, idx: number) {
  const next = new Set(set);
  if (!next.delete(idx)) next.add(idx);
  return next;
}
function total(rows: PreviewRow[]) {
  const sums = new Map<string, number>();
  let invalid = 0;
  for (const row of rows) {
    if (row.amount == null) {
      invalid++;
      continue;
    }
    const code = row.currency || "без валюты";
    sums.set(code, (sums.get(code) ?? 0) + row.amount);
  }
  return [
    String(rows.length),
    ...[...sums].map(([code, amount]) => formatMoney(amount, code)),
    ...(invalid ? [invalid + " без суммы"] : []),
  ].join(" · ");
}
function label(c: ContractResult) {
  const d = c.record.payload;
  return [d.number || c.id, d.date, d.customer, d.performingLegalEntity].filter(Boolean).join(" · ");
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const emptyRows: string[][] = [];

export function PaymentImport({ snapshot, ledger, commit, onClose, inns, readOnly }: Props) {
  const { editor } = useWorkspaceAccess();
  const [book, setBook] = useState<Sheet[]>([]);
  const [file, setFile] = useState("");
  const [sheet, setSheet] = useState(0);
  const [header, setHeader] = useState(0);
  const [mapping, setMapping] = useState<Mapping>({});
  const [source, setSource] = useState("Банк");
  const [account, setAccount] = useState("");
  const [mode, setMode] = useState<StatementMode>("receipts");
  const [replace, setReplace] = useState(new Set<number>());
  const [skip, setSkip] = useState(new Set<number>());
  const [choices, setChoices] = useState<Record<number, string>>({});
  const [page, setPage] = useState(0);
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [rollback, setRollback] = useState("");
  const [confirm, setConfirm] = useState<"save" | "undo" | null>(null);
  const [revision, setRevision] = useState(ledger.revision);
  const inFlight = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const rows = book[sheet]?.rows ?? emptyRows;
  const disabled = !editor || readOnly || busy;
  const stale = ledger.revision !== revision;
  const batches = ledger.audit.filter((a) => a.source === "import" && a.batchId).reverse();
  const clearDecisions = () => {
    setReplace(new Set());
    setSkip(new Set());
    setChoices({});
    setPage(0);
    setIssuesOnly(false);
    setError("");
    setRevision(ledger.revision);
  };
  function chooseRows(items: Sheet[], idx: number, row?: number) {
    const data = items[idx].rows;
    const first = row ?? findHeader(data);
    const parsed = headerMapping(data[first]);
    clearDecisions();
    setBook(items);
    setSheet(idx);
    setHeader(first);
    setMapping(parsed.mapping);
    setMode(parsed.mode);
  }
  async function load(selected?: File) {
    if (inFlight.current) return;
    if (!selected && !("__TAURI_INTERNALS__" in window)) {
      picker.current?.click();
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const path = selected?.name ?? (await chooseOpenPath("Выписка или сводные суммы", ["xlsx", "csv"]));
      if (!path) return;
      if (selected && !/\.csv$/i.test(path)) throw Error("Для чтения XLSX откройте настольное приложение СБК.");
      if (selected && selected.size > 50 * 1024 * 1024) throw Error("Размер выписки превышает 50 МБ.");
      const bytes = selected
        ? await selected.arrayBuffer()
        : await invoke<ArrayBuffer>("read_payment_statement", { path });
      const items = readStatement(bytes, /\.xlsx$/i.test(path));
      if (!items.length) throw Error("В файле нет данных.");
      chooseRows(items, 0);
      setFile(path.split(/[\\/]/).pop() || "Выписка");
    } catch (e) {
      setError(message(e));
      setBook([]);
      setFile("");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const problem =
    mapping.date == null || mapping.amount == null
      ? "Укажите колонки даты и суммы."
      : new Set(Object.values(mapping).filter((x) => x != null)).size !==
          Object.values(mapping).filter((x) => x != null).length
        ? "Одна колонка назначена нескольким полям."
        : mapping.contract == null && mapping.contractId == null
          ? "Укажите колонку с номером или ID договора."
          : "";
  const isSummary = mode === "balances";
  const parsed = useMemo(
    () =>
      !rows.length || problem
        ? []
        : previewStatement({
            rows,
            header,
            mapping,
            mode,
            source,
            account,
            snapshot,
            ledger,
            inns,
            choices,
            replace,
            skip,
          }),
    [rows, header, mapping, mode, source, account, snapshot, ledger, inns, choices, replace, skip, problem],
  );
  const fresh = parsed.filter((r) => r.operation && !r.skipped);
  const doubles = parsed.filter((r) => r.status === "Возможный дубль");
  const exceptions = parsed.filter((r) =>
    isSummary ? r.difference !== 0 : (!r.operation || r.skipped) && r.status !== "Возможный дубль",
  );
  const visible = issuesOnly ? exceptions : parsed;
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const current = Math.min(pages - 1, page);
  const summary = isSummary
    ? "Сверено " +
      parsed.filter((r) => r.difference === 0).length +
      " из " +
      parsed.length +
      " · проверить " +
      exceptions.length
    : "К записи " + total(fresh) + " · дублей " + total(doubles) + " · исключений " + total(exceptions);
  async function submit() {
    if (inFlight.current || disabled || !confirm) return;
    setError("");
    setBusy(true);
    inFlight.current = true;
    try {
      if (stale) throw Error("Журнал изменился. Обновите сверку.");
      const change: Change = confirm === "undo" ? cancelBatch(ledger, rollback, reason) : importChange(fresh);
      await commit(change);
      onClose();
    } catch (e) {
      setError(message(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
      setConfirm(null);
    }
  }
  return (
    <>
      <Dialog
        title="Импорт поступлений"
        width="1180px"
        onClose={onClose}
        closeDisabled={busy}
        description="Локальная выписка XLSX или CSV. Исходный файл остаётся без изменений."
      >
        <div className="dialog-body pay-import" aria-busy={busy}>
          <div className="pay-import-tools">
            <input
              ref={picker}
              type="file"
              accept=".csv"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void load(f);
              }}
            />
            <button
              type="button"
              className={file ? "secondary" : "primary"}
              disabled={busy}
              onClick={() => void load()}
            >
              {file ? "Другой файл" : "Выбрать файл"}
            </button>
            <strong>{file}</strong>
            {book.length > 1 && (
              <label>
                Лист
                <select value={sheet} onChange={(e) => chooseRows(book, +e.target.value)}>
                  {book.map((s, i) => (
                    <option value={i} key={i}>
                      {s.sheetName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!!rows.length && (
              <>
                <label>
                  Строка заголовков
                  <input
                    type="number"
                    min={1}
                    max={rows.length}
                    value={header + 1}
                    onChange={(e) =>
                      chooseRows(book, sheet, Math.max(0, Math.min(rows.length - 1, Math.floor(+e.target.value) - 1)))
                    }
                  />
                </label>
                <label>
                  Тип данных
                  <select
                    value={mode}
                    onChange={(e) => {
                      clearDecisions();
                      setMode(e.target.value as StatementMode);
                    }}
                  >
                    <option value="receipts">Журнал операций</option>
                    <option value="balances">Оплачено на дату</option>
                  </select>
                </label>
              </>
            )}
          </div>
          {!rows.length && (
            <p>
              Для сопоставления нужны дата, сумма и ID договора либо его номер. Для автоматического подбора по номеру
              добавьте дату договора, получателя и ИНН или наименование плательщика. Номера с нулями в начале сохраняйте
              в Excel как текст.
            </p>
          )}
          {!!rows.length && (
            <>
              {isSummary ? (
                <div className="notice">
                  Сравниваем остатки на каждую дату. Новые платежи не создаются. Расхождения проверьте в карточках
                  договоров.
                </div>
              ) : (
                <div className="pay-import-tools">
                  <label>
                    Источник
                    <input
                      value={source}
                      maxLength={100}
                      onChange={(e) => {
                        clearDecisions();
                        setSource(e.target.value);
                      }}
                    />
                  </label>
                  <label>
                    Счёт по умолчанию
                    <input
                      value={account}
                      maxLength={100}
                      placeholder="Если нет колонки"
                      onChange={(e) => {
                        clearDecisions();
                        setAccount(e.target.value);
                      }}
                    />
                  </label>
                  <small>
                    Повторные выписки загружайте с тем же источником и счётом. Для одинаковых платежей укажите разные
                    внешние ID.
                  </small>
                </div>
              )}
              <details open={!!problem || undefined}>
                <summary>
                  Сопоставление колонок · {Object.values(mapping).filter((x) => x != null).length} из {fields.length}
                </summary>
                <div className="pay-import-mapping">
                  {fields.map((f) => (
                    <label key={f}>
                      {columns[f][0]}
                      <select
                        value={mapping[f] ?? ""}
                        onChange={(e) => {
                          clearDecisions();
                          setMapping({ ...mapping, [f]: e.target.value === "" ? undefined : +e.target.value });
                        }}
                      >
                        <option value="">Не выбрано</option>
                        {rows[header].map((v, i) => (
                          <option key={i} value={i}>
                            {i + 1} · {v || "Без названия"}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </details>
              {problem ? (
                <div className="notice">{problem}</div>
              ) : (
                <>
                  <div className="pay-import-tools">
                    <label className="pay-import-check">
                      <input
                        type="checkbox"
                        checked={issuesOnly}
                        onChange={(e) => {
                          setIssuesOnly(e.target.checked);
                          setPage(0);
                        }}
                      />
                      Только на сверку ({exceptions.length})
                    </label>
                    <span>{visible.length} строк</span>
                    {pages > 1 && (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={!current}
                          onClick={() => setPage(current - 1)}
                        >
                          Назад
                        </button>
                        <span>
                          {current + 1} из {pages}
                        </span>
                        <button
                          type="button"
                          className="secondary"
                          disabled={current === pages - 1}
                          onClick={() => setPage(current + 1)}
                        >
                          Далее
                        </button>
                      </>
                    )}
                  </div>
                  <div className="pay-import-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Строка</th>
                          <th>Дата и сумма</th>
                          <th>Договор</th>
                          <th>Результат сверки</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visible.slice(current * pageSize, (current + 1) * pageSize).map((r) => (
                          <tr key={r.index}>
                            <td>
                              {r.operation ? (
                                <label className="pay-import-check">
                                  <input
                                    type="checkbox"
                                    checked={!r.skipped}
                                    onChange={() => setSkip(toggle(skip, r.index))}
                                  />
                                  {r.index + 1}
                                </label>
                              ) : (
                                r.index + 1
                              )}
                            </td>
                            <td>
                              <strong>{r.date || r.parsed.date || "Без даты"}</strong>
                              <br />
                              {r.amount == null ? r.parsed.amount : formatMoney(r.amount, r.currency || "")}
                              <details>
                                <summary>Исходная строка</summary>
                                {r.raw.map((v, i) => (
                                  <div key={i}>
                                    {rows[header][i] || i + 1} · {v || "—"}
                                  </div>
                                ))}
                              </details>
                            </td>
                            <td>
                              {r.candidates.length > 1 ||
                              (!r.contract && r.candidates.length === 1) ||
                              choices[r.index] ? (
                                <select
                                  aria-label={"Договор строки " + (r.index + 1)}
                                  value={choices[r.index] || ""}
                                  onChange={(e) => {
                                    setChoices({ ...choices, [r.index]: e.target.value });
                                    setReplace(new Set([...replace].filter((x) => x !== r.index)));
                                  }}
                                >
                                  <option value="">Выберите договор</option>
                                  {r.candidates.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {label(c)}
                                    </option>
                                  ))}
                                </select>
                              ) : r.contract ? (
                                label(r.contract)
                              ) : (
                                r.parsed.contractId || r.parsed.contract || "—"
                              )}
                              <div className="pay-import-note">
                                {[
                                  r.parsed.payer,
                                  r.parsed.recipient,
                                  r.parsed.number && "№ " + r.parsed.number,
                                  r.parsed.externalId,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            </td>
                            <td>
                              <strong
                                className={
                                  r.status === "Сопоставлено" && !r.difference && !r.skipped ? "match" : "review"
                                }
                              >
                                {r.skipped ? "Пропущено" : r.status}
                              </strong>
                              <div>{r.reason}</div>
                              {r.opening && (
                                <label className="pay-import-check">
                                  <input
                                    type="checkbox"
                                    checked={replace.has(r.index)}
                                    onChange={() => setReplace(toggle(replace, r.index))}
                                  />
                                  Заменить часть сальдо
                                </label>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!visible.length && <p>{issuesOnly ? "Нет исключений." : "После заголовка нет данных."}</p>}
                  </div>
                </>
              )}
            </>
          )}
          {!!batches.length && (
            <details>
              <summary>История и отмена загрузки · {batches.length}</summary>
              <div className="pay-import-tools">
                <label>
                  Пакет
                  <select value={rollback} onChange={(e) => setRollback(e.target.value)}>
                    <option value="">Выберите загрузку</option>
                    {batches.map((a) => (
                      <option key={a.batchId} value={a.batchId}>
                        {new Date(a.at).toLocaleString("ru-RU")} · {a.author} · {a.action} · {a.batchId}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Причина отмены
                  <input maxLength={250} value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <button
                  type="button"
                  disabled={disabled || stale || !rollback || !reason.trim()}
                  className="danger-button"
                  onClick={() => setConfirm("undo")}
                >
                  Отменить пакет
                </button>
              </div>
            </details>
          )}
          {stale && (
            <div className="notice">
              Журнал обновился.{" "}
              <button type="button" className="secondary" onClick={clearDecisions}>
                Повторить сверку
              </button>
            </div>
          )}
        </div>
        {(!!parsed.length || error || busy) && (
          <div className="pay-import-result" role="status">
            {busy ? (
              "Выполняем операцию…"
            ) : error ? (
              <div className="notice error" role="alert">
                {error}
              </div>
            ) : (
              summary
            )}
          </div>
        )}
        <footer className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            Закрыть
          </button>
          {!isSummary && (
            <button
              type="button"
              className="primary"
              disabled={!fresh.length || disabled || stale}
              onClick={() => setConfirm("save")}
            >
              Записать операции ({fresh.length})
            </button>
          )}
        </footer>
      </Dialog>
      {confirm && (
        <ConfirmDialog
          title={confirm === "save" ? "Записать поступления?" : "Отменить загрузку?"}
          message={
            confirm === "save"
              ? summary + ". Запишем только отмеченные строки. Перед записью создадим резервную копию."
              : "Операции пакета " +
                rollback +
                " будут исключены из расчётов. Журнал и исходный файл сохранятся. Перед отменой создадим резервную копию."
          }
          onConfirm={submit}
          confirmLabel={confirm === "save" ? "Записать" : "Отменить пакет"}
          onClose={() => setConfirm(null)}
        />
      )}
    </>
  );
}
