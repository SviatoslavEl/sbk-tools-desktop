import type { ContractData } from "./types";
import {
  amountNames,
  basisCents,
  canDiscloseContract,
  dateNames,
  taxNames,
  unitNames,
  type Entry,
  type AmountBasis,
} from "./evidence";
import { calculateSelection, type SelectionRules } from "./selectionResult";
import { contractAmountText, currencyLabel } from "./contractAmount";
import type { ContractReportData, StoredRecord } from "../../lib/storage";
import type { ContractSelectionCriteria } from "./selection";

type ReportRules = SelectionRules & Partial<ContractSelectionCriteria>;
const date = (v?: string) => (v ? v.split("-").reverse().join(".") : "—");
const fixed = (n: number) => contractAmountText(n).replace(/\u202F/g, " ");
export const quoteText = (c: ContractData) => {
  if (c.currency === "RUB" || !c.currency) return "";
  const quote =
    c.fxDirection === "unitPerRub"
      ? c.currency + " за " + (c.fxUnits ?? 1) + " RUB"
      : "RUB за " + (c.fxUnits ?? 1) + " " + c.currency;
  return (c.fxRate ?? "—") + " " + quote + " · " + date(c.fxDate) + " · " + (c.fxSource || "—");
};

/** Descriptive row for internal reading. Only buildSelectionReport authorises external rows. */
export function contractReportRow(
  item: ContractData,
  basis: AmountBasis = "full",
): ContractReportData["rows"][number] {
  const raw = basisCents(item, basis);
  const amountValue = raw === null ? null : raw / 100;
  return {
    legalEntity: item.performingLegalEntity,
    number: item.number,
    date: date(item.date),
    customer: item.customer,
    subject: item.subject,
    amount: amountValue === null ? "—" : fixed(amountValue) + " " + currencyLabel(item.currency),
    amountValue,
    period:
      !item.startDate && !item.endDate ? "Не указан" : date(item.startDate) + " — " + date(item.endDate),
    disclosureStatus: item.disclosureAllowed ? "Разрешено раскрывать" : "Запрещено раскрывать",
  };
}

export function selectionSummary(r: ReportRules) {
  return [
    "Единица — " + unitNames[r.unit],
    "Основание — " + amountNames[r.amountBasis ?? "full"],
    "База — " + (r.taxBase ? taxNames[r.taxBase] : "только сопоставимые цены"),
    r.legalEntity && "Исполнитель — " + r.legalEntity,
    r.keywords && "Поиск — " + r.keywords,
    r.industry,
    r.serviceType,
    r.contractRole,
    r.stage,
    r.completedOnly && "Только выполненные",
    r.requireAssignment && "ТЗ",
    r.requirePayment && "Оплата",
    r.requireReview && "Отзыв",
    r.disclosureOnly && "Разрешено раскрытие",
    r.byRow ? "Порог на работу" : "Порог на единицу",
    (r.strict ? "> " : "≥ ") + fixed(r.minAmount ?? 0) + " ₽",
    r.maxAmount ? (r.strictMax ? "< " : "≤ ") + fixed(r.maxAmount) + " ₽" : "",
    "Количество от " + (r.requiredCount || 1),
    "Сумма " + (r.strictTotal ? "> " : "≥ ") + fixed(r.totalThreshold ?? 0) + " ₽",
    (r.endDateFrom || r.endDateTo) &&
      [dateNames[r.dateBasis ?? "endDate"], date(r.endDateFrom), date(r.endDateTo)].join(" — "),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function checkedRecords(
  before: StoredRecord<ContractData>[],
  current: StoredRecord<ContractData>[],
  ids: string[],
  allowPartial = false,
) {
  const fresh = new Map(current.filter((row) => !row.archived).map((row) => [row.id, row]));
  const shown = new Map(before.map((row) => [row.id, row]));
  if (!ids.length || ids.length !== new Set(ids).size) throw Error("Отметьте договоры для выгрузки.");
  return ids.map((id) => {
    const row = fresh.get(id),
      old = shown.get(id);
    if (
      !row ||
      !old ||
      row.updatedAt !== old.updatedAt ||
      JSON.stringify(row.payload) !== JSON.stringify(old.payload)
    )
      throw Error("Договор, его документы или разрешения изменились. Обновите список и повторите выбор.");
    const c = row.payload;
    const any = [c.discloseCustomer, c.discloseSubject, c.discloseAmount, c.discloseNumber].includes(true);
    if (c.disclosureAllowed !== true || !any || (!allowPartial && !canDiscloseContract(c)))
      throw Error("Для передачи не хватает разрешения на раскрытие.");
    return row;
  });
}

export function buildSelectionReport(records: readonly Entry[], options: ReportRules, universe = records) {
  if (records.some((x) => !canDiscloseContract(x.payload)))
    throw Error("Передача реквизитов одного из договоров запрещена.");
  const result = calculateSelection(records, options, universe);
  const summary = selectionSummary(options);
  const title = options.procurementTitle?.trim() || "Подбор договоров";
  const total =
    "К зачёту " +
    fixed(result.total) +
    " ₽ · единиц " +
    result.count +
    " · " +
    (result.meets ? "пороги выполнены" : "пороги не выполнены");
  const criteria = [
    summary,
    result.needsTaxReview && "Несопоставимые цены исключены. Нужна сверка НДС",
    total,
  ]
    .filter(Boolean)
    .join(" · ");
  const lines = records
    .filter((row) => result.byRecord.has(row.id))
    .map((row) => {
      const c = row.payload,
        credited = result.byRecord.get(row.id)! / 100;
      const original = contractReportRow(c, options.amountBasis);
      const quote = quoteText(c),
        label = [original.amount, quote, "зачтено " + fixed(credited) + " ₽"].filter(Boolean).join(" · ");
      const detail = [
        original.number,
        c.assignmentId && "ТЗ " + c.assignmentId,
        c.milestoneId && "этап " + c.milestoneId,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        ...original,
        number: detail,
        amount: label,
        amountValue: credited,
        raw: original.amountValue,
        currency: c.currency,
        quote,
        tax: c.taxBase ? taxNames[c.taxBase] : "",
      };
    });
  const data: ContractReportData = { title, criteria, rows: lines };
  const sheet = {
    sheetName: "Подбор договоров",
    rows: [
      [
        "Закупка",
        "Критерии",
        "Юрлицо-исполнитель",
        "Номер",
        "Дата",
        "Заказчик",
        "Предмет",
        "Исходная стоимость",
        "Валюта",
        "Курс, дата и источник",
        "База НДС",
        "Зачтённая сумма, RUB",
        "Период",
        "Конфиденциальность",
      ],
      ...lines.map((row) => [
        title,
        summary,
        row.legalEntity,
        row.number,
        row.date,
        row.customer,
        row.subject,
        row.raw === null ? "" : String(row.raw),
        row.currency || "",
        row.quote,
        row.tax,
        String(row.amountValue),
        row.period,
        row.disclosureStatus,
      ]),
      [title, criteria, "Итого", "", "", "", "", "", "", "", "", String(result.total), "", ""],
    ],
  };
  return { data, sheet, result };
}
