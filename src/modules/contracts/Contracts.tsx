import { confirmAction } from "../../lib/confirmAction";
import { refreshRestoredRegistry, useRegistryHistory } from "./useRegistryHistory";
import { useDrawerError } from "../../hooks/useDrawerError";
import { selectableCell } from "../../components/selectableCell";
import { RegistryIcon } from "../contracts/RegistryIcon";
import {todayIso} from "../payments/calendar";
import {formatMoney,parseMoney} from "../payments/money";
import {currentContracts,useCurrentContracts} from "../payments/current";
import type {Ledger} from "../payments/types";
import {linkedDocuments,newContractSeed,paymentFieldLocked,preservePaymentFields} from "./paymentGuard";
import {checkedPaymentExport} from "./paymentExport";
import { AmountSummary, EvidenceBadge, EvidenceFields, DocumentEvidenceFields, ExperienceFilters, initialFilters, matchEvidenceFilters } from "./ExperienceControls";
import { SourceReconciliation } from "./SourceReconciliation";
import { canDiscloseContract, canDiscloseDocument, contractEvidence, type ExperienceUnit, dateNames, taxNames } from "./evidence";
import {groupExperience,calculateSelection} from "./selectionResult";
import {buildSelectionReport} from "./selectionReport";
export { contractReportRow } from "./selectionReport";
import { matchTerms } from "../search/terms";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { openDocumentPath as openPath } from "../../lib/networkDiagnostics";
import { ConfirmDialog, Dialog } from "../../components/Dialog";
import { CollapsibleEditorBlock } from "../../components/CollapsibleEditorBlock";
import { DrawerBackdrop } from "../../components/DrawerBackdrop";
import { SortableHeader } from "../../components/SortableHeader";
import { useRecords } from "../../hooks/useRecords";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import { useViewState } from "../../hooks/useViewState";
import { parseCsv } from "../../lib/csv";
import { chooseOpenPath, chooseSavePath } from "../../lib/files";
import { compareSortValues, toggleSort, type SortDirection } from "../../lib/tableSort";
import { actsStatusTone, contractStageTone, paymentStatusTone } from "../../lib/statusTone";
import { VersionHistory } from "../../components/VersionHistory";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import {
  copyAttachment,
  createRegistryArchive,
  discardStagedAttachments,
  getWorkspaceInfo,
  readContractWorkspace,
  readDocxTable,
  readTextFile,
  readXlsx,
  writeContractOutput,
  type StoredRecord,
} from "../../lib/storage";
import {
  applyImportReviewOverrides,
  buildImportReviewOverride,
  currentImportReviewIndex,
  importProblemRows,
  missingImportFields,
  nextImportProblemIndex,
  replaceImportReviewRow,
  type ImportReviewOverride,
  type ImportRequiredField,
} from "../../lib/importReview";
import {
  actsStatuses,
  contractStages,
  emptyContract,
  emptyContractDocument,
  paymentStatuses,
  contractContactSummary,
  type ContractData,
  type ContractDocument,
} from "./types";
import { contractBalance, contractChecks, effectiveAmount } from "./validation";
import { compareContractAmount, amountSearchText, matchContract, type ContractSelectionCriteria } from "./selection";
import { CompanyNameField, useCompanyDirectory } from "./CompanyDirectory";
import { contractCompanySelectionErrors, normalizeCompanyName, resolveCompanyReference, companyChoiceLabel, type CompanyCard } from "./companies";
import { ContractReadCard } from "./RegistryReadCard";
import { contractImportKey, contractUpdateLookup, type ContractImportUpdate } from "./importUpdates";
import { contractAmountText, currencyLabel, parseContractCurrency } from "./contractAmount";
import { contractImportIssues, importAmount, importDate, importPeriodDate, importQuote } from "./import";
import { useRegistryColumnWidths } from "./RegistryColumnWidths";
import { RegistryTableView, useRegistryColumns, type RegistryColumn } from "./RegistryTableView";
import { RegistryExportMenu } from "./RegistryExportMenu";
import { RegistryCellText, RegistryScrollHint } from "./RegistryOverviewCells";
import { SaveBidSelection } from "./SaveBidSelection";
import { ContractSelectionDocuments } from "./ContractSelectionDocuments";
import { contractSelectionArchivePlan, contractSelectionDocumentGroups, pruneContractDocumentSelection } from "./selectionDocuments";
import "./registry.css";
import type { IntelligenceHandoff } from "../intelligence/workbenchTypes";

const date = (value: string) =>
  value ? new Date(`${value}T00:00:00`).toLocaleDateString("ru-RU") : "—";
type ContractSortKey = "number" | "performer" | "customer" | "subject" | "amount" | "period" | "stage" | "payment" | "acts" | "importantDate" | "responsible";
const registryColumns: (RegistryColumn & { key: ContractSortKey; width: number; heading?: string })[] = [
  { key: "number", label: "Номер и дата", compact: true, width: 125 },
  { key: "performer", label: "Юрлицо", heading: "Юрлицо-исполнитель", compact: false, width: 165 },
  { key: "customer", label: "Заказчик", compact: true, width: 103 },
  { key: "subject", label: "Предмет", compact: false, width: 220 },
  { key: "amount", label: "Сумма", compact: true, width: 103 },
  { key: "period", label: "Период", compact: false, width: 180 },
  { key: "stage", label: "Стадия", compact: true, width: 101 },
  { key: "payment", label: "Оплата", compact: false, width: 184 },
  { key: "acts", label: "Акты", compact: false, width: 120 },
  { key: "importantDate", label: "Важная дата", compact: false, width: 128 },
  { key: "responsible", label: "Ответственный", compact: false, width: 150 },
];
const importFields = [
  [
    "performingLegalEntity",
    "Юрлицо-исполнитель *",
    ["юрлицо-исполнитель", "юрлицо", "юридическое лицо"],
  ],
  ["number", "Номер *", ["номер", "№", "договор", "№ договора"]],
  ["date", "Дата", ["дата"]],
  ["customer", "Заказчик *", ["заказчик", "название организации"]],
  ["subject", "Предмет *", ["предмет", "описание договора"]],
  ["amount", "Сумма", ["сумма", "стоимость договора, руб", "сумма, руб", "сумма, ₽", "сумма, rub", "сумма, byn"]],
  ["currency","Валюта",["валюта","валюта договора","код валюты"]],
  ["fxRate","Курс в рублях",["курс в рублях","курс, руб","рублей за единицу"]],
  ["fxUnits","Единиц валюты",["единиц валюты","номинал курса"]],
  ["fxDate","Дата курса",["дата курса"]],
  ["fxSource","Источник курса",["источник курса"]],
  ["period", "Сроки выполнения", ["сроки выполнения", "период"]],
  ["start", "Начало", ["начало"]],
  ["end", "Окончание", ["окончание"]],
  ["industry", "Отрасль", ["отрасль"]],
  ["serviceType", "Вид услуги", ["вид услуги", "услуга"]],
  ["standards", "Стандарты", ["стандарты"]],
  ["workScope", "Состав работ", ["состав работ"]],
  ["contractRole", "Роль в договоре", ["роль в договоре"]],
  [
    "ourShare",
    "Стоимость нашей части",
    ["стоимость нашей части", "наша часть"],
  ],
  ["stage", "Стадия", ["стадия"]],
  ["payment", "Оплата", ["оплата"]],
  ["acts", "Акты", ["акты"]],
  ["paid", "Оплачено", ["оплачено"]],
  ["paymentPlanned", "Плановая дата оплаты", ["плановая дата оплаты"]],
  ["paymentActual", "Фактическая дата оплаты", ["фактическая дата оплаты"]],
  ["important", "Важная дата", ["важная дата"]],
  ["responsible", "Ответственный", ["ответственный"]],
  ["contact", "Контакт", ["контакт"]],
  ["contactName", "Контактное лицо", ["контактное лицо", "фио контакта"]],
  ["contactPosition", "Должность контакта", ["должность контакта"]],
  ["contactPhone", "Телефон контакта", ["телефон контакта"]],
  ["contactEmail", "Email контакта", ["email контакта", "e-mail контакта"]],
  ["review", "Отзыв", ["отзыв"]],
  [
    "disclosure",
    "Раскрытие разрешено",
    ["раскрытие разрешено", "можно раскрывать"],
  ],
  ["discloseCustomer", "Раскрывать заказчика", ["раскрывать заказчика"]],
  ["discloseNumber", "Раскрывать номер", ["раскрывать номер"]],
  ["discloseSubject", "Раскрывать предмет", ["раскрывать предмет"]],
  [
    "discloseAmount",
    "Раскрывать стоимость",
    ["раскрывать стоимость", "раскрывать сумму"],
  ],
  ["notes", "Примечания", ["примечания"]],
] as const;
type ImportField = (typeof importFields)[number][0];
type CurrencyColumn="currency"|"fxRate"|"fxUnits"|"fxDate"|"fxSource";
type ImportMapping=Record<Exclude<ImportField,CurrencyColumn>,number> & Partial<Record<CurrencyColumn,number>>;

const hasContractData = (row: string[]) => row.some(cell => Boolean(cell?.trim()));
const importStatuses = [
  ["stage", "stage", contractStages, "Неизвестная стадия"],
  ["payment", "paymentStatus", paymentStatuses, "Неизвестный статус оплаты"],
  ["acts", "actsStatus", actsStatuses, "Неизвестный статус актов"],
] as const;
type ImportStatus = (typeof importStatuses)[number][1];
type StatusCorrections = Partial<Pick<ContractData, ImportStatus>>;

function importColumnKeys(field: ImportField): (keyof ContractData)[] {
  switch (field) {
    case "performingLegalEntity": return ["performingLegalEntity", "performingLegalEntityId"];
    case "customer": return ["customer", "customerCompanyId"];
    case "period": return ["startDate", "endDate"];
    case "start": return ["startDate"];
    case "end": return ["endDate"];
    case "ourShare": return ["ourShareAmount"];
    case "payment": return ["paymentStatus"];
    case "acts": return ["actsStatus"];
    case "paid": return ["paidAmount"];
    case "paymentPlanned": return ["paymentPlannedDate"];
    case "paymentActual": return ["paymentActualDate"];
    case "important": return ["nextImportantDate"];
    case "review": return ["reviewAvailable"];
    case "disclosure": return ["disclosureAllowed"];
    default: return [field];
  }
}

function invalidImportStatuses(row: string[], mapping: ImportMapping, corrections?: StatusCorrections) {
  return importStatuses.flatMap(([field, key, options, message]) => {
    const raw = row[mapping[field]]?.trim();
    if (!raw || options.includes((corrections?.[key] ?? raw) as never)) return [];
    return [{ key, message: message + " «" + raw + "»" }];
  });
}

const requiredContractImportFields: ImportRequiredField<ContractData>[] = [
  {
    key: "performingLegalEntity",
    label: "Юрлицо-исполнитель",
    missing: (item) => !item.performingLegalEntity.trim(),
  },
  {
    key: "number",
    label: "Номер договора",
    missing: (item) => !item.number.trim(),
  },
  {
    key: "customer",
    label: "Заказчик",
    missing: (item) => !item.customer.trim(),
  },
  {
    key: "subject",
    label: "Предмет договора",
    missing: (item) => !item.subject.trim(),
  },
];

export function normalizeContractData(payload: ContractData): ContractData {
  const legacyPermission = Boolean(payload.disclosureAllowed);
  const partial = payload as Partial<ContractData>;
  return {
    ...emptyContract(),
    ...payload,
    currency: payload.currency??"",
    standards: payload.standards || [],
    documents: payload.documents || [],
    discloseCustomer: partial.discloseCustomer ?? legacyPermission,
    discloseNumber: partial.discloseNumber ?? legacyPermission,
    discloseSubject: partial.discloseSubject ?? legacyPermission,
    discloseAmount: partial.discloseAmount ?? legacyPermission,
    contactName: partial.contactName || "",
    contactPosition: partial.contactPosition || "",
    contactPhone: partial.contactPhone || "",
    contactEmail: partial.contactEmail || "",
  };
}

export function mapContracts(
  rows: string[][],
  mapping: ImportMapping,
  defaultLegalEntity = "",
  defaultLegalEntityId = "",
  headers: string[] = [],
  mode: "add" | "update" = "add",
): ContractData[] {
  const value = (row: string[], key: ImportField) =>
    (mapping[key] ?? -1) >= 0 ? (row[mapping[key]!] || "").trim() : "";
  const amountHeader = headers[mapping.amount] || "";
  const specifiedCurrency = parseContractCurrency(amountHeader, "");
  let previousCustomer = "";
  let previousContractNumber = "";
  return rows
    .filter(hasContractData)
    .map((row) => {
      const period = value(row, "period");
      const [periodStart = "", periodEnd = ""] = period
        .split("/")
        .map((part) => part.trim());
      const rawAmount = value(row, "amount");
      const directCustomer = value(row, "customer");
      const directNumber = value(row, "number");
      if (directCustomer) {
        previousCustomer = directCustomer;
        previousContractNumber = directNumber;
      }
      // Only a continuation line in an appended register can inherit the preceding identity.
      const continuation = mode === "add" && !directNumber && !directCustomer;
      const customer = continuation ? previousCustomer : directCustomer;
      const contractNumber = continuation ? previousContractNumber : directNumber;
      const disclosureAllowed = /^(да|yes|true|1)$/i.test(
        value(row, "disclosure"),
      );
      const disclose = (
        key:
          | "discloseCustomer"
          | "discloseNumber"
          | "discloseSubject"
          | "discloseAmount",
      ) =>
        mapping[key] >= 0
          ? /^(да|yes|true|1)$/i.test(value(row, key))
          : disclosureAllowed;
      return {
        ...emptyContract(),
        performingLegalEntity:
          value(row, "performingLegalEntity") || defaultLegalEntity,
        performingLegalEntityId: value(row, "performingLegalEntity") ? "" : defaultLegalEntity ? defaultLegalEntityId : "",
        number: contractNumber,
        date: importDate(value(row, "date"), contractNumber),
        customer,
        subject: value(row, "subject"),
        industry: value(row, "industry"),
        serviceType: value(row, "serviceType"),
        standards: value(row, "standards")
          .split(/[,;]+/)
          .map((entry) => entry.trim())
          .filter(Boolean),
        workScope: value(row, "workScope") || value(row, "subject"),
        contractRole: value(row, "contractRole"),
        amount: importAmount(rawAmount),
        currency: parseContractCurrency(rawAmount, value(row, "currency") || (rawAmount ? specifiedCurrency : "")),
        fxRate: importQuote(value(row, "fxRate"), "fxRate"),
        fxDate: importDate(value(row, "fxDate")),
        fxSource: value(row, "fxSource"),
        fxUnits: importQuote(value(row, "fxUnits"), "fxUnits"),
        ourShareAmount: importAmount(value(row, "ourShare")),
        startDate: value(row, "start") ? importDate(value(row, "start")) : importPeriodDate(periodStart),
        endDate: value(row, "end") ? importDate(value(row, "end")) : importPeriodDate(periodEnd),
        stage: /н\.?\s*в\.?/i.test(periodEnd)
          ? "Исполняется"
          : contractStages.includes(value(row, "stage") as never)
            ? (value(row, "stage") as ContractData["stage"])
            : "Выполнен",
        paymentStatus: paymentStatuses.includes(value(row, "payment") as never)
          ? (value(row, "payment") as ContractData["paymentStatus"])
          : "Не указано",
        actsStatus: actsStatuses.includes(value(row, "acts") as never)
          ? (value(row, "acts") as ContractData["actsStatus"])
          : "Не указано",
        paidAmount: importAmount(value(row, "paid")),
        paymentPlannedDate: importDate(value(row, "paymentPlanned")),
        paymentActualDate: importDate(value(row, "paymentActual")),
        nextImportantDate: importDate(value(row, "important")),
        responsible: value(row, "responsible"),
        contact: value(row, "contact"),
        contactName: value(row, "contactName"),
        contactPosition: value(row, "contactPosition"),
        contactPhone: value(row, "contactPhone"),
        contactEmail: value(row, "contactEmail"),
        reviewAvailable: /^(да|yes|true|1)$/i.test(value(row, "review")),
        disclosureAllowed,
        discloseCustomer: disclose("discloseCustomer"),
        discloseNumber: disclose("discloseNumber"),
        discloseSubject: disclose("discloseSubject"),
        discloseAmount: disclose("discloseAmount"),
        notes: [
          period ? `Сроки выполнения (исходный текст): ${period}` : "",
          value(row, "notes"),
          rawAmount.includes("\n")
            ? `Стоимость и пометки (исходный текст): ${rawAmount}`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    });
}

export function mergeContractImportUpdate(
  previous: ContractData,
  imported: ContractData,
  mapping: ImportMapping,
  sourceRow?: readonly string[],
  corrections: Partial<ContractData> = {},
): ContractData {
  const next = { ...previous };
  // A mapped column is not an instruction to erase every blank cell in it.
  // Read the original text to distinguish absent data from an explicit 0 or "нет".
  const provided = (field: ImportField, key: keyof ContractData) => {
    const column = mapping[field] ?? -1;
    return column >= 0 && (!sourceRow || Boolean(sourceRow[column]?.trim()) || key in corrections);
  };
  const copy = <K extends keyof ContractData>(field: ImportField, key: K) => {
    if (provided(field, key)) next[key] = imported[key];
  };
  copy("number", "number");
  copy("date", "date");
  copy("subject", "subject");
  if (mapping.performingLegalEntity >= 0 && imported.performingLegalEntity.trim()) {
    next.performingLegalEntity = imported.performingLegalEntity;
    next.performingLegalEntityId = imported.performingLegalEntityId || (normalizeCompanyName(previous.performingLegalEntity) === normalizeCompanyName(imported.performingLegalEntity) ? previous.performingLegalEntityId : "");
  }
  if (mapping.customer >= 0 && imported.customer.trim()) {
    next.customer = imported.customer;
    next.customerCompanyId = imported.customerCompanyId || (normalizeCompanyName(previous.customer) === normalizeCompanyName(imported.customer) ? previous.customerCompanyId : "");
  }
  copy("industry", "industry"); copy("serviceType", "serviceType"); copy("standards", "standards"); copy("workScope", "workScope"); copy("contractRole", "contractRole");
  copy("amount", "amount"); copy("ourShare", "ourShareAmount"); copy("start", "startDate"); copy("end", "endDate");
  if (provided("period", "startDate") && imported.startDate) next.startDate = imported.startDate;
  if (provided("period", "endDate") && imported.endDate) next.endDate = imported.endDate;
  copy("stage", "stage"); copy("payment", "paymentStatus"); copy("acts", "actsStatus"); copy("paid", "paidAmount");
  copy("paymentPlanned", "paymentPlannedDate"); copy("paymentActual", "paymentActualDate"); copy("important", "nextImportantDate");
  copy("responsible", "responsible"); copy("contact", "contact"); copy("contactName", "contactName"); copy("contactPosition", "contactPosition"); copy("contactPhone", "contactPhone"); copy("contactEmail", "contactEmail"); copy("review", "reviewAvailable"); copy("disclosure", "disclosureAllowed");
  copy("discloseCustomer", "discloseCustomer"); copy("discloseNumber", "discloseNumber"); copy("discloseSubject", "discloseSubject"); copy("discloseAmount", "discloseAmount");
  // Imported rows cannot grant a previously denied permission.
  for(const key of ["disclosureAllowed","discloseCustomer","discloseNumber","discloseSubject","discloseAmount"] as const) {
    if(previous[key]===false) next[key]=false;
  }
  if (imported.currency) next.currency = imported.currency;
  if(next.currency!==previous.currency){
    next.fxRate=undefined; next.fxDate=undefined; next.fxSource=undefined; next.fxUnits=undefined; next.fxDirection=undefined;
  }
  for(const key of ["fxRate","fxDate","fxSource","fxUnits"] as const)copy(key,key);
  if (provided("fxRate", "fxRate")) next.fxDirection = "rubPerUnit";
  if (provided("notes", "notes") && imported.notes.trim()) next.notes = imported.notes;
  else if (provided("period", "notes") && imported.notes.trim() && !previous.notes.includes(imported.notes))
    next.notes = [previous.notes, imported.notes].filter(Boolean).join("\n");
  const guarded=preservePaymentFields(previous,next);
  if(previous.payments&&guarded.currency!==next.currency){
    for(const key of ["fxRate","fxDate","fxSource","fxUnits","fxDirection"] as const)
      Object.assign(guarded,{[key]:previous[key]});
  }
  if (["amount","currency","fxRate","fxDate","fxSource","fxUnits","fxDirection"].some(k=>guarded[k as keyof ContractData]!==previous[k as keyof ContractData])) guarded.checkedAmount=false;
  return guarded;
}

export function ContractsRegistry({ onPayments, openRecordId, onRecordOpened, intelligenceHandoff, onIntelligenceHandoffConsumed }: { onPayments?:(id:string)=>void; openRecordId?: string; onRecordOpened?: () => void; intelligenceHandoff?: Extract<IntelligenceHandoff, { destination: "contracts" }>; onIntelligenceHandoffConsumed?: () => void } = {}) {
  const sourceStore = useRecords<ContractData>("contract-experience");
  const store = {...sourceStore, records:useCurrentContracts(sourceStore.records,sourceStore.ledger)};
  const tableColumns = useRegistryColumns("contracts", registryColumns);
  const sizing = useRegistryColumnWidths("contracts", registryColumns, tableColumns.selected);
  const companyDirectory = useCompanyDirectory(store.records);
  const [search, setSearch] = useViewState("contracts.search", "");
  const [stageFilter, setStageFilter] = useViewState("contracts.stageFilter", "");
  const [paymentFilter, setPaymentFilter] = useViewState("contracts.paymentFilter", "");
  const [legalEntityFilter, setLegalEntityFilter] = useViewState("contracts.legalEntityFilter", "");
  const [editing, setEditingRecord] = useState<
    StoredRecord<ContractData> | "new" | null
  >(null);
  const [viewingCard, setViewingCard] = useState(false);
  const [intelligenceSeed, setIntelligenceSeed] = useState<{ id: string; data: ContractData } | null>(null);
  const consumedIntelligence = useRef("");
  const setEditing = (record: StoredRecord<ContractData> | "new" | null) => {
    setIntelligenceSeed(null);
    if (record !== null) setViewingCard(!companyDirectory.editor);
    setEditingRecord(record);
  };
  useEffect(() => {
    if (!intelligenceHandoff || consumedIntelligence.current === intelligenceHandoff.id || editing || companyDirectory.loading || !companyDirectory.editor) return;
    consumedIntelligence.current = intelligenceHandoff.id;
    setIntelligenceSeed({ id: intelligenceHandoff.id, data: structuredClone(intelligenceHandoff.data) });
    setViewingCard(false);
    setEditingRecord("new");
    onIntelligenceHandoffConsumed?.();
  }, [intelligenceHandoff, editing, companyDirectory.loading, companyDirectory.editor, onIntelligenceHandoffConsumed]);
  useEffect(() => {
    if (!openRecordId || store.loading || store.error || companyDirectory.loading || editing) return;
    const record = store.records.find((entry) => entry.id === openRecordId);
    if (record) { setViewingCard(!companyDirectory.editor); setEditingRecord(record); onRecordOpened?.(); }
  }, [openRecordId, store.loading, store.error, store.records, companyDirectory.loading, companyDirectory.editor, editing, onRecordOpened]);
  const [archiving, setArchiving] = useState<StoredRecord<ContractData> | null>(
    null,
  );
  const [importRows, setImportRows] = useState<ContractData[] | null>(null);
  const [importMode, setImportMode] = useState<"add" | "update">("add");
  const [importEditing, setImportEditing] = useState<{
    index: number;
    initial: ContractData;
    invalidStatuses: ReturnType<typeof invalidImportStatuses>;
  } | null>(null);
  const [importReviewIndex, setImportReviewIndex] = useState<number | null>(null);
  const [importOverrides, setImportOverrides] = useState<
    Map<number, ImportReviewOverride<ContractData>>
  >(new Map());
  const [importSource, setImportSource] = useState<{
    headers: string[];
    rows: string[][];
    mapping: Record<ImportField, number>;
    companies: readonly CompanyCard[];
    records: readonly StoredRecord<ContractData>[];
  } | null>(null);
  const [importReport, setImportReport] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState("");
  const [importSaving, setImportSaving] = useState(false);
  const importPending = useRef(false);
  const [importLegalEntity, setImportLegalEntity] = useState("");
  const [importLegalEntityId, setImportLegalEntityId] = useState("");
  const [selectionOpen, setSelectionOpen] = useState(false);
  const [selectionCriteria, setSelectionCriteria] =
    useState<ContractSelectionCriteria>({
      procurementTitle: "",
      legalEntity: "",
      keywords: "",
      minAmount: 0,
      maxAmount: 0,
      amountBasis: "full",
      industry: "",
      serviceType: "",
      contractRole: "",
      stage: "",
      endDateFrom: "",
      endDateTo: "",
      reviewOnly: false,
      completedOnly: true,
      disclosureOnly: false,
    });
  const [selectedContracts, setSelectedContracts] = useState<Set<string>>(
    new Set(),
  );
  const [selectedContractDocuments, setSelectedContractDocuments] = useState<Set<string>>(new Set());
  const [selectionZipExporting, setSelectionZipExporting] = useState(false);
  const selectionZipPending = useRef(false);
  const [selectedRegistryContracts, setSelectedRegistryContracts] = useState<Set<string>>(new Set());
  const [bulkArchiveIds, setBulkArchiveIds] = useState<string[]>([]);
  const [sort, setSort] = useViewState<{ key: ContractSortKey; direction: SortDirection } | null>("contracts.sort", null);

  const [evidenceFilter,setEvidenceFilter]=useViewState("contracts.evidence",initialFilters);
  function resetRegistryFilters() {
    setSearch("");
    setStageFilter("");
    setPaymentFilter("");
    setLegalEntityFilter("");
    setEvidenceFilter(initialFilters);
  }
  const [unit,setUnit]=useState<ExperienceUnit>("contract");
  const [totalThreshold,setTotalThreshold]=useState("");
  const [strictTotal,setStrictTotal]=useState(false);
  const candidates=useMemo(()=>store.records.filter(({payload:item})=>
    (!legalEntityFilter || item.performingLegalEntity===legalEntityFilter) &&
    (!stageFilter || item.stage===stageFilter) && (!paymentFilter || item.paymentStatus===paymentFilter) &&
    matchEvidenceFilters(item,evidenceFilter)
  ).map(record=>{
    const c=record.payload;
    const match=matchTerms(search,[c.number,amountSearchText(c),c.customer,c.subject,c.performingLegalEntity,c.workScope,c.industry,c.serviceType,c.contractRole,...(c.standards||[]),contractContactSummary(c),c.date,c.responsible,c.frameId,c.assignmentId,c.projectId,c.milestoneId,...(c.documents??[]).flatMap(d=>[d.type,d.name,d.fileName])].join(" "));
    return {record,match};
  }),[store.records,search,legalEntityFilter,stageFilter,paymentFilter,evidenceFilter]);
  const adjacent=candidates.filter(entry=>entry.match.kind==="adjacent");
  const filtered = useMemo(
    () =>
      candidates.filter(entry=>entry.match.kind==="exact").map(entry=>{
        return entry.record;
      }).sort((left, right) => {
        if (!sort) return 0;
        if(sort.key==="amount")return compareContractAmount(left.payload,right.payload)*(sort.direction==="asc"?1:-1);
        const value = (record: StoredRecord<ContractData>) => {
          const item = record.payload;
          return {
            number: `${item.number}\u0000${item.date}`,
            performer: item.performingLegalEntity,
            customer: item.customer,
            subject: item.subject,
            amount: effectiveAmount(item),
            period: item.startDate || item.endDate,
            stage: item.stage,
            payment: item.paymentStatus,
            acts: item.actsStatus,
            importantDate: item.nextImportantDate,
            responsible: item.responsible,
          }[sort.key];
        };
        return compareSortValues(value(left), value(right), sort.direction);
      }),
    [candidates,sort],
  );
  useEffect(() => {
    const available = new Set(store.records.map((record) => record.id));
    setSelectedRegistryContracts((current) => new Set([...current].filter((id) => available.has(id))));
  }, [store.records]);
  const legalEntities = [
    ...new Set(
      store.records
        .map((record) => record.payload.performingLegalEntity)
        .filter(Boolean),
    ),
  ].sort();
  const industries = [
    ...new Set(
      store.records.map((record) => record.payload.industry).filter(Boolean),
    ),
  ].sort();
  const serviceTypes = [
    ...new Set(
      store.records.map((record) => record.payload.serviceType).filter(Boolean),
    ),
  ].sort();
  const contractRoles = [
    ...new Set(
      store.records
        .map((record) => record.payload.contractRole)
        .filter(Boolean),
    ),
  ].sort();
  const [perUnit,setPerUnit]=useState(true);
  const [requiredCount,setRequiredCount]=useState("1");
  const matches = useMemo(
    () => {
      if(!selectionOpen)return [];
      const criteria={...selectionCriteria,minAmount:0,maxAmount:0,strict:false};
      const candidates=store.records
        .map((record) => ({
          record,
          match: matchContract(record.payload, criteria),
        }))
        .filter((entry) => entry.match.score > 0)
        .sort((a, b) => b.match.score - a.match.score);
      return candidates;
    },
    [store.records,selectionOpen,selectionCriteria],
  );
  const rules={...selectionCriteria,unit,requireReview:selectionCriteria.reviewOnly,performingLegalEntityId:selectionCriteria.legalEntityId,
    byRow:!perUnit,requiredCount:Number(requiredCount),totalThreshold:Number(totalThreshold),strictTotal};
  const documentRules={...rules,minAmount:undefined,requirePayment:rules.requirePayment||rules.amountBasis==="paid"};
  const criteriaLabels={legalEntity:"Исполнитель",legalEntityId:"ID компании",industry:"Отрасль",serviceType:"Услуга",contractRole:"Роль",stage:"Стадия",endDateFrom:"С",endDateTo:"По",minAmount:"От",maxAmount:"До",completedOnly:"Выполненные",reviewOnly:"Отзыв",disclosureOnly:"Раскрытие",requirePayment:"Оплата",requireAssignment:"ТЗ",strict:"Строго больше"};
  const activeCriteria=(Object.keys(criteriaLabels) as Array<keyof typeof criteriaLabels>).filter(key=>selectionCriteria[key]);
  const conflict=(selectionCriteria.minAmount&&selectionCriteria.maxAmount&&selectionCriteria.minAmount>selectionCriteria.maxAmount)||
    (selectionCriteria.endDateFrom&&selectionCriteria.endDateTo&&selectionCriteria.endDateFrom>selectionCriteria.endDateTo)||
    (selectionCriteria.completedOnly&&selectionCriteria.stage&&!["Выполнен","Закрыт"].includes(selectionCriteria.stage));
  const assessments=useMemo(()=>matches.map(({record})=>({record,check:contractEvidence(record.payload,documentRules)})),
    [matches,selectionCriteria]);
  const ready=assessments.filter(({check,record})=>check.ready&&!!record.payload.taxBase);
  const picked=matches.filter(({record})=>selectedContracts.has(record.id)).map(({record})=>record);
  const counted=groupExperience(picked,unit,selectionCriteria.amountBasis,{taxBase:rules.taxBase},store.records);
  const proven=calculateSelection(picked,rules,store.records);
  useEffect(() => {
    const visibleIds = new Set(matches.map(({ record }) => record.id));
    setSelectedContracts(
      (current) => new Set([...current].filter((id) => visibleIds.has(id))),
    );
  }, [matches]);
  const selectionDocumentGroups = useMemo(
    () => contractSelectionDocumentGroups(matches.map(({ record }) => record), selectedContracts),
    [matches, selectedContracts],
  );
  const selectionArchivePlan = contractSelectionArchivePlan(selectionDocumentGroups, selectedContractDocuments);
  useEffect(() => {
    setSelectedContractDocuments((current) => {
      const next = pruneContractDocumentSelection(selectionDocumentGroups, current);
      return next.size === current.size ? current : next;
    });
  }, [selectionDocumentGroups]);
  const readOnly = !companyDirectory.editor;

  const stats = useMemo(
    () => ({
      total: store.records.length,
      active: store.records.filter(
        (record) => record.payload.stage === "Исполняется",
      ).length,
      payment: store.records.filter((record) =>
        ["Ожидается", "Частично оплачено", "Просрочено"].includes(
          record.payload.paymentStatus,
        ),
      ).length,
    }),
    [store.records],
  );

  const selectedExportRecords = (recordIds: string[]) => {
    const selected = new Set(recordIds);
    return store.records.filter((record) => selected.has(record.id));
  };
  async function freshExport(recordIds: string[], allowPartial: boolean) {
    if(readOnly||("__TAURI_INTERNALS__" in window&&!(await getWorkspaceInfo()).editor))throw Error("Для записи файла требуется режим редактора.");
    const current = await readContractWorkspace<ContractData, unknown>();
    return checkedPaymentExport(sourceStore.records,current,recordIds,allowPartial);
  }
  const exportListing = async (recordIds: string[],format:"csv"|"xlsx") => {
    if(!recordIds.length) return window.alert("Отметьте договоры для экспорта.");
    const path = await chooseSavePath("Экспорт договоров", "опыт-по-договорам."+format,[format]);
    if(!path) return;
    const {selected:records}=await freshExport(recordIds,true);
    await writeContractOutput(path,{kind:format==="csv"?"csv":"listing"},records);
  };
  const exportSelection = (recordIds: string[]) => exportListing(recordIds,"csv");
  const exportXlsx = (recordIds: string[]) => exportListing(recordIds,"xlsx");
  const exportArchive = async (
    recordIds = filtered.map((record) => record.id),
    attachmentPaths?: string[],
  ) => {
    if (!recordIds.length) return window.alert("Нет договоров для экспорта.");
    if(selectedExportRecords(recordIds).some(row=>!canDiscloseContract(row.payload)||!row.payload.discloseFiles))
      return window.alert("Выгрузка без разрешения на раскрытие реквизитов и файлов запрещена. Запросите согласие.");
    const path = await chooseSavePath(
      attachmentPaths ? "Подбор договоров и выбранные файлы" : "Договоры и все документы",
      attachmentPaths ? "подбор-договоров-с-файлами.zip" : "договоры-с-документами.zip",
      ["zip"],
    );
    if (!path) return;
    try {
      const {selected:current,projected,all} = await freshExport(recordIds,false);
      if(attachmentPaths){
        const checked=calculateSelection(projected,rules,all);
        if(checked.total!==proven.total||recordIds.some(id=>checked.byRecord.get(id)!==proven.byRecord.get(id)))
          throw Error("Состав работ изменился. Обновите подбор.");
      }
      for(const row of current){
        const c=row.payload;
        const chosen=(c.documents||[]).filter(doc=>!!doc.relativePath&&(!attachmentPaths||attachmentPaths.includes(doc.relativePath)));
        if(!c.discloseFiles||chosen.some(doc=>!canDiscloseDocument(c,doc))) throw Error("Не все файлы проверены и разрешены. Откройте карточку договора или укажите разрешённые документы в подборе.");
      }
      const result = await createRegistryArchive(
        "contract-experience",
        path,
        recordIds,
        attachmentPaths,
        current,
      );
      window.alert(`Архив создан: ${result.fileName}`);
    } catch (reason) {
      window.alert(`Не удалось создать архив: ${String(reason)}`);
    }
  };
  const exportSelectedDocuments = async () => {
    if (selectionZipPending.current) return;
    // Recompute from the visible match set; stale document/record IDs cannot leak into the archive.
    const plan = contractSelectionArchivePlan(selectionDocumentGroups, selectedContractDocuments);
    if (!plan.recordIds.length || !plan.attachmentPaths.length) return;
    selectionZipPending.current = true;
    setSelectionZipExporting(true);
    try { await exportArchive(plan.recordIds, plan.attachmentPaths); }
    catch (reason) { window.alert(`Не удалось создать архив: ${String(reason)}`); }
    finally { selectionZipPending.current = false; setSelectionZipExporting(false); }
  };
  const exportReport = async (format:"xlsx"|"docx"|"pdf") => {
    const ids=matches.filter(({record})=>selectedContracts.has(record.id)).map(({record})=>record.id);
    if(!ids.length) return window.alert("Отметьте хотя бы один договор.");
    const path = await chooseSavePath(
      `Выгрузить подборку в ${format.toUpperCase()}`,
      `подбор-договоров.${format}`,
      [format],
    );
    if (!path) return;
    const {selected,projected,all}=await freshExport(ids,false);
    const {data,sheet,result}=buildSelectionReport(projected,rules,all);
    if(result.total!==proven.total||result.count!==proven.count||ids.some(id=>result.byRecord.get(id)!==proven.byRecord.get(id)))
      throw Error("Состав работ изменился. Обновите подбор и проверьте суммы.");
    await writeContractOutput(path,format==="xlsx"?{kind:"workbook",data:sheet}:{kind:format,data},selected);
    window.alert(`Подборка сохранена: ${path}`);
  };

  const openImport = async (mode: "add" | "update" = "add") => {
    const path = await chooseOpenPath("Импорт договоров", [
      "csv",
      "xlsx",
      "docx",
    ]);
    if (!path) return;
    setImportSuccess("");
    setImportMode(mode);
    const table = path.toLowerCase().endsWith(".docx")
      ? (await readDocxTable(path)).rows
      : path.toLowerCase().endsWith(".xlsx")
        ? (await readXlsx(path)).rows
        : parseCsv(await readTextFile(path));
    const [headers = [], ...body] = table;
    // Keep source cells and their previews at the same indices in sparse Excel tables.
    const rows = body.filter(hasContractData);
    const mapping = Object.fromEntries(
      importFields.map(([key, , aliases]) => [
        key,
        headers.findIndex((header) =>
          aliases.includes(header.toLowerCase().trim() as never),
        ),
      ]),
    ) as Record<ImportField, number>;
    const parsed = mapContracts(rows, mapping, importLegalEntity, importLegalEntityId, headers, mode);
    // Keep the reviewed identities and versions even if the registry refreshes during correction.
    const records = mode === "update" ? store.records.map(record => ({ ...record })) : [];
    setImportSource({ headers, rows, mapping, companies: companyDirectory.companies, records });
    setImportRows(parsed);
    setImportReviewIndex(null);
    setImportOverrides(new Map());
    setImportReport(null);
  };

  const updateContractImportRowPatch = (
    index: number,
    patch: Partial<ContractData>,
  ) => {
    setImportReviewIndex(index);
    setImportRows(current => current?.[index]
      ? replaceImportReviewRow(current, index, { ...current[index], ...patch })
      : current);
    setImportOverrides(existing => new Map(existing).set(index, { ...existing.get(index), ...patch }));
    setImportReport(null);
  };

  const updateContractImportRow = <K extends keyof ContractData>(
    index: number,
    key: K,
    value: ContractData[K],
  ) => updateContractImportRowPatch(index, { [key]: value });

  const activeImport = importRows ? importMode : null;
  const resolveUpdate = useMemo(() => activeImport === "update" && importSource ? contractUpdateLookup(importSource.records) : null,
    [activeImport, importSource?.records]);
  const currentVersions = useMemo(() => activeImport === "update"
    ? new Map(store.records.filter(record => !record.archived).map(record => [record.id, record.updatedAt]))
    : null, [activeImport, store.records]);
  const existingContracts = useMemo(() => activeImport === "add"
    ? new Set(store.records.filter(r => !r.archived).map(({ payload }) => contractImportKey(payload)))
    : null, [activeImport, store.records]);
  const { problems: contractImportProblems, updates } = useMemo(() => {
    const updates: ContractImportUpdate[] = [];
    const seen = new Set<string>();
    const problems = importRows && importSource
      ? importProblemRows(importRows, (item, index) => {
          const issues: string[] = [];
          let payload = item;
          if (resolveUpdate) {
            const match = resolveUpdate(item);
            if ("issue" in match) return [match.issue];
            const { id, updatedAt } = match.record;
            if (currentVersions?.get(id) !== updatedAt)
              return ["Договор изменился после проверки. Обновите реестр и повторите импорт."];
            if (seen.has(id)) issues.push("Договор повторяется в файле. Объедините изменения в одной строке.");
            seen.add(id);
            payload = mergeContractImportUpdate(
              match.record.payload, item, importSource.mapping, importSource.rows[index], importOverrides.get(index),
            );
            updates.push({ id, payload, preview: { source: item, updatedAt } });
          } else {
            for (const field of missingImportFields(item, requiredContractImportFields))
              issues.push("Не заполнено: " + field.label);
            const key = contractImportKey(item);
            if (seen.has(key)) issues.push("Договор повторяется внутри импортируемого файла");
            seen.add(key);
            if (existingContracts?.has(key))
              issues.push("Такой договор уже есть в реестре");
          }
          issues.push(...contractCompanySelectionErrors(item, companyDirectory.companies));
          const raw = importSource.rows[index] || [];
          const rawValue = (key: ImportField) =>
            importSource.mapping[key] >= 0
              ? (raw[importSource.mapping[key]] || "").trim()
              : "";
          issues.push(...contractImportIssues(rawValue, item, importMode));
          for (const status of invalidImportStatuses(raw, importSource.mapping, importOverrides.get(index)))
            issues.push(status.message);
          for (const check of contractChecks(payload)) {
            if (check.severity === "error") issues.push(check.message);
          }
          return issues;
        })
      : [];
    return { problems, updates };
  }, [importRows, importSource, importMode, currentVersions, importOverrides, companyDirectory.companies, resolveUpdate, existingContracts]);
  useEffect(() => {
    if (importRows && importReviewIndex === null && contractImportProblems[0])
      setImportReviewIndex(contractImportProblems[0].index);
  }, [importRows, importReviewIndex, contractImportProblems]);
  const contractImportReview = (() => {
    const index = currentImportReviewIndex(
      importReviewIndex,
      contractImportProblems.map((entry) => entry.index),
      importRows?.length || 0,
    );
    if (index == null || !importRows?.[index]) return null;
    const problem = contractImportProblems.find((entry) => entry.index === index);
    return { index, item: importRows[index], issues: problem?.issues || [] };
  })();

  const commitImport = async () => {
    if (readOnly || importPending.current || !importRows?.length || !importSource || contractImportProblems.length) return;
    importPending.current = true;
    setImportSaving(true);
    setImportReport(null);
    try {
      if (importMode === "update") {
        await companyDirectory.persistContractUpdatesThenDirectory(updates, importSource.companies);
      } else {
        await companyDirectory.persistContractsThenDirectory(importRows, importSource.companies);
      }
      setImportSuccess(importMode === "update"
        ? `Обновлено договоров: ${updates.length}`
        : `Пакет принят полностью. Добавлено договоров: ${importRows.length}`);
      setImportRows(null);
      setImportSource(null);
      await store.reload();
    } catch (reason) {
      setImportReport(
        `Не удалось завершить импорт: ${String(reason)}. Проверьте реестр перед повтором.`,
      );
    } finally {
      importPending.current = false;
      setImportSaving(false);
    }
  };

  return (
    <div className="module-stack registry-module contracts-list">
      {readOnly && (
        <div className="notice warning">
          <strong>Режим просмотра</strong>
          <span>
            {companyDirectory.accessMessage ||
              "Доступны поиск и просмотр договоров. Для изменения и выгрузки нужен режим редактора."}
          </span>
        </div>
      )}
      <div className="stats-row registry-stats-compact">
        <div className="stat" data-tone="primary">
          <RegistryIcon name="files" />
          <span>Всего договоров</span>
          <strong>{stats.total}</strong>
        </div>
        <div className="stat" data-tone="blue">
          <RegistryIcon name="cycle" />
          <span>В исполнении</span>
          <strong>{stats.active}</strong>
        </div>
        <div className="stat" data-tone="amber">
          <RegistryIcon name="wallet" />
          <span>Ожидают оплаты</span>
          <strong>{stats.payment}</strong>
        </div>
      </div>
      <div className="registry-toolbar">
        <label className="search-box"><RegistryIcon name="search" />
          <span>Поиск</span>
          <input
            title="Юрлицо, номер, заказчик, предмет" placeholder="Юрлицо, номер, заказчик, предмет"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label>
          <span>Юрлицо</span>
          <select
            value={legalEntityFilter}
            onChange={(event) => setLegalEntityFilter(event.target.value)}
          >
            <option value="">Все</option>
            {legalEntities.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Стадия</span>
          <select
            value={stageFilter}
            onChange={(event) => setStageFilter(event.target.value)}
          >
            <option value="">Все</option>
            {contractStages.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Оплата</span>
          <select
            value={paymentFilter}
            onChange={(event) => setPaymentFilter(event.target.value)}
          >
            <option value="">Все</option>
            {paymentStatuses.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <div className="toolbar-actions">
          <div className="toolbar-action-group"><span>Обмен</span>
            {!readOnly && <button className="secondary" type="button" onClick={() => void openImport("add")}>Добавить из файла</button>}
            {!readOnly && <button className="secondary" type="button" onClick={() => void openImport("update")}>Обновить из файла</button>}
            <RegistryExportMenu module="contract-experience" records={selectedRegistryContracts.size ? selectedExportRecords([...selectedRegistryContracts]) : []} readOnly={readOnly}>
              {readOnly && <small>Для выгрузки договоров включите режим редактора.</small>}
              <button className="secondary" type="button" disabled={readOnly || selectedRegistryContracts.size === 0} title="В экспорт попадут только отмеченные договоры" onClick={() => void exportArchive([...selectedRegistryContracts]).catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Документы и сведения (ZIP)</button>
              <button className="secondary" type="button" disabled={readOnly || selectedRegistryContracts.size === 0} onClick={() => void exportSelection([...selectedRegistryContracts]).catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Таблица CSV</button>
              <button className="secondary" type="button" disabled={readOnly || selectedRegistryContracts.size === 0} onClick={() => void exportXlsx([...selectedRegistryContracts]).catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Таблица XLSX</button>
            </RegistryExportMenu>
          </div>
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setSelectedContracts(new Set());
              setSelectionOpen(true);
            }}
          >
            Подбор под закупку
          </button>
          {!readOnly && <SourceReconciliation companies={companyDirectory.companies} records={store.records} save={companyDirectory.persistContractThenDirectory} reload={store.reload} />}
          {!readOnly && selectedRegistryContracts.size > 1 && <button className="secondary danger" type="button" onClick={() => setBulkArchiveIds([...selectedRegistryContracts])}>В архив выбранные ({selectedRegistryContracts.size})</button>}
          {!readOnly && (
            <button
              className="primary"
              type="button"
              onClick={() => setEditing("new")}
            >
              <RegistryIcon name="plus" />Добавить договор
            </button>
          )}
        </div>
      </div>
      <ExperienceFilters value={evidenceFilter} change={setEvidenceFilter} options={{industry:industries,serviceType:serviceTypes,contractRole:contractRoles}} onReset={resetRegistryFilters}/>
      {importSuccess && !importRows && (
        <div className="notice success" role="status">
          <span>{importSuccess}</span>
          <button type="button" className="icon-button" aria-label="Скрыть результат импорта" onClick={() => setImportSuccess("")}>×</button>
        </div>
      )}
      {adjacent.length>0&&<details className="experience-options"><summary>Смежные совпадения · {adjacent.length}</summary>{adjacent.map(({record,match})=><p key={record.id}>{record.payload.number} · {record.payload.subject} · {match.reason}</p>)}</details>}
      {store.error && (
        <div className="notice error">
          <strong>Не удалось открыть реестр.</strong>
          <span>{store.error}</span>
          {store.records.length > 0 && <span>Показаны данные последнего успешного чтения.</span>}
          <button className="secondary" type="button" disabled={store.loading} onClick={() => void store.reload()}>Повторить чтение</button>
        </div>
      )}
      <div className="surface table-surface registry-overview-surface">
        <RegistryTableView count={filtered.length} cacheNotice={store.cacheNotice} columns={registryColumns} selected={tableColumns.selected} onChange={tableColumns.update} resetWidths={sizing.resetButton} />
        <RegistryScrollHint resizable id="contracts-scroll-hint" />
        <div {...sizing.scrollProps} className="table-scroll registry-overview-scroll" role="region" aria-label="Список договоров" aria-describedby="contracts-scroll-hint" tabIndex={0}>
          <table className="registry-contracts-table registry-compact-table registry-overview-table" {...sizing.tableProps}>
            {sizing.colgroup}
            <thead>
              <tr>
                <th className="selection-cell"><input type="checkbox" aria-label="Выбрать все найденные договоры" checked={filtered.length > 0 && filtered.every((record) => selectedRegistryContracts.has(record.id))} onChange={(event) => setSelectedRegistryContracts((current) => { const next = new Set(current); filtered.forEach((record) => event.target.checked ? next.add(record.id) : next.delete(record.id)); return next; })} /></th>
                {registryColumns.filter(({ key }) => tableColumns.visible(key)).map(({ key: column, label, heading }) => (
                  <SortableHeader key={column} label={heading || label} column={column}
                    className={column === "amount" ? "registry-money-header" : undefined}
                    active={sort?.key === column} direction={sort?.direction || "asc"}
                    onSort={(key) => setSort((current) => toggleSort(current, key))}
                    resizeHandle={sizing.grip(column, heading || label)} />
                ))}
                <th className="registry-row-actions" scope="col">Действия</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((record) => {
                const item = record.payload;
                const checks = contractChecks(item);
                return (
                  <tr
                    key={record.id}
                    onDoubleClick={(event) => {
                      if ((event.target as Element).closest("button, input, summary, a, .selection-cell")) return;
                      setEditing(record);
                    }}
                  >
                    <td className="selection-cell"><input type="checkbox" aria-label={`Выбрать договор ${item.number}`} checked={selectedRegistryContracts.has(record.id)} onChange={(event) => setSelectedRegistryContracts((current) => { const next = new Set(current); if (event.target.checked) next.add(record.id); else next.delete(record.id); return next; })} /></td>
                    <td className="sticky-cell">
                      {(
                        <button
                          className="link-button"
                          type="button"
                          {...selectableCell(() => setEditing(record))}
                        >
                          <strong>{item.number}</strong>
                          <small>{date(item.date)}</small>
                        </button>
                       )}<EvidenceBadge item={item}/>
                      {onPayments&&<button type="button" className="link-button" aria-label={`Этапы и оплаты по договору ${item.number}`} onDoubleClick={e=>e.stopPropagation()} onClick={()=>onPayments(record.id)}><RegistryIcon name="wallet" />Этапы и оплаты</button>}
                    </td>
                    {tableColumns.visible("performer") && <td>
                      {item.performingLegalEntity ? <RegistryCellText text={item.performingLegalEntity} /> : <span className="field-error">Не указано</span>}
                    </td>}
                    {tableColumns.visible("customer") && <td><RegistryCellText text={item.customer} /></td>}
                    {tableColumns.visible("subject") && <td className="wide-cell">
                      <RegistryCellText text={item.subject} />
                      {checks.length > 0 && (
                        <small
                          className="validation-summary"
                          title={checks
                            .map((check) => check.message)
                            .join("\n")}
                        >
                          ⚠ {checks.length} замеч.
                        </small>
                      )}
                    </td>}
                    {tableColumns.visible("amount") && <td>
                      <AmountSummary item={item}/>
                      {(contractBalance(item).overpayment??0) > 0 && (
                        <small className="field-error">
                          Переплата <span className="registry-money">{contractAmountText(contractBalance(item).overpayment, "column",item.currency)}</span>
                        </small>
                      )}
                    </td>}
                    {tableColumns.visible("period") && <td>
                      {date(item.startDate)} — {date(item.endDate)}
                    </td>}
                    {tableColumns.visible("stage") && <td>
                      <span className={`status ${contractStageTone(item.stage)}`}>{item.stage}</span>
                    </td>}
                    {tableColumns.visible("payment") && <td>
                      <span
                        className={`status ${paymentStatusTone(item.paymentStatus)}`}
                      >
                        {item.paymentStatus}
                      </span>
                      {item.payments && <small className="registry-payment-dates">
                        <span>{!item.payments?"Оплачено по карточке":contractBalance(item).outstanding===null?"На сверку":"Чистые поступления"}</span>
                        <strong>{formatMoney(parseMoney(item.paidAmount),item.currency||"")}</strong>
                        {item.paymentPlannedDate&&<span>Срок · {date(item.paymentPlannedDate)}</span>}
                        {item.paymentActualDate&&<span>Последнее · {date(item.paymentActualDate)}</span>}
                      </small>}
                    </td>}
                    {tableColumns.visible("acts") && <td>
                      <span className={`status ${actsStatusTone(item.actsStatus)}`}>{item.actsStatus}</span>
                    </td>}
                    {tableColumns.visible("importantDate") && <td>{date(item.nextImportantDate)}</td>}
                    {tableColumns.visible("responsible") && <td><RegistryCellText text={item.responsible || "—"} /></td>}
                    <td className="registry-row-actions">
                      <div className="row-actions">
                        <button
                          className="secondary small"
                          type="button"
                          aria-label={`Открыть договор ${item.number}`}
                          title={readOnly ? "Открыть для просмотра" : "Открыть для редактирования"}
                          onClick={() => setEditing(record)}
                        >
                          Открыть
                        </button>
                        <VersionHistory module="contract-experience" id={record.id} title={record.title} payload={record.payload} />
                        {!readOnly && <button
                          className="icon-button danger"
                          type="button"
                          aria-label={`Архивировать ${item.number}`}
                          onClick={() => setArchiving(record)}
                        >
                            <RegistryIcon name="archive" />
                        </button>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {store.loading && <div className="empty-state" role="status">Загружаем договоры…</div>}
        {!store.loading && !store.error && filtered.length === 0 && (
          <div className="empty-state">
            <span className="empty-icon">✓</span>
            <h2>
              {store.records.length
                ? "Ничего не найдено"
                : readOnly
                  ? "В реестре пока нет договоров"
                  : "Добавьте первый договор"}
            </h2>
            <p>
              {store.records.length
                ? "Измените поиск или фильтры."
                : "Стадия, оплата и акты будут видны одновременно."}
            </p>
            {store.records.length > 0 && <button className="secondary" type="button" onClick={resetRegistryFilters}>Сбросить фильтры</button>}
            {!store.records.length && !readOnly && (
              <button
                className="primary"
                type="button"
                onClick={() => setEditing("new")}
              >
                Добавить договор
              </button>
            )}
          </div>
        )}
      </div>
      {editing && viewingCard && editing !== "new" ? <ContractReadCard onPayments={onPayments} record={{ ...editing, payload: normalizeContractData(editing.payload) }} onClose={() => setEditing(null)} /> : editing && (
        <ContractEditor
          onPayments={onPayments}
          ledger={sourceStore.ledger}
          onRestored={async restored => {
            setEditingRecord(restored);
            await refreshRestoredRegistry("contract-experience", store.reload);
          }}
          key={intelligenceSeed?.id || (editing === "new" ? "new" : editing.id)}
          companies={companyDirectory.companies}
          record={editing === "new" ? undefined : editing}
          initialValue={editing === "new" ? intelligenceSeed?.data : undefined}
          onClose={() => setEditing(null)}
          onSave={async (item, id) => {
            await companyDirectory.persistContractThenDirectory(item, id, editing === "new" ? undefined : editing.updatedAt);
            await store.reload();
            setEditing(null);
          }}
        />
      )}
      {!readOnly && archiving && (
        <ConfirmDialog
          title="Переместить договор в архив?"
          message={`${archiving.payload.number} останется в базе и сможет быть восстановлен.`}
          confirmLabel="В архив"
          onClose={() => setArchiving(null)}
          onConfirm={async () => {
            await store.archive(archiving.id);
            setArchiving(null);
          }}
        />
      )}
      {!readOnly && bulkArchiveIds.length > 1 && (
        <ConfirmDialog
          title="Перенести выбранные договоры в архив?"
          message={`Будет перенесено договоров: ${bulkArchiveIds.length}. Записи, история и документы останутся в базе и смогут быть восстановлены.`}
          confirmLabel="В архив"
          onClose={() => setBulkArchiveIds([])}
          onConfirm={async () => {
            await store.archiveMany(bulkArchiveIds);
            setSelectedRegistryContracts(new Set());
            setBulkArchiveIds([]);
          }}
        />
      )}
      {selectionOpen && (
        <Dialog
          title="Подбор договоров под закупку"
          description="Фильтры используют только фактические сведения реестра. Нерелевантные договоры при заданном запросе исключаются."
          onClose={() => { if (!selectionZipPending.current) setSelectionOpen(false); }}
          closeDisabled={selectionZipExporting}
          width="1180px"
        >
          <div className="dialog-body">
            <fieldset className="contract-selection-controls" disabled={selectionZipExporting}>
            <div className="form-grid selection-filters">
              <label className="wide">
                Название закупки
                <input
                  value={selectionCriteria.procurementTitle}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      procurementTitle: event.target.value,
                    })
                  }
                />
              </label>
              <label className="wide">
                Ключевые слова и требования
                <input
                  value={selectionCriteria.keywords}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      keywords: event.target.value,
                    })
                  }
                  placeholder="информационная безопасность, аудит, ГОСТ…"
                />
              </label>
            </div>
            <details className="experience-options"><summary>Условия закупки и правила подсчёта</summary>
            <div className="form-grid selection-filters">
              <label className="checkbox-row"><input type="checkbox" checked={!!selectionCriteria.requirePayment} onChange={e=>setSelectionCriteria({...selectionCriteria,requirePayment:e.target.checked})}/>Нужны подтверждения оплаты</label>
              <label className="checkbox-row"><input type="checkbox" checked={!!selectionCriteria.requireAssignment} onChange={e=>setSelectionCriteria({...selectionCriteria,requireAssignment:e.target.checked})}/>Нужно ТЗ</label>
              <label>Уточнение исполнителя по ИНН и КПП
                <select value={selectionCriteria.legalEntityId||""} onChange={e=>setSelectionCriteria({...selectionCriteria,legalEntityId:e.target.value})}>
                <option value="">Не уточнять</option>
                {companyDirectory.companies.filter(c=>c.scope==="internal"&&!c.archived&&!c.accessDenied).map(c=><option key={c.id} value={c.id}>{companyChoiceLabel(c)}</option>)}
                </select>
              </label>
              <label>Счётная единица<select value={unit} onChange={event=>setUnit(event.target.value as ExperienceUnit)}>
                <option value="contract">Договор</option><option value="assignment">Задание</option>
                <option value="project">Проект</option><option value="milestone">Этап</option>
              </select></label>
              <label className="checkbox-row"><input type="checkbox" checked={perUnit} onChange={e=>setPerUnit(e.target.checked)}/>Стоимость от / до по счётной единице после группировки</label>
              <label>Минимум единиц<GroupedNumberInput min={1} step={1} value={requiredCount} onValueChange={setRequiredCount}/></label>
              <label>База цены<select value={selectionCriteria.taxBase||""} onChange={e=>setSelectionCriteria({...selectionCriteria,taxBase:(e.target.value||undefined) as ContractData["taxBase"]})}>
                <option value="">Только сопоставимые цены</option>
                {Object.entries(taxNames).map(([v,label])=><option key={v} value={v}>{label}</option>)}
              </select></label>
              <label>Основание периода<select value={selectionCriteria.dateBasis||"endDate"} onChange={e=>setSelectionCriteria({...selectionCriteria,dateBasis:e.target.value as ContractSelectionCriteria["dateBasis"]})}>
                {Object.entries(dateNames).map(([v,label])=><option key={v} value={v}>{label}</option>)}
              </select></label>
              <label className="checkbox-row"><input type="checkbox" checked={!!selectionCriteria.strictMax} onChange={e=>setSelectionCriteria({...selectionCriteria,strictMax:e.target.checked})}/>Строго меньше верхней границы</label>
              <label>Порог по совокупности, ₽<GroupedNumberInput min="0" step="0.01" value={totalThreshold} onValueChange={setTotalThreshold}/></label>
              <label className="checkbox-row"><input type="checkbox" checked={strictTotal} onChange={e=>setStrictTotal(e.target.checked)}/>Строго больше общей суммы</label>
              <label className="checkbox-row"><input type="checkbox" checked={!!selectionCriteria.strict} onChange={e=>setSelectionCriteria({...selectionCriteria,strict:e.target.checked})}/>Строго больше нижней границы</label>
              <label>
                Юрлицо-исполнитель
                <select
                  value={selectionCriteria.legalEntity}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      legalEntity: event.target.value,
                    })
                  }
                >
                  <option value="">Любое</option>
                  {legalEntities.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Отрасль
                <select
                  value={selectionCriteria.industry}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      industry: event.target.value,
                    })
                  }
                >
                  <option value="">Любая</option>
                  {industries.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Вид услуги
                <select
                  value={selectionCriteria.serviceType}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      serviceType: event.target.value,
                    })
                  }
                >
                  <option value="">Любой</option>
                  {serviceTypes.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Роль в договоре
                <select
                  value={selectionCriteria.contractRole}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      contractRole: event.target.value,
                    })
                  }
                >
                  <option value="">Любая</option>
                  {contractRoles.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Стадия
                <select
                  value={selectionCriteria.stage}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      stage: event.target
                        .value as ContractSelectionCriteria["stage"],
                    })
                  }
                >
                  <option value="">Любая</option>
                  {contractStages.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Считать стоимость
                <select
                  value={selectionCriteria.amountBasis}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      amountBasis: event.target
                        .value as ContractSelectionCriteria["amountBasis"],
                    })
                  }
                >
                  <option value="full">Полная сумма договора</option>
                  <option value="ourShare">Стоимость нашей части</option>
                  <option value="eligible">Подходящие работы</option>
                  <option value="accepted">Подтверждённая приёмка</option>
                  <option value="paid">Подтверждённая оплата</option>
                </select>
              </label>
              <label>
                Стоимость от
                <GroupedNumberInput
                  min="0"
                  value={selectionCriteria.minAmount}
                  onValueChange={(numberText) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      minAmount: Number(numberText),
                    })
                  }
                />
              </label>
              <label>
                Стоимость до
                <GroupedNumberInput
                  min="0"
                  value={selectionCriteria.maxAmount ?? ""}
                  onValueChange={(numberText) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      maxAmount: Number(numberText),
                    })
                  }
                />
              </label>
              <label>
                Дата не раньше
                <input
                  type="date"
                  value={selectionCriteria.endDateFrom}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      endDateFrom: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                Дата не позже
                <input
                  type="date"
                  value={selectionCriteria.endDateTo}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      endDateTo: event.target.value,
                    })
                  }
                />
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.completedOnly}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      completedOnly: event.target.checked,
                    })
                  }
                />{" "}
                Только выполненные
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.reviewOnly}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      reviewOnly: event.target.checked,
                    })
                  }
                />{" "}
                Только с отзывом
              </label>
              <label className="checkbox-row"><input type="checkbox" checked={selectionCriteria.disclosureOnly} onChange={e=>setSelectionCriteria({...selectionCriteria,disclosureOnly:e.target.checked})}/>Только с разрешением на раскрытие</label>
            </div>
            </details>
            <div className="import-summary">
              {activeCriteria.map(key=><button type="button" className="secondary small" key={key} onClick={()=>{
                const v=selectionCriteria[key];setSelectionCriteria({...selectionCriteria,[key]:typeof v==="boolean"?false:typeof v==="number"?0:""});
              }}>{criteriaLabels[key]}{typeof selectionCriteria[key]!=="boolean"?" · "+selectionCriteria[key]:""} ×</button>)}
              <button type="button" className="secondary small" onClick={()=>{setSelectionCriteria({procurementTitle:"",legalEntity:"",keywords:"",minAmount:0,completedOnly:false,disclosureOnly:false,amountBasis:"full"});setPerUnit(true);setRequiredCount("1");setTotalThreshold("");setStrictTotal(false);setUnit("contract")}}>Сбросить условия</button>
              {!!conflict&&<span role="alert" className="field-error">Противоречие в границах периода, стоимости или стадии.</span>}
              <strong>Найдено {matches.length} · готово {ready.length} · выбрано {selectedContracts.size} · зачтено единиц {proven.count}</strong>
              <button className="secondary small" type="button" disabled={!ready.length}
                onClick={()=>setSelectedContracts(new Set(ready.map(({record})=>record.id)))}>Выбрать все готовые</button>
              <span>Потенциал {counted.total.toLocaleString("ru-RU")} ₽ · до порогов {proven.beforeThreshold?.toLocaleString("ru-RU")??"—"} ₽ · к зачёту {proven.total.toLocaleString("ru-RU")} ₽</span>
              <span>{proven.meets?"Пороги выполнены":"Пороги не подтверждены"} · минимум единиц {requiredCount||"—"}</span>
              {proven.needsTaxReview&&<small>Показана только сопоставимая часть. Сверьте базу НДС.</small>}
              {!!proven.excluded.length&&<small>Замечания по {proven.excluded.length} карточкам. Основание приведено в строке.</small>}
            </div>
            <div className="contract-results">
            {assessments.length>ready.length&&<details className="experience-options">
              <summary>Недостающие подтверждения · {assessments.length-ready.length}</summary>
              {assessments.filter(({check})=>!check.ready).map(({record,check})=><p key={record.id}>
                <button type="button" className="link-button" onClick={()=>{setSelectionOpen(false);setEditing(record)}}>{record.payload.number} · {record.payload.assignmentId||record.payload.subject}</button>
                {" · "+check.reasons.join(" ")}</p>)}
            </details>}
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th />
                    <th>Релевантность поиска</th>
                    <th>Юрлицо</th>
                    <th>Договор</th>
                    <th>Заказчик</th>
                    <th>Предмет</th>
                    <th>Конфиденциальность</th>
                    <th>Почему подходит</th>
                  </tr>
                </thead>
                <tbody>
                  {matches.map(({ record, match }) => (
                    <tr key={record.id}>
                      <td>
                        <input
                          aria-label={`Выбрать ${record.payload.number}`}
                          type="checkbox"
                          checked={selectedContracts.has(record.id)}
                          onChange={(event) =>
                            setSelectedContracts((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(record.id);
                              else next.delete(record.id);
                              return next;
                            })
                          }
                        />
                      </td>
                      <td>
                        <strong>{match.score}</strong>
                      </td>
                      <td>{record.payload.performingLegalEntity}</td>
                      <td>{record.payload.number} {record.payload.assignmentId&&" · "+record.payload.assignmentId}
                        <small>{date(record.payload.startDate)} — {date(record.payload.endDate)}</small>
                        <AmountSummary item={record.payload}/>
                        {selectedContracts.has(record.id)&&<small>К зачёту {contractAmountText((proven.byRecord.get(record.id)??0)/100,"column","RUB")}</small>}
                        {!record.payload.taxBase&&<small>База НДС не указана.</small>}
                        {proven.reasons.get(record.id)?.map(reason=><small key={reason} className="field-error">{reason}</small>)}
                      </td>
                      <td>{record.payload.customer}</td>
                      <td>{record.payload.subject}</td>
                      <td>
                        <span className={`status ${canDiscloseContract(record.payload) ? "success" : "warning"}`}>
                          {canDiscloseContract(record.payload) ? "Можно раскрывать" : "Запрещено раскрывать"}
                        </span>
                      </td>
                      <td>
                        <EvidenceBadge item={record.payload} rules={documentRules}/><small>{match.reasons.join(" · ")}</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!matches.length && (
              <div className="empty-inline">
                По текущим критериям договоры не найдены. Снимите ограничения
                или уточните ключевые слова.
              </div>
            )}
            <small>ZIP включает отдельно отмеченные разрешённые документы. Для отчёта используются только зачтённые работы.</small>
            <SaveBidSelection picked={picked} rules={rules} result={proven} readOnly={readOnly}/>
            <ContractSelectionDocuments groups={selectionDocumentGroups} selected={selectedContractDocuments} onChange={setSelectedContractDocuments} disabled={selectionZipExporting} />
            </div>
            </fieldset>
          </div>
          <footer className="dialog-actions">
            <button
              className="secondary"
              type="button"
              disabled={selectionZipExporting}
              onClick={() => setSelectionOpen(false)}
            >
              Закрыть
            </button>
            <button
              className="secondary"
              type="button"
              disabled={readOnly || !!conflict || selectionZipExporting || !selectionArchivePlan.recordIds.length || !selectionArchivePlan.attachmentPaths.length}
              onClick={() => void exportSelectedDocuments()}
            >
              {selectionZipExporting ? "Создаём архив…" : `ZIP · файлов: ${selectionArchivePlan.attachmentPaths.length}`}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={readOnly || selectionZipExporting || !selectedContracts.size || !!conflict}
              onClick={() => void exportReport("xlsx").catch(reason=>window.alert(String(reason)))}
            >
              Excel
            </button>
            <button
              className="secondary"
              type="button"
              disabled={readOnly || selectionZipExporting || !selectedContracts.size || !!conflict}
              onClick={() => void exportReport("docx").catch(reason=>window.alert(String(reason)))}
            >
              Word
            </button>
            <button
              className="primary"
              type="button"
              disabled={readOnly || selectionZipExporting || !selectedContracts.size || !!conflict}
              onClick={() => void exportReport("pdf").catch(reason=>window.alert(String(reason)))}
            >
              PDF
            </button>
          </footer>
        </Dialog>
      )}
      {!readOnly && importRows && importSource && !importEditing && (
        <Dialog
          title="Проверка импорта договоров"
          closeDisabled={importSaving}
          description="Здесь показаны только строки с замечаниями. Все договоры сохранятся вместе после проверки."
          onClose={() => {
            if (importPending.current) return;
            setImportRows(null);
            setImportSource(null);
            setImportEditing(null);
            setImportReviewIndex(null);
            setImportOverrides(new Map());
          }}
          width="880px"
        >
          <div className="dialog-body" aria-busy={importSaving}>
            <fieldset className="registry-editor-fields" disabled={importSaving}>
            <CompanyNameField
              wide
              label="Исполнитель для строк без юрлица (необязательно)"
              value={importLegalEntity}
              companyId={importLegalEntityId}
              companies={companyDirectory.companies}
              role="ours"
              onChange={(legalEntity, legalEntityId) => {
                setImportLegalEntity(legalEntity);
                setImportLegalEntityId(legalEntityId);
                setImportRows(
                  applyImportReviewOverrides(
                    mapContracts(
                      importSource.rows,
                      importSource.mapping,
                      legalEntity,
                      legalEntityId,
                      importSource.headers,
                      importMode,
                    ),
                    importOverrides,
                  ),
                );
                setImportReport(null);
              }}
            />
            <small>
              Указанный в строке исполнитель не изменится.
            </small>
            <details>
              <summary>Настроить колонки</summary>
              <div className="mapping-grid">
                {importFields.map(([key, label]) => (
                  <label key={key}>
                    {label}
                    <select
                      value={importSource.mapping[key]}
                      onChange={(event) => {
                        const mapping = {
                          ...importSource.mapping,
                          [key]: Number(event.target.value),
                        };
                        // Manual corrections apply to one source column only.
                        const keys = importColumnKeys(key);
                        const overrides = new Map(importOverrides);
                        for (const [index, correction] of overrides) {
                          if (!keys.some(field => field in correction)) continue;
                          const next = { ...correction };
                          for (const field of keys) delete next[field];
                          if (Object.keys(next).length) overrides.set(index, next);
                          else overrides.delete(index);
                        }
                        setImportOverrides(overrides);
                        setImportSource({ ...importSource, mapping });
                        setImportRows(
                          applyImportReviewOverrides(
                            mapContracts(
                              importSource.rows,
                              mapping,
                              importLegalEntity,
                              importLegalEntityId,
                              importSource.headers,
                              importMode,
                            ),
                            overrides,
                          ),
                        );
                        setImportReport(null);
                      }}
                    >
                      <option value={-1}>Не импортировать</option>
                      {importSource.headers.map((header, index) => (
                        <option key={`${header}-${index}`} value={index}>
                          {header || `Колонка ${index + 1}`}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </details>
            <div className="import-summary">
              <strong>
                Всего: {importRows.length} · готовы:{" "}
                {importRows.length - contractImportProblems.length} · с замечаниями: {contractImportProblems.length}
              </strong>
              <span>
                {!importRows.length
                  ? "В файле нет данных. Выберите файл со строками под заголовками."
                  : contractImportProblems.length
                    ? "Исправьте строку и нажмите «Сохранить и перейти дальше»."
                    : "Все строки готовы к импорту."}
              </span>
            </div>
            {contractImportReview ? (
              (() => {
                const problem = contractImportReview;
                const item = problem.item;
                const missing = new Set(
                  requiredContractImportFields.map((field) => field.key),
                );
                return (
                  <section className="document-card">
                    <div className="document-card-header">
                      <strong>
                        Строка {problem.index + 2}:{" "}
                        {item.number || item.customer || "договор без номера"}
                      </strong>
                      {problem.issues.length > 0
                        ? <span className="status warning">Осталось {contractImportProblems.length}</span>
                        : <span className="status success">Строка исправлена</span>}
                    </div>
                    {problem.issues.length > 0 && <div className="notice warning">
                      {problem.issues.map((issue) => (
                        <span key={issue}>{issue}</span>
                      ))}
                    </div>}
                    <div className="form-grid">
                      {(missing.has("performingLegalEntity") || resolveCompanyReference(item.performingLegalEntityId, item.performingLegalEntity, companyDirectory.companies).ambiguous) && (
                        <CompanyNameField
                          wide
                          required={importMode === "add"}
                          label={importMode === "add" ? "Юрлицо-исполнитель *" : "Юрлицо-исполнитель"}
                          value={item.performingLegalEntity}
                          companyId={item.performingLegalEntityId}
                          companies={companyDirectory.companies}
                          role="ours"
                          onChange={(name, id) => {
                            updateContractImportRowPatch(problem.index, {
                              performingLegalEntity: name,
                              performingLegalEntityId: id,
                            });
                          }}
                        />
                      )}
                      {missing.has("number") && (
                        <label>
                          Номер договора *
                          <input
                            value={item.number}
                            onChange={(event) =>
                              updateContractImportRow(
                                problem.index,
                                "number",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                      {importMode === "update" && (
                        <label>
                          Дата договора
                          <input type="date" value={item.date} onChange={(event) => updateContractImportRow(problem.index, "date", event.target.value)} />
                        </label>
                      )}
                      {(missing.has("customer") || resolveCompanyReference(item.customerCompanyId, item.customer, companyDirectory.companies).ambiguous) && (
                        <CompanyNameField
                          wide
                          required={importMode === "add"}
                          label={importMode === "add" ? "Заказчик *" : "Заказчик"}
                          value={item.customer}
                          companyId={item.customerCompanyId}
                          companies={companyDirectory.companies}
                          role="counterparty"
                          onChange={(name, id) => {
                            updateContractImportRowPatch(problem.index, {
                              customer: name,
                              customerCompanyId: id,
                            });
                          }}
                        />
                      )}
                      {missing.has("subject") && (
                        <label className="wide">
                          {importMode === "add" ? "Предмет договора *" : "Предмет договора"}
                          <textarea
                            rows={3}
                            value={item.subject}
                            onChange={(event) =>
                              updateContractImportRow(
                                problem.index,
                                "subject",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                    </div>
                    <button
                      className="secondary"
                      type="button"
                      onClick={() => {
                        const update = updates.find(entry => entry.preview?.source === item);
                        setImportEditing({
                          index: problem.index,
                          initial: normalizeContractData(update?.payload ?? item),
                          invalidStatuses: invalidImportStatuses(importSource.rows[problem.index], importSource.mapping, importOverrides.get(problem.index)),
                        });
                      }}
                    >
                      Исправить в карточке
                    </button>
                    <button
                      className="primary"
                      type="button"
                      disabled={problem.issues.length > 0}
                      onClick={() =>
                        setImportReviewIndex(
                          nextImportProblemIndex(
                            contractImportProblems.map((entry) => entry.index),
                            problem.index,
                          ),
                        )
                      }
                    >
                      Сохранить и перейти дальше
                    </button>
                  </section>
                );
              })()
            ) : null}
            {importReport && (
              <pre className="import-report">{importReport}</pre>
            )}
            </fieldset>
          </div>
          <footer className="dialog-actions">
            <button
              className="secondary"
              type="button"
              disabled={importSaving}
              onClick={() => {
                if (importPending.current) return;
                setImportRows(null);
                setImportSource(null);
                setImportEditing(null);
                setImportReviewIndex(null);
                setImportOverrides(new Map());
              }}
            >
              Отмена
            </button>
            <button
              className="primary"
              disabled={importSaving || !importRows.length || contractImportProblems.length > 0}
              type="button"
              onClick={() => void commitImport()}
            >
              {importSaving ? "Импортируем…" : `Импортировать (${importRows.length})`}
            </button>
          </footer>
        </Dialog>
      )}
      {!readOnly && importRows && importEditing && (
        <ContractEditor
          companies={companyDirectory.companies}
          initialValue={importEditing.initial}
          invalidStatuses={importEditing.invalidStatuses}
          importMode
          onClose={() => setImportEditing(null)}
          onSave={async (item, _id, selectedStatuses) => {
            // Fields inherited from the matched contract are context, not imported corrections.
            updateContractImportRowPatch(importEditing.index, {
              ...buildImportReviewOverride(importEditing.initial, item),
              ...selectedStatuses,
            });
            setImportEditing(null);
          }}
        />
      )}
    </div>
  );
}

export function ContractEditor({
  onPayments,record,ledger,onRestored,
  initialValue,
  importMode = false,
  invalidStatuses = [],
  companies,
  onSave,
  onClose,
}: {
  onPayments?:(id:string)=>void;
  record?: StoredRecord<ContractData>;
  ledger?: Ledger;
  onRestored?: (record:StoredRecord<ContractData>)=>Promise<void>;
  initialValue?: ContractData;
  importMode?: boolean;
  invalidStatuses?: ReturnType<typeof invalidImportStatuses>;
  companies: CompanyCard[];
  onSave: (item: ContractData, id?: string, selectedStatuses?: StatusCorrections) => Promise<void>;
  onClose: () => void;
}) {
  const editorAccess = useWorkspaceAccess();
  const locked = (key:keyof ContractData) => paymentFieldLocked(record?.payload ?? (importMode ? initialValue : undefined), key);
  const [selectedStatuses, setSelectedStatuses] = useState<StatusCorrections>({});
  const unresolved = (key: ImportStatus) => !selectedStatuses[key] && invalidStatuses.some(status => status.key === key);
  const moneyValue = (text: string) => text === "" ? Number.NaN : Number(text);
  const links = linkedDocuments(record,ledger);
  const paymentDay = record?.payload.payments ? todayIso(ledger?.timeZone) : undefined;
  const [recordId] = useState(() => record?.id || crypto.randomUUID());
  const [item, setItem] = useState<ContractData>(
    record
      ? normalizeContractData(structuredClone(record.payload))
      : initialValue
        ? normalizeContractData(structuredClone(importMode ? initialValue : newContractSeed(initialValue)))
        : emptyContract(),
  );
  const [savedSnapshot, setSavedSnapshot] = useState(() => initialValue && !record && !importMode ? "" : JSON.stringify(item));
  const [error, setError, errorPanel] = useDrawerError();
  const [submitting, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const { history, progress, needsRefresh, restore } = useRegistryHistory<ContractData>({
    module: "contract-experience", id: record?.id, editor: editorAccess.editor, busy: saveInFlight,
    question: "Вернуть договор к этой версии? Текущее состояние останется в истории." +
      (JSON.stringify(item) !== savedSnapshot ? " Несохранённые изменения будут потеряны." : ""),
    apply: restored => {
      const current = currentContracts([restored], ledger)[0];
      const value = normalizeContractData(current.payload);
      setItem(value);
      setSavedSnapshot(JSON.stringify(value));
      return current;
    },
    onRestored, setError,
  });
  const saving = submitting || Boolean(progress);
  const [workspacePath, setWorkspacePath] = useState("");
  useEffect(() => {
    void getWorkspaceInfo().then((workspace) => setWorkspacePath(workspace.root)).catch(() => undefined);
  }, [record?.id]);
  useEffect(
    () => () => {
      void discardStagedAttachments("contract-experience", recordId);
    },
    [recordId],
  );
  const update = <K extends keyof ContractData>(
    key: K,
    value: ContractData[K],
  ) => {
    if (invalidStatuses.some(status => status.key === key))
      setSelectedStatuses(current => ({ ...current, [key]: value }));
    setItem((current) => ({ ...current, [key]: value,
      ...(key==="currency"&&value!==current.currency?{fxRate:undefined,fxDate:undefined,fxSource:undefined,fxUnits:undefined,fxDirection:undefined}:{}),
      ...(["amount","adjustedAmount","currency","taxBase","fxRate","fxDate","fxSource","fxUnits","fxDirection"].includes(key)&&value!==current[key]?{checkedAmount:false}:{})
    }));
  };
  const { requestClose: confirmClose, confirmation: discardConfirmation } = useUnsavedChanges(!saving && JSON.stringify(item) !== savedSnapshot, async () => {
    if (saveInFlight.current) return;
    await discardStagedAttachments("contract-experience", recordId).catch(
      () => undefined,
    );
    onClose();
  });
  const requestClose = () => { if (!saveInFlight.current) confirmClose(); };
  const submit = async () => {
    if (saveInFlight.current || needsRefresh) return;
    if (!editorAccess.editor) { setError("Режим редактора завершён. Введённые поля сохранены в открытом окне, но запись в общую базу запрещена."); return; }
    if (
      !item.performingLegalEntity.trim() ||
      !item.number.trim() ||
      !item.customer.trim() ||
      !item.subject.trim()
    ) {
      setError(
        "Заполните юрлицо-исполнителя, номер, заказчика и предмет договора.",
      );
      return;
    }
    const blocking = contractChecks(item,paymentDay).filter(
      (check) => check.severity === "error",
    );
    if (Number.isNaN(item.ourShareAmount)) {
      setError("Укажите стоимость нашей части. Если её нет, введите 0.");
      return;
    }
    const selectionErrors = contractCompanySelectionErrors(item, companies);
    if (selectionErrors.length) { setError(selectionErrors.join(" ")); return; }
    if (blocking.length) {
      setError(blocking.map((check) => check.message).join(" "));
      return;
    }
    saveInFlight.current = true;
    setSaving(true); setError("");
    try {
      if (importMode) await onSave(item, recordId, selectedStatuses);
      else await onSave(item, recordId);
      setSavedSnapshot(JSON.stringify(item));
    } catch (reason) {
      setError(`Договор не сохранён. Введённые данные остались в форме. Проверьте доступность рабочей папки и повторите сохранение. ${String(reason)}`);
    } finally { saveInFlight.current = false; setSaving(false); }
  };
  const checks = contractChecks(item,paymentDay);
  const companySelectionErrors = contractCompanySelectionErrors(item, companies);
  const balance = contractBalance(item,paymentDay);
  const [expanded,setExpanded]=useState(false);
  return (<>
    <DrawerBackdrop onClose={requestClose}>
    <aside
      className={expanded?"detail-drawer contract-expanded":"detail-drawer"}
      role="dialog"
      aria-modal="true"
      aria-label="Карточка договора"
    >
      <header>
        <div>
          <h2>
            {record || importMode
              ? item.number || "Дополнение импортируемого договора"
              : "Новый договор"}
          </h2>
          <p>
            {importMode
              ? "Изменения применяются только к этой строке импорта"
              : initialValue && !record ? "Черновик из окна ИИ · проверьте данные перед сохранением"
              : "Статусы хранятся независимо"}
          </p>
        </div>
        <button type="button" className="secondary small" aria-pressed={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"Свернуть":"Развернуть"}</button>
        <button
          className="icon-button"
          type="button"
          aria-label="Закрыть карточку договора"
          title="Закрыть"
          disabled={saving}
          onClick={requestClose}
        >
          ×
        </button>
      </header>
      <div className="drawer-body">
        {error && <div className="notice error" role="alert" ref={errorPanel} tabIndex={-1}>
          {error}
          {needsRefresh && <button className="secondary small" type="button" disabled={saving} onClick={() => restore()}>Обновить список и историю</button>}
        </div>}
        {companySelectionErrors.length > 0 && <div className="notice warning" role="status">{companySelectionErrors.join(" ")}</div>}
        {!editorAccess.editor && <p className="notice warning" role="status">Редактирование недоступно. Введённые данные сохранены в открытой форме; не закрывайте её, если хотите продолжить после возврата доступа.</p>}
        <p className="registry-save-status" role="status">{progress || (saving ? "Сохраняем договор… Не закрывайте программу." : JSON.stringify(item) !== savedSnapshot ? "Есть несохранённые изменения" : "Карточка без несохранённых изменений")}{workspacePath && <><br />Рабочая папка: {workspacePath}</>}</p>
        <nav className="registry-section-nav" aria-label="Разделы договора">{[["main", "Основное"], ["execution", "Исполнение"], ["payment", "Этапы и оплаты"], ["documents", "Документы"], ["contacts", "Контакты"]].map(([id, label]) => <button className="secondary small" key={id} type="button" onClick={(event) => event.currentTarget.closest(".drawer-body")?.querySelector(`#contract-section-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" })}>{label}</button>)}</nav>
        <fieldset className="registry-editor-fields" disabled={saving || needsRefresh || !editorAccess.editor}>
        {checks.length > 0 && (
          <div className="notice warning">
            <strong>Проверка согласованности</strong>
            {checks.map((check) => (
              <span key={check.code}>{check.message}</span>
            ))}
          </div>
        )}
        <h3 id="contract-section-main">Основное</h3>
        {record?.payload.payments && <p className="help-text">Стороны и заполненные условия связаны с графиком. Изменения цены и сроков оформляйте в разделе «Этапы и оплаты».</p>}
        <div className="form-grid">
          <CompanyNameField
            wide
            required
            label="Юрлицо-исполнитель *"
            value={item.performingLegalEntity}
            companyId={item.performingLegalEntityId}
            disabled={locked("performingLegalEntityId")}
            companies={companies}
            role="ours"
            onChange={(name, id) =>
              setItem((current) => ({
                ...current,
                performingLegalEntity: name,
                performingLegalEntityId: id,
              }))
            }
          />
          <label>
            Номер *
            <input
              value={item.number}
              onChange={(event) => update("number", event.target.value)}
            />
          </label>
          <label>
            Дата
            <input
              type="date"
              value={item.date}
              disabled={locked("date")}
              onChange={(event) => update("date", event.target.value)}
            />
          </label>
          <CompanyNameField
            wide
            required
            label="Заказчик *"
            value={item.customer}
            companyId={item.customerCompanyId}
            disabled={locked("customerCompanyId")}
            companies={companies}
            role="counterparty"
            onChange={(name, id) =>
              setItem((current) => ({
                ...current,
                customer: name,
                customerCompanyId: id,
              }))
            }
          />
          <label className="wide">
            Предмет *
            <textarea
              rows={3}
              value={item.subject}
              onChange={(event) => update("subject", event.target.value)}
            />
          </label>
          <label>
            Отрасль
            <input
              value={item.industry}
              onChange={(event) => update("industry", event.target.value)}
            />
          </label>
          <label>
            Вид услуги
            <input
              value={item.serviceType}
              onChange={(event) => update("serviceType", event.target.value)}
            />
          </label>
          <label className="wide">
            Стандарты, через запятую
            <input
              value={item.standards.join(", ")}
              onChange={(event) =>
                update(
                  "standards",
                  event.target.value
                    .split(",")
                    .map((value) => value.trim())
                    .filter(Boolean),
                )
              }
            />
          </label>
          <label className="wide">
            Состав работ
            <textarea
              rows={3}
              value={item.workScope}
              onChange={(event) => update("workScope", event.target.value)}
            />
          </label>
          <label>
            Роль в договоре
            <input
              value={item.contractRole}
              onChange={(event) => update("contractRole", event.target.value)}
            />
          </label>
          <label>
            Валюта договора<input disabled={locked("currency")} maxLength={3} value={item.currency??""} placeholder="Укажите код" onChange={e=>update("currency",e.target.value.toUpperCase())}/>
          </label>
          <label>
            Первоначальная цена, {currencyLabel(item.currency)}
            <GroupedNumberInput
              min="0"
              value={item.amount}
              disabled={locked("amount")}
              onValueChange={(numberText) => update("amount", moneyValue(numberText))}
            />
          </label>
          <label>
            Стоимость нашей части, {currencyLabel(item.currency)}
            <GroupedNumberInput
              min="0"
              value={item.ourShareAmount}
              disabled={locked("ourShareAmount")}
              onValueChange={(numberText) =>
                update("ourShareAmount", moneyValue(numberText))
              }
            />
          </label>
          <label>
            Ответственный
            <input
              value={item.responsible}
              onChange={(event) => update("responsible", event.target.value)}
            />
          </label>
        </div>
        <h3 id="contract-section-execution">Исполнение</h3>
        <div className="form-grid">
          <label>
            Начало
            <input
              type="date"
              value={item.startDate}
              onChange={(event) => update("startDate", event.target.value)}
            />
          </label>
          <label>
            Окончание
            <input
              type="date"
              value={item.endDate}
              onChange={(event) => update("endDate", event.target.value)}
            />
          </label>
          <label>
            Стадия
            <select
              value={unresolved("stage") ? "" : item.stage}
              onChange={(event) =>
                update("stage", event.target.value as ContractData["stage"])
              }
            >
              {unresolved("stage") && <option value="" disabled>Выберите значение</option>}
              {contractStages.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Ближайшая важная дата
            <input
              type="date"
              value={item.nextImportantDate}
              onChange={(event) =>
                update("nextImportantDate", event.target.value)
              }
            />
          </label>
        </div>
        <h3 id="contract-section-payment">Этапы и оплаты</h3>
        {record && onPayments && !importMode ? <section className="contract-payments-compact">
          <div className="metric-grid">
            <div><span>{!item.payments?"Оплачено по карточке":balance.outstanding===null?"Поступления на сверку":"Чистые поступления"}</span><strong>{formatMoney(parseMoney(item.paidAmount),item.currency||"")}</strong></div>
            <div><span>Осталось получить</span><strong>{balance.outstanding===null?"На сверку":formatMoney(parseMoney(balance.outstanding),item.currency)}</strong></div>
            <div><span>Ближайший открытый срок</span><strong>{date(item.paymentPlannedDate)||"—"}</strong></div>
            <div><span>Последнее поступление</span><strong>{date(item.paymentActualDate)||"—"}</strong></div>
          </div>
          <p>{item.paymentStatus} · Акты · {item.actsStatus}</p>
          <button type="button" className="secondary" disabled={saving || needsRefresh || JSON.stringify(item) !== savedSnapshot} onClick={() => { if (!saveInFlight.current && !needsRefresh) onPayments(record.id); }}>Открыть этапы и оплаты</button>
          {JSON.stringify(item)!==savedSnapshot&&<p className="help-text">Сначала сохраните изменения договора.</p>}
        </section> : !record && !importMode && onPayments ? <p className="help-text">Сохраните договор. В его строке появится ссылка «Этапы и оплаты» для графика и первого поступления.</p> : item.payments ? <p>Поступления и акты учитываются в разделе «Контроль оплат».</p> : <>
        <div className="form-grid">
          <label>
            Статус оплаты
            <select
              value={unresolved("paymentStatus") ? "" : item.paymentStatus}
              onChange={(event) =>
                update(
                  "paymentStatus",
                  event.target.value as ContractData["paymentStatus"],
                )
              }
            >
              {unresolved("paymentStatus") && <option value="" disabled>Выберите значение</option>}
              {paymentStatuses.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Статус актов
            <select
              value={unresolved("actsStatus") ? "" : item.actsStatus}
              onChange={(event) =>
                update(
                  "actsStatus",
                  event.target.value as ContractData["actsStatus"],
                )
              }
            >
              {unresolved("actsStatus") && <option value="" disabled>Выберите значение</option>}
              {actsStatuses.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label>
            Внесено по карточке, {currencyLabel(item.currency)}
            <GroupedNumberInput
              min="0"
              value={item.paidAmount}
              onValueChange={(numberText) =>
                update("paidAmount", moneyValue(numberText))
              }
            />
          </label>
          <label>
            Остаток, {currencyLabel(item.currency)}
            <GroupedNumberInput readOnly value={balance.outstanding??""} />
          </label>
          <label>
            Переплата, {currencyLabel(item.currency)}
            <GroupedNumberInput readOnly value={balance.overpayment??""} />
          </label>
          <label>
            Плановая дата оплаты
            <input
              type="date"
              value={item.paymentPlannedDate}
              onChange={(event) =>
                update("paymentPlannedDate", event.target.value)
              }
            />
          </label>
          <label>
            Фактическая дата оплаты
            <input
              type="date"
              value={item.paymentActualDate}
              onChange={(event) =>
                update("paymentActualDate", event.target.value)
              }
            />
          </label>
        </div>
        </>}
        <EvidenceFields item={item} update={update} original={record?.payload}/>
        <div id="contract-section-documents" />
        {!importMode && (
          <ContractDocumentsEditor
            recordId={recordId}
            currency={item.currency}
            documents={item.documents}
            linked={links}
            onChange={(documents) => update("documents", documents)}
          />
        )}
        <h3 id="contract-section-contacts">Контакты и раскрытие</h3>
        <div className="form-grid">
          <label>Контактное лицо<input value={item.contactName || ""} onChange={(event) => update("contactName", event.target.value)} placeholder="Фамилия, имя, отчество" /></label>
          <label>Должность<input value={item.contactPosition || ""} onChange={(event) => update("contactPosition", event.target.value)} /></label>
          <label>Телефон<input type="tel" value={item.contactPhone || ""} onChange={(event) => update("contactPhone", event.target.value)} placeholder="+7…" /></label>
          <label>Email<input type="email" value={item.contactEmail || ""} onChange={(event) => update("contactEmail", event.target.value)} /></label>
          <label className="wide">Дополнительные сведения о контакте<input value={item.contact} onChange={(event) => update("contact", event.target.value)} placeholder="Свободный комментарий или прежняя запись" /></label>
        </div>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={item.reviewAvailable}
            onChange={(event) =>
              update("reviewAvailable", event.target.checked)
            }
          />{" "}
          Есть отзыв / рекомендация
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={!item.disclosureAllowed}
            onChange={(event) => update("disclosureAllowed", !event.target.checked)}
          />{" "}
          По договору запрещено раскрывать информацию
        </label>
        <div className={`notice ${item.disclosureAllowed ? "success" : "warning"}`}>
          <strong>{item.disclosureAllowed ? "Раскрытие разрешено" : "Конфиденциальный договор"}</strong>
          <span>Внутренний подбор сохраняет реквизиты. Запрет блокирует передачу заказчику.</span>
        </div>
        <fieldset className="disclosure-options">
          <legend>Какие реквизиты разрешено раскрывать</legend>
          <p className="help-text">Выберите, какие сведения можно передавать заказчику. Для каждого файла нужно отдельное подтверждение.</p>
          <label className="checkbox-row"><input type="checkbox" checked={item.discloseCustomer} onChange={(event) => update("discloseCustomer", event.target.checked)} /> Заказчика</label>
          <label className="checkbox-row"><input type="checkbox" checked={item.discloseNumber} onChange={(event) => update("discloseNumber", event.target.checked)} /> Номер договора</label>
          <label className="checkbox-row"><input type="checkbox" checked={item.discloseSubject} onChange={(event) => update("discloseSubject", event.target.checked)} /> Предмет договора</label>
          <label className="checkbox-row"><input type="checkbox" checked={item.discloseAmount} onChange={(event) => update("discloseAmount", event.target.checked)} /> Стоимость</label>
          <label className="checkbox-row"><input type="checkbox" checked={!!item.discloseFiles} onChange={event=>update("discloseFiles",event.target.checked)}/> Проверенные файлы</label>
        </fieldset>
        <label>
          Примечания
          <textarea
            rows={5}
            value={item.notes}
            onChange={(event) => update("notes", event.target.value)}
          />
        </label>
        {record && (
          <div className="history-note">
            <strong>История</strong>
            <span>
              Создано: {new Date(record.createdAt).toLocaleString("ru-RU")}
            </span>
            {history.map((entry) => (
              <span key={entry.id}>
                {entry.action === "created"
                  ? "Создано"
                  : entry.action === "updated"
                    ? "Изменено"
                    : entry.action === "archived"
                      ? "Архивировано"
                      : entry.action === "version-restored"
                        ? "Возвращена версия"
                        : "Восстановлено"}
                : {new Date(entry.createdAt).toLocaleString("ru-RU")}{" "}
                {entry.snapshot && (
                  <button
                    className="link-button"
                    type="button"
                    disabled={saving || needsRefresh || !editorAccess.editor}
                    onClick={() => restore(entry.id)}
                  >
                    Вернуть эту версию
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        </fieldset>
      </div>
      <footer>
        <button
          className="secondary"
          type="button"
          disabled={saving}
          onClick={requestClose}
        >
          Отмена
        </button>
        <button className="primary" type="button" disabled={!editorAccess.editor || saving || needsRefresh || companySelectionErrors.length > 0} onClick={() => void submit()}>
          {submitting ? "Сохраняем…" : "Сохранить договор"}
        </button>
      </footer>
    </aside>
    </DrawerBackdrop>
    {discardConfirmation}
  </>
  );
}

export function ContractDocumentsEditor({
  recordId,
  documents,
  currency,
  linked,
  onChange,
}: {
  recordId: string;
  currency?:string;
  documents: ContractDocument[];
  linked?: ReadonlySet<string>;
  onChange: (items: ContractDocument[]) => void;
}) {
  const update = (id: string, patch: Partial<ContractDocument>) =>
    onChange(
      documents.map((item) => (item.id === id ? { ...item, ...patch,
        ...(Object.keys(patch).some(k=>["type","signedBy","signature","coveredAmount","assignmentId","milestoneId","actDate","customerSignedAt","signatureSource","source","allocations","documentNumber","replacesId"].includes(k))?
          {verifiedAt:undefined,checkedHash:undefined,releaseApproved:false}:{})
      } : item)),
    );
  const addFile = async (document: ContractDocument) => {
    const path = await chooseOpenPath("Выберите документ договора", [
      "pdf",
      "png",
      "jpg",
      "jpeg",
      "doc",
      "docx",
      "xlsx",
    ]);
    if (!path) return;
    const attachment = await copyAttachment(
      path,
      "contract-experience",
      recordId,
    );
    update(document.id, {
      verifiedAt:undefined,checkedHash:undefined,releaseApproved:false,signedBy:undefined,signature:undefined,coveredAmount:undefined,customerSignedAt:undefined,signatureSource:undefined,actDate:undefined,allocations:undefined,
      relativePath: attachment.relativePath,
      fileName: attachment.fileName,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
      mimeType: attachment.mimeType,
    });
  };
  const openFile = async (document: ContractDocument) => {
    if (!document.relativePath) return;
    const workspace = await getWorkspaceInfo();
    const separator = workspace.root.includes("\\") ? "\\" : "/";
    await openPath(
      `${workspace.root}${separator}${document.relativePath.replace(/\//g, separator)}`,
    );
  };
  return (
    <>
      <div className="inline-heading">
        <div>
          <h3>Документы договора</h3>
          <p>
            В ZIP можно включить только проверенные версии с разрешением на передачу.
          </p>
        </div>
        <button
          className="primary"
          type="button"
          onClick={() => onChange([...documents, emptyContractDocument()])}
        >
          Добавить документ
        </button>
      </div>
      {documents.length === 0 && (
        <div className="empty-inline">Документы пока не прикреплены.</div>
      )}
      {documents.map((document) => (
        <CollapsibleEditorBlock
          key={document.id}
          title={document.name?.trim() || document.fileName || `${document.type} · без названия`}
          summary={`${document.type} · ${document.fileName || "Файл не прикреплён"}`}
          defaultExpanded={![document.name, document.comment, document.fileName, document.relativePath].some((value) => value?.trim())}
        >
          {linked?.has(document.id)&&<p className="help-text">Этот файл связан с оплатой или приёмкой. Для замены добавьте новую версию. Разрешение на передачу можно изменить ниже.</p>}
          <div className="document-card-header">
            <select
              aria-label="Тип документа договора"
              disabled={linked?.has(document.id)}
              value={document.type}
              onChange={(event) =>
                update(document.id, {
                  type: event.target.value as ContractDocument["type"],
                })
              }
            >
              <option>Договор</option>
              <option>Акт</option><option>УПД</option><option>Платёж</option><option>ТЗ</option><option>Спецификация</option><option>Приложение</option><option>Допсоглашение</option>
              <option>Отзыв</option>
              <option>Сертификат</option>
              <option>Иное</option>
            </select>
            <button
              className="icon-button danger"
              type="button"
              aria-label={`Удалить ${document.name || document.type}`}
              disabled={linked?.has(document.id)}
              onClick={async () => {
                if (
                  await confirmAction(
                    `Удалить «${document.name || document.type}» из карточки?`,
                  )
                )
                  onChange(documents.filter((item) => item.id !== document.id));
              }}
            >
              ×
            </button>
          </div>
          <div className="form-grid">
            <label className="wide">
              Название
              <input
                value={document.name}
                onChange={(event) =>
                  update(document.id, { name: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Комментарий
              <textarea
                rows={2}
                value={document.comment}
                onChange={(event) =>
                  update(document.id, { comment: event.target.value })
                }
              />
            </label>
          </div>
          <div className="form-grid"><DocumentEvidenceFields item={document} documents={documents} currency={currency} update={patch=>update(document.id,patch)}/></div>
          <div className="document-file">
            {document.fileName ? (
              <span title={document.sha256}>
                ▧ {document.fileName}
                {document.sizeBytes
                  ? ` · ${(document.sizeBytes / 1024 / 1024).toFixed(1)} МБ`
                  : ""}
              </span>
            ) : (
              <span className="muted">Файл не прикреплён</span>
            )}
            <div className="button-row">
              {document.relativePath && (
                <button
                  className="secondary small"
                  type="button"
                  onClick={() => void openFile(document)}
                >
                  Открыть
                </button>
              )}
              <button
                className="secondary small"
                type="button"
                disabled={linked?.has(document.id) && !!document.relativePath}
                onClick={() => void addFile(document)}
              >
                {document.fileName ? "Заменить файл" : "Добавить файл"}
              </button>
            </div>
          </div>
        </CollapsibleEditorBlock>
      ))}
    </>
  );
}
