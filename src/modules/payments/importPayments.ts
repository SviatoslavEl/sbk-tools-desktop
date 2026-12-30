import { parseCsv } from "../../lib/csv";
import { dateText } from "../../lib/calendarDate";
import { normalizeCompanyName } from "../contracts/companies";
import { isDate } from "./calendar";
import { calculatePayments } from "./engine";
import { openingDateIssue } from "./invariants";
import { formatMoney, parseMoney } from "./money";
import type { Change, ContractResult, Ledger, Operation, Snapshot } from "./types";

export type Sheet = { sheetName: string; rows: string[][] };
export type StatementMode = "receipts" | "balances";
export const columns = {
  date: [
    "Дата",
    "Дата платежа",
    "Дата операции",
    "Дата документа",
    "Дата поступления",
    "Дата среза",
    "На дату",
    "Период",
  ],
  amount: [
    "Сумма",
    "Поступило",
    "Сумма поступления",
    "Сумма платежа",
    "Сумма документа",
    "Кредит",
    "Оплачено на дату",
    "Оплачено",
    "Сальдо",
  ],
  currency: ["Валюта", "Код валюты", "Вал."],
  payer: ["Плательщик", "Плательщик наименование", "Контрагент", "Заказчик", "Отправитель"],
  payerInn: ["ИНН", "ИНН плательщика", "Плательщик ИНН", "ИНН контрагента", "ИНН заказчика"],
  recipient: ["Получатель", "Наша организация", "Организация", "Получатель наименование", "Исполнитель", "Наше юрлицо"],
  number: [
    "Номер документа",
    "Номер",
    "Документ",
    "Номер платежа",
    "Платежное поручение",
    "№ платежного поручения",
    "№ документа",
    "№ п/п",
  ],
  contractId: ["ID договора", "Договор ID", "Код договора", "Идентификатор договора"],
  contract: ["Номер договора", "Договор", "№ договора", "Договор №", "Номер контракта"],
  contractDate: ["Дата договора", "Дата заключения", "Дата контракта"],
  assignment: ["ТЗ", "Номер ТЗ", "№ ТЗ", "Задание"],
  invoice: ["Счёт", "Номер счета", "№ счета", "Счет на оплату", "УПД"],
  purpose: ["Назначение", "Назначение платежа", "Содержание", "Комментарий"],
  externalId: ["Внешний ID", "ID", "Код операции", "ID платежа", "Идентификатор операции", "УИД", "GUID"],
  account: ["Расчётный счёт", "Счёт получателя", "Номер расчетного счета", "Банковский счет", "р/с"],
};
export type Field = keyof typeof columns;
export const fields = Object.keys(columns) as Field[];
export type Mapping = Partial<Record<Field, number>>;
const norm = (s: string) => s.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/\s+/gu, " ").trim();
const header = (s: string) => norm(s).replace(/[.\s/:_\-]/gu, "");
const ref = (s: string) => norm(s).replace(/^№\s*/u, "");
const titles = new Map(fields.flatMap((field) => columns[field].map((t) => [header(t), field] as const)));

export function readStatement(bytes: ArrayBuffer, xlsx: boolean): Sheet[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (xlsx) throw Error("Не удалось прочитать листы Excel.");
    text = new TextDecoder("windows-1251").decode(bytes);
  }
  if (xlsx) return JSON.parse(text);
  if (text.includes("\u0000") || text.split('"').length % 2 === 0)
    throw Error("Проверьте кодировку и кавычки в CSV. Поддерживаются UTF-8 и Windows-1251.");
  // A report title before the header may have no delimiter. Identify comma files explicitly.
  const lines = text.split(/\r?\n/, 30);
  const index = lines.findIndex((line) => /[;,]/.test(line));
  const rows = parseCsv((index > 0 ? lines[index] + "\n" : "") + text);
  if (index > 0) rows.shift();
  if (rows.length > 100_000 || rows.some((row) => row.length > 256))
    throw Error("Разделите выписку на файлы до 100 000 строк и 256 столбцов.");
  return rows.length ? [{ sheetName: "Выписка", rows }] : [];
}

export function headerMapping(row: string[]) {
  const mapping: Mapping = {};
  row.forEach((v, i) => {
    const field = titles.get(header(v));
    if (field && mapping[field] == null) mapping[field] = i;
  });
  const mode: StatementMode = /^(оплачено|сальдо)/u.test(header(row[mapping.amount ?? -1] ?? ""))
    ? "balances"
    : "receipts";
  return { mapping, mode };
}
export function findHeader(rows: string[][]): number {
  let best = 0,
    score = 0;
  rows.slice(0, 30).forEach((row, i) => {
    const rating = Object.keys(headerMapping(row).mapping).length;
    if (rating > score) {
      best = i;
      score = rating;
    }
  });
  return best;
}
export function statementDate(raw: string): string {
  const date = raw.trim().replace(/(?:T|\s+)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/, "");
  const parts = date.match(/^(\d\d?)[./-](\d\d?)[./-](\d{4})$/);
  const day = parts ? parts[3] + "-" + parts[2].padStart(2, "0") + "-" + parts[1].padStart(2, "0") : date;
  return isDate(day) ? day : "";
}

type Imported = Record<Field, string>;
export interface ImportOptions {
  rows: string[][];
  header: number;
  mapping: Mapping;
  mode: StatementMode;
  source: string;
  account: string;
  snapshot: Snapshot;
  ledger: Ledger;
  inns: Record<string, string>;
  choices?: Record<number, string>;
  replace?: Set<number>;
  skip?: Set<number>;
}
export type ImportStatus = "Сопоставлено" | "Возможный дубль" | "Несколько вариантов" | "Нет договора" | "Ошибка";
export interface PreviewRow {
  index: number;
  raw: string[];
  parsed: Imported;
  amount: number | null;
  currency: string;
  date: string;
  status: ImportStatus;
  reason: string;
  candidates: ContractResult[];
  contract?: ContractResult;
  operation?: Operation;
  opening?: boolean;
  difference?: number;
  skipped: boolean;
}
const extKey = (op: Operation) => JSON.stringify([norm(op.source || ""), norm(op.account || ""), op.externalId]);
function coreKey(op: Operation) {
  return JSON.stringify([
    op.date,
    op.amount,
    op.currency,
    norm(op.payer),
    norm(op.recipient),
    ref(op.number || ""),
    norm(op.purpose || ""),
  ]);
}
function fallback(op: Operation, contractId: string) {
  return JSON.stringify([coreKey(op), contractId]);
}
function assignedContracts(op: Operation) {
  const ids = new Set(op.allocations.map((part) => part.contractId));
  for (const revision of op.history ?? []) for (const part of revision.allocations) ids.add(part.contractId);
  return ids;
}

// Only historical balances need the raw ledger. Include former assignments so
// that operationsAt can reconstruct the correct split at the requested date.
function historicalJournal(operations: Operation[]) {
  const byContract = new Map<string, Operation[]>();
  const seen = new Set<string>();
  for (const op of operations) {
    // Preserve the engine's first-confirmed-wins rule on legacy duplicate IDs.
    if (seen.has(op.id)) return () => operations;
    seen.add(op.id);
    for (const id of assignedContracts(op)) {
      const group = byContract.get(id);
      if (group) group.push(op);
      else byContract.set(id, [op]);
    }
  }
  return (id: string) => byContract.get(id) ?? [];
}

function duplicateIndex(operations: Operation[]) {
  const ids = new Set<string>();
  const imported = new Map<string, Operation[]>();
  const legacy = new Map<string, Operation[]>();
  const remember = (index: Map<string, Operation[]>, key: string, op: Operation) => {
    const group = index.get(key) ?? [];
    group.push(op);
    index.set(key, group);
  };
  const add = (op: Operation) => {
    if (op.externalId) ids.add(extKey(op));
    // The fingerprint includes the contract in the original statement. Its
    // identity must survive a reassignment or removal of all current shares.
    if (op.fingerprint) {
      remember(imported, op.fingerprint, op);
      return;
    }
    // Older and manual receipts have no source fingerprint. Retain every
    // known contract of a split receipt, including previous assignments.
    for (const id of assignedContracts(op)) remember(legacy, fallback(op, id), op);
  };
  operations.filter((op) => !op.cancelled && !op.refundOf).forEach(add);
  return {
    add,
    check(op: Operation) {
      if (op.externalId && ids.has(extKey(op))) return "В этом источнике и на этом счёте уже есть такой внешний ID.";
      const matches = (prior: Operation) => {
        if (op.externalId && prior.externalId) return false;
        if (op.account && prior.account && norm(op.account) !== norm(prior.account)) return false;
        // A manual receipt does not identify a bank. An older import may
        // still identify its source via the batch or statement account.
        const fromStatement = prior.fingerprint || prior.batchId || prior.externalId || prior.account;
        if (fromStatement && prior.source && op.source && norm(prior.source) !== norm(op.source)) return false;
        return true;
      };
      const same =
        (op.fingerprint && imported.get(op.fingerprint)?.some(matches)) ||
        legacy.get(fallback(op, op.allocations[0].contractId))?.some(matches);
      return same ? "Совпадают реквизиты платежа. Если это отдельная операция, проверьте её номер или внешний ID." : "";
    },
  };
}

function matchingContracts(contracts: ContractResult[], inns: Record<string, string>) {
  const byId = new Map<string, ContractResult>(),
    byNumber = new Map<string, ContractResult[]>();
  for (const c of contracts) {
    if (c.excluded || c.record.archived) continue;
    byId.set(c.id, c);
    const number = ref(c.record.payload.number || "");
    const items = byNumber.get(number) ?? [];
    items.push(c);
    byNumber.set(number, items);
  }
  return (p: Imported): ContractResult[] => {
    const candidates = p.contractId
      ? [byId.get(p.contractId)].filter((c): c is ContractResult => !!c)
      : p.contract
        ? (byNumber.get(ref(p.contract)) ?? [])
        : [];
    return candidates.filter((c) => {
      const d = c.record.payload;
      const inn = inns[d.customerCompanyId || ""] || "";
      const payerMatches =
        p.payer === d.customerCompanyId || normalizeCompanyName(p.payer) === normalizeCompanyName(d.customer);
      return (
        (!p.contract || ref(d.number) === ref(p.contract)) &&
        (!p.contractDate || d.date === statementDate(p.contractDate)) &&
        (!p.recipient ||
          p.recipient === d.performingLegalEntityId ||
          normalizeCompanyName(p.recipient) === normalizeCompanyName(d.performingLegalEntity)) &&
        (!p.payerInn || inn === p.payerInn) &&
        (!p.payer || payerMatches || (!!p.payerInn && inn === p.payerInn)) &&
        (!p.assignment ||
          ref(d.assignmentId || "") === ref(p.assignment) ||
          c.stages.some((s) => ref(s.assignment || "") === ref(p.assignment))) &&
        (!p.invoice || c.documents.some((b) => ["Счёт", "УПД"].includes(b.kind) && ref(b.number) === ref(p.invoice)))
      );
    });
  };
}
function allocationFor(c: ContractResult, p: Imported, amount: number) {
  const invoices = p.invoice
    ? c.documents.filter((b) => ["Счёт", "УПД"].includes(b.kind) && ref(b.number) === ref(p.invoice))
    : [];
  const invoice = invoices.length === 1 ? invoices[0] : undefined;
  const stages = c.stages.filter(
    (s) =>
      (!p.assignment || ref(s.assignment || "") === ref(p.assignment)) &&
      (!invoice?.parts.length || invoice.parts.some((part) => part.stageId === s.id)),
  );
  const stageId = stages.length === 1 ? stages[0].id : undefined;
  const lines = c.lines.filter(
    (l) =>
      (!stageId || l.parts.some((part) => part.stageId === stageId)) &&
      (!invoice?.lineIds?.length || invoice.lineIds.includes(l.id)),
  );
  const line = lines.length === 1 ? lines[0] : undefined;
  return {
    id: "",
    amount,
    contractId: c.id,
    stageId: stageId ?? (line?.parts.length === 1 ? line.parts[0].stageId : undefined),
    lineId: line?.id,
  };
}

type BalanceSummary = Pick<ContractResult, "paid" | "paidKnown" | "receiptsChecked" | "currency" | "reconciliationStatus">;

export function previewStatement(options: ImportOptions): PreviewRow[] {
  const { rows, header, mapping, mode, source, account, ledger, snapshot, inns, choices, replace, skip } = options;
  const match = matchingContracts(snapshot.contracts, inns);
  let duplicates: ReturnType<typeof duplicateIndex> | undefined;
  let journal: ReturnType<typeof historicalJournal> | undefined;
  const balances = new Map<string, number>(),
    summaries = new Map<string, BalanceSummary>();
  const results: PreviewRow[] = [];
  for (let index = header + 1; index < rows.length; index++) {
    const raw = rows[index];
    if (!raw.some((v) => v.trim())) continue;
    const p = Object.fromEntries(fields.map((f) => [f, (raw[mapping[f] ?? -1] || "").trim()])) as Imported;
    const amount = parseMoney(p.amount),
      date = statementDate(p.date);
    const row: PreviewRow = {
      index,
      raw,
      parsed: p,
      amount,
      date,
      currency: "",
      status: "Ошибка",
      reason: "",
      candidates: [],
      skipped: !!skip?.has(index),
    };
    results.push(row);
    p.payerInn = p.payerInn.replace(/\s/g, "");
    const code = p.currency.toUpperCase();
    row.currency = ["₽", "РУБ", "РУБ.", "643", "RUR"].includes(code) ? "RUB" : code;
    if (!date) row.reason = "Нужна корректная дата.";
    else if (amount == null || amount < 0 || (!amount && mode === "receipts"))
      row.reason = "Проверьте сумму. Возврат проводят отдельно со ссылкой на поступление.";
    else if (p.payerInn && !/^\d{10}(?:\d{2})?$/.test(p.payerInn)) row.reason = "В ИНН должно быть 10 или 12 цифр.";
    else if (p.contractDate && !statementDate(p.contractDate)) row.reason = "Проверьте дату договора.";
    else if (date > snapshot.date) row.reason = "Дата позже даты среза.";
    else if (mode === "receipts" && !source.trim()) row.reason = "Укажите источник выписки.";
    else if (!p.contractId && !p.contract) {
      row.status = "Нет договора";
      row.reason = "Нужен ID или номер договора. Одного совпадения суммы или плательщика недостаточно.";
    }
    if (row.reason || amount == null) continue;
    const candidates = match(p);
    row.candidates = candidates;
    if (!candidates.length) {
      row.status = "Нет договора";
      row.reason = "Сверьте реквизиты договора, сторон, ТЗ и счёта.";
      continue;
    }
    const strong = !!p.contractId || !!(p.recipient && (p.payerInn || p.payer) && p.contractDate);
    const c =
      candidates.find((c) => c.id === choices?.[index]) ??
      (strong && candidates.length === 1 ? candidates[0] : undefined);
    if (!c) {
      row.status = candidates.length > 1 ? "Несколько вариантов" : "Нет договора";
      row.reason = "Сверьте реквизиты и выберите договор вручную.";
      continue;
    }
    const d = c.record.payload;
    row.contract = c;
    if (row.currency && row.currency !== c.currency) {
      row.reason = "Валюта не совпадает с договором.";
      continue;
    }
    row.currency = c.currency;
    if (!/^[A-Z]{3}$/.test(c.currency)) {
      row.reason = "Уточните валюту договора.";
      continue;
    }
    const opening = c.plan.legacy;
    const dateIssue = openingDateIssue(c.plan);
    if (dateIssue) {
      row.reason = dateIssue;
      continue;
    }
    if (mode === "balances") {
      let summary: BalanceSummary = c;
      if (date !== snapshot.date) {
        const key = JSON.stringify([c.id, date]);
        if (!summaries.has(key)) {
          journal ??= historicalJournal(ledger.operations);
          const { paid, paidKnown, receiptsChecked, currency, reconciliationStatus } = calculatePayments(
            [c.record], journal(c.id), { date, from: date, to: date },
          ).contracts[0];
          summaries.set(key, { paid, paidKnown, receiptsChecked, currency, reconciliationStatus });
        }
        summary = summaries.get(key)!;
      }
      const { paid, paidKnown, receiptsChecked, currency, reconciliationStatus } = summary;
      if (currency !== row.currency) {
        row.reason = "Проверьте валюту договора на " + dateText(date) + ".";
        continue;
      }
      const known = paidKnown ? "С начала договора " + formatMoney(paid, currency) + ". " : "";
      if (!receiptsChecked) {
        row.reason = known + reconciliationStatus + ". Сначала сверьте поступления на выбранную дату.";
        continue;
      }
      row.status = "Сопоставлено";
      row.difference = amount - paid;
      row.reason =
        known +
        reconciliationStatus +
        (row.difference ? ". Сверить разницу " + formatMoney(row.difference, c.currency) : ". Итоги совпадают.");
      continue;
    }
    const allocation = allocationFor(c, p, amount);
    const op: Operation = {
      id: "",
      amount,
      date,
      currency: c.currency,
      source: source.trim(),
      account: p.account || account.trim(),
      payer: d.customerCompanyId || d.customer,
      recipient: d.performingLegalEntityId || d.performingLegalEntity,
      payerInn: p.payerInn || undefined,
      number: p.number || undefined,
      purpose: p.purpose || undefined,
      externalId: p.externalId || undefined,
      confirmation:
        source.trim() +
        (p.number ? " · № " + p.number : "") +
        " · " +
        date +
        (p.invoice ? " · счёт № " + p.invoice : "") +
        (p.assignment ? " · " + p.assignment : ""),
      allocations: [allocation],
    };
    if (!op.payer || !op.recipient) {
      row.reason = "Заполните стороны в договоре.";
      continue;
    }
    op.fingerprint = JSON.stringify([fallback(op, c.id), ref(p.assignment), ref(p.invoice)]);
    duplicates ??= duplicateIndex(ledger.operations);
    const reason = duplicates.check(op);
    if (reason) {
      row.status = "Возможный дубль";
      row.reason = reason;
      continue;
    }
    if (opening?.paidAmount) {
      if (!isDate(opening.asOf) || opening.asOf > snapshot.date) {
        row.reason = "В старой карточке есть оплата без даты среза. Сначала сверьте сальдо.";
        continue;
      }
      if (date <= opening.asOf) {
        if ((opening.allocations?.length ?? 0) !== c.openingAllocations.length) {
          row.reason = "Сначала проверьте распределение сальдо по действующему графику.";
          continue;
        }
        const left = balances.get(c.id) ?? c.openingUnallocated;
        if (amount > left) {
          row.reason =
            "Сумма больше доступного сальдо " +
            formatMoney(left, c.currency) +
            (opening.allocations?.length ? ". Сначала уменьшите распределение сальдо." : ". Проверьте прежние данные.");
          continue;
        }
        row.opening = true;
        if (!replace?.has(index)) {
          row.reason = "Уже входит в сальдо на " + opening.asOf + "? Подтвердите замену после сверки.";
          continue;
        }
        op.replacesOpening = true;
        if (!row.skipped) balances.set(c.id, left - amount);
      }
    }
    row.operation = op;
    row.status = "Сопоставлено";
    row.reason = allocation.stageId
      ? c.stages.find((s) => s.id === allocation.stageId)?.name || "Этап"
      : "Только договор. Разнесите по этапам после сверки.";
    if (!row.skipped) duplicates.add(op);
  }
  return results;
}

export function importChange(rows: PreviewRow[]): Change {
  const batchId = crypto.randomUUID();
  const operations = rows.flatMap((row) =>
    row.operation && !row.skipped
      ? [
          {
            ...row.operation,
            id: crypto.randomUUID(),
            batchId,
            allocations: row.operation.allocations.map((a) => ({ ...a, id: crypto.randomUUID() })),
          },
        ]
      : [],
  );
  if (!operations.length) throw Error("Нет новых операций для записи.");
  return {
    operations,
    batchId,
    source: "import",
    action: "Импорт поступлений · " + operations[0].source + " · " + operations.length,
  };
}
export function cancelBatch(ledger: Ledger, batchId: string, reason: string): Change {
  const index = ledger.audit.findIndex((a) => a.source === "import" && a.batchId === batchId);
  const ids = new Set(ledger.audit[index]?.ids ?? []);
  const batch = ledger.operations.filter((op) => op.batchId === batchId);
  if (
    !batchId ||
    !batch.length ||
    ids.size !== batch.length ||
    batch.some((op) => !ids.has(op.id) || op.cancelled || !!op.history?.length) ||
    ledger.operations.some((op) => !op.cancelled && op.refundOf && ids.has(op.refundOf)) ||
    ledger.audit.slice(index + 1).some((a) => a.ids?.some((id) => ids.has(id)))
  ) {
    throw Error(
      "После загрузки пакет изменён, уже отменён или содержит связанные возвраты. Проверьте операции по отдельности.",
    );
  }
  if (!reason.trim()) throw Error("Укажите причину отмены.");
  return {
    operations: batch.map((op) => ({ ...op, cancelled: true })),
    source: "import-undo",
    batchId,
    action: "Отмена импорта · " + reason.trim(),
  };
}
