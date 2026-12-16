import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { chooseDirectory, chooseOpenPath } from "../../lib/files";
import type { VatRate } from "../calculator/types";
import { money } from "./documents";
import type { RebidStep } from "./domain";
import { useSubmissionJob } from "./useSubmissionJob";

const fields = [
  { key: "price", label: "Ячейка ввода цены", optional: false },
  { key: "rate", label: "Ячейка ввода ставки НДС", optional: true },
  { key: "total", label: "Ячейка проверки итога с НДС", optional: false },
  { key: "vat", label: "Ячейка проверки суммы НДС", optional: true },
] as const;
type Field = typeof fields[number]["key"];
type Cell = { sheet: string; address: string };
type Mapping = Partial<Record<Field, Cell>> & { netPrice?: boolean; rateAsNumber?: boolean };
type Sheet = { name: string; previewLimited: boolean; cells: { address: string; text: string; formula: boolean }[] };
type Workbook = { sha256: string; sheets: Sheet[] };
type WorkbookOutput = { outputPaths: string[]; publicationError?: string };

const addressPattern = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/u;
const fileName = (path: string) => path.split(/[\\/]/u).pop() ?? path;

function restoreMapping(book: Workbook): Mapping {
  try {
    const value = JSON.parse(localStorage.getItem(`sbk.procurement.rebid.xlsx.${book.sha256}`) || "{}") as Mapping;
    const mapped = fields.flatMap(({ key }) => {
      const cell = value[key];
      return cell && book.sheets.some(({ name }) => name === cell.sheet) && addressPattern.test(cell.address) ? [[key, cell]] : [];
    });
    return { ...Object.fromEntries(mapped), netPrice: value.netPrice === true, rateAsNumber: value.rateAsNumber === true };
  } catch { return {}; }
}

function columnName(number: number): string {
  let label = "";
  while (number > 0) {
    number--;
    label = String.fromCharCode(65 + number % 26) + label;
    number = Math.floor(number / 26);
  }
  return label;
}

export function RebidWorkbookDialog({ steps, vatRate, onClose }: {
  steps: readonly RebidStep[]; vatRate: VatRate; onClose: () => void;
}) {
  const [source, setSource] = useState("");
  const [book, setBook] = useState<Workbook>();
  const [sheetIndex, setSheetIndex] = useState(0);
  const [rowStart, setRowStart] = useState(1);
  const [columnStart, setColumnStart] = useState(1);
  const [field, setField] = useState<Field>("price");
  const [mapping, setMapping] = useState<Mapping>({});
  const [selected, setSelected] = useState(steps.map(({ number }) => number));
  const [confirmLoss, setConfirmLoss] = useState(false);
  const [output, setOutput] = useState<WorkbookOutput>();
  const job = useSubmissionJob();
  const picker = useRef(false);
  const sheet = book?.sheets[sheetIndex];
  const picked = steps.filter(({ number }) => selected.includes(number));
  const hasLoss = picked.some(({ loss }) => loss);
  const ready = Boolean(book && fields.every(({ key, optional }) => {
    const value = mapping[key];
    return !value && optional || value && addressPattern.test(value.address) && book.sheets.some(({ name }) => name === value.sheet);
  }) && picked.length && (!hasLoss || confirmLoss));
  const columns = Array.from({ length: Math.min(8, 16_385 - columnStart) }, (_, index) => columnName(columnStart + index));
  const rows = Array.from({ length: Math.min(12, 1_048_577 - rowStart) }, (_, index) => rowStart + index);
  const sample = new Map(sheet?.cells.map((cell) => [cell.address, cell]));
  const updateCell = (key: Field, cell?: Cell) => setMapping((current) => ({ ...current, [key]: cell }));
  const chooseTemplate = async () => {
    if (picker.current || job.busy) return;
    picker.current = true;
    try {
      const path = await chooseOpenPath("Форма заказчика XLSX", ["xlsx"]);
      if (!path) return;
      const next = await job.run<Workbook>("Чтение формы заказчика", "inspectRebidWorkbook", { inputPath: path });
      if (!next) return;
      setSource(path);
      setBook(next);
      setSheetIndex(0);
      setRowStart(1);
      setColumnStart(1);
      setMapping(restoreMapping(next));
      setOutput(undefined);
    } catch (reason) { job.setError(String(reason)); }
    finally { picker.current = false; }
  };
  const generate = async () => {
    if (!book || !ready || picker.current || job.busy) return;
    picker.current = true;
    try {
      const outputDirectory = await chooseDirectory("Папка для заполненных книг XLSX");
      if (!outputDirectory) return;
      setOutput(undefined);
      const result = await job.run<WorkbookOutput>("КП в форме заказчика", "generateRebidWorkbooks", {
        inputPath: source, sha256: book.sha256, mapping, vatRate, outputDirectory,
        steps: picked.map(({ number, price }) => ({ number, priceMinor: Math.round(price * 100) })),
      });
      if (!result) return;
      setOutput(result);
      if (result.publicationError) job.setError(result.publicationError);
      try { localStorage.setItem(`sbk.procurement.rebid.xlsx.${book.sha256}`, JSON.stringify(mapping)); }
      catch { /* The verified files are already saved. */ }
    } catch (reason) { job.setError(String(reason)); }
    finally { picker.current = false; }
  };
  return <Dialog title="КП в форме заказчика" description="По одной книге Excel на выбранный шаг переторжки" width="1050px" closeDisabled={job.busy} onClose={onClose}>
    <div className="dialog-body module-stack" aria-busy={job.busy}>
      <div className="button-row">
        <button type="button" className="secondary" disabled={job.busy} onClick={() => void chooseTemplate()}>{book ? "Выбрать другую форму" : "Открыть форму XLSX"}</button>
        {book && <span>{fileName(source)}</span>}
      </div>
      {sheet && <fieldset className="procurement-fields module-stack" disabled={job.busy}>
        <div className="form-grid">
          <label>В ячейку цены записывать<select value={mapping.netPrice ? "net" : "gross"} onChange={(event) => setMapping({ ...mapping, netPrice: event.target.value === "net" })}>
            <option value="gross">Цену с НДС</option><option value="net">Цену без НДС</option>
          </select></label>
          {mapping.rate && <label>Формат ставки НДС<select value={mapping.rateAsNumber ? "number" : "fraction"} onChange={(event) => setMapping({ ...mapping, rateAsNumber: event.target.value === "number" })}>
            <option value="fraction">Процентная ячейка (22%)</option><option value="number">Число (22)</option>
          </select></label>}
        </div>
        <div className="rebid-mapping-list">
          {fields.map(({ key, label, optional }) => <div className="rebid-mapping-row" key={key}>
            <label className="checkbox-row"><input type="radio" name="rebid-mapping" checked={field === key} onChange={() => setField(key)} />{label}{optional ? " (при наличии)" : ""}</label>
            <select aria-label={`${label} — лист`} value={mapping[key]?.sheet ?? sheet.name}
              onChange={(event) => updateCell(key, { sheet: event.target.value, address: mapping[key]?.address ?? "" })}>
              {book.sheets.map(({ name }) => <option key={name}>{name}</option>)}
            </select>
            <input aria-label={`${label} — адрес`} placeholder="A1" maxLength={10} value={mapping[key]?.address ?? ""}
              onChange={(event) => updateCell(key, { sheet: mapping[key]?.sheet ?? sheet.name, address: event.target.value.trim().toUpperCase() })} />
            {optional && <button type="button" className="secondary small" disabled={!mapping[key]} aria-label={`Очистить: ${label}`} onClick={() => updateCell(key)}>Очистить</button>}
          </div>)}
        </div>
        <p className="help-text">Выберите назначение, затем нажмите ячейку в таблице. Адрес также можно ввести вручную. Значок ƒ отмечает формулу.</p>
        <div className="form-grid">
          <label>Лист для просмотра<select value={sheetIndex} onChange={(event) => { setSheetIndex(Number(event.target.value)); setRowStart(1); setColumnStart(1); }}>
            {book.sheets.map(({ name }, index) => <option key={name} value={index}>{name}</option>)}
          </select></label>
          <label>Первая строка<GroupedNumberInput min={1} max={1_048_576} value={rowStart} onValueChange={(numberText) => setRowStart(Math.max(1, Math.min(1_048_576, Math.trunc(Number(numberText)) || 1)))} /></label>
          <label>Номер первой колонки<GroupedNumberInput min={1} max={16_384} value={columnStart} onValueChange={(numberText) => setColumnStart(Math.max(1, Math.min(16_384, Math.trunc(Number(numberText)) || 1)))} /></label>
        </div>
        {sheet.previewLimited && <p className="help-text">Отображается часть заполненных ячеек. Для остальных укажите адрес вручную.</p>}
        <div className="table-scroll rebid-sheet" tabIndex={0} aria-label={`Лист ${sheet.name}`}>
          <table><thead><tr><th aria-label="Строка">№</th>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
            <tbody>{rows.map((row) => <tr key={row}><th scope="row">{row}</th>{columns.map((column) => {
              const address = column + row;
              const cell = sample.get(address);
              const assigned = fields.filter(({ key }) => mapping[key]?.sheet === sheet.name && mapping[key]?.address === address);
              return <td key={address}><button type="button" className={assigned.length ? "active" : ""} aria-label={`${address}${cell?.text ? ` · ${cell.text}` : ""}`} aria-pressed={assigned.some(({ key }) => key === field)}
                title={assigned.map(({ label }) => label).join(", ") || cell?.text || address} onClick={() => updateCell(field, { sheet: sheet.name, address })}>
                {cell?.formula ? "ƒ " : ""}{cell?.text || (cell?.formula ? "" : " ")}
              </button></td>;
            })}</tr>)}</tbody>
          </table>
        </div>
        <fieldset className="procurement-fields module-stack">
          <legend>Шаги · ставка НДС {vatRate}%</legend>
          <div className="rebid-workbook-steps">{steps.map(({ number, price, loss }) => <label className="checkbox-row" key={number}><input type="checkbox" checked={selected.includes(number)} onChange={(event) => {
            setSelected((current) => event.target.checked ? [...current, number] : current.filter((value) => value !== number));
            setConfirmLoss(false);
          }} />Шаг {number} · {money(price, 2)}{loss ? " · убыток" : ""}</label>)}</div>
          {hasLoss && <label className="checkbox-row"><input type="checkbox" checked={confirmLoss} onChange={(event) => setConfirmLoss(event.target.checked)} />Подтверждаю выпуск КП для выбранных убыточных шагов</label>}
        </fieldset>
      </fieldset>}
      {job.busy && <p role="status">{job.progress?.stage ?? "Открываем документ…"}{job.progress?.totalPages ? ` · ${job.progress.currentPage} из ${job.progress.totalPages}` : ""}</p>}
      {job.error && <p className="notice error" role="alert">{job.error}</p>}
      {output && <div className={`notice ${output.publicationError ? "warning" : "success"}`} role="status">
        <strong>Сохранено файлов: {output.outputPaths.length}</strong>
        <ul className="plain-list">{output.outputPaths.map((path) => <li key={path}>{path}</li>)}</ul>
      </div>}
    </div>
    <footer className="dialog-actions">
      <button type="button" className="secondary" disabled={job.busy} onClick={onClose}>Закрыть</button>
      <button type="button" className="primary" disabled={!ready || job.busy} onClick={() => void generate()}>Выбрать папку и выпустить Excel</button>
    </footer>
  </Dialog>;
}
