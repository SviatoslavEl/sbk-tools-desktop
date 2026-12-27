import { confirmAction } from "../../lib/confirmAction";
import { refreshRestoredRegistry, useRegistryHistory } from "../contracts/useRegistryHistory";
import { useDrawerError } from "../../hooks/useDrawerError";
import { selectableCell } from "../../components/selectableCell";
import { RegistryIcon } from "../contracts/RegistryIcon";
import { DateFilter } from "../../components/DateFilter";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { useViewState } from "../../hooks/useViewState";
import type { IntelligenceHandoff } from "../intelligence/workbenchTypes";
import { openDocumentPath as openPath } from "../../lib/networkDiagnostics";
import { ConfirmDialog, Dialog } from "../../components/Dialog";
import { DrawerBackdrop } from "../../components/DrawerBackdrop";
import { CollapsibleEditorBlock } from "../../components/CollapsibleEditorBlock";
import { SortableHeader } from "../../components/SortableHeader";
import { useRecords } from "../../hooks/useRecords";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import { parseCsv, toCsv } from "../../lib/csv";
import {
  clearImportRowIssues,
  currentImportReviewIndex,
  importProblemRows,
  missingImportFields,
  nextImportProblemIndex,
  replaceImportReviewRow,
  type ImportRequiredField,
} from "../../lib/importReview";
import { chooseOpenPath, chooseSavePath } from "../../lib/files";
import { compareSortValues, toggleSort, type SortDirection } from "../../lib/tableSort";
import { staffBasisTone } from "../../lib/statusTone";
import { VersionHistory } from "../../components/VersionHistory";
import {
  copyAttachment,
  createRegistryArchive,
  discardStagedAttachments,
  getWorkspaceInfo,
  importRecordsAtomic,
  updateRecordsAtomic,
  listRecords, writeTextFile,
  readTextFile,
  readXlsx,
  writeXlsx,
  type StoredRecord,
} from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import {
  cooperationBases,
  currentStaffDocuments,
  emptyOrganizationalAssignment,
  emptyStaff,
  emptyStaffDocument,
  primaryAssignment,
  staffAssignments,
  workStatuses,
  type OrganizationalAssignment,
  type StaffData,
  type StaffDocument,
} from "./types";
import {
  documentExpiry,
  staffRequirements,
  staffAttachmentSummary,
  urgentDocument,
  type ExpiryCategory,
} from "./requirements";
import {
  detectStaffMapping,
  formatStaffList,
  mapStaffRows,
  maxStaffExperienceYears,
  staffImportFields,
  validStaffExperience,
  type StaffImportMapping,
} from "./import";
import { compileTerms, prepareTerms } from "../search/terms";
import { CertificateRegistry, TeamBuilder, type StaffFocus } from "./CertificateRegistry";
import { employerDays, staffingCalendar } from "./team";
import "./certificateRegistry.css";
import type { ProcurementData } from "../procurement/types";
import { watchWorkspaceRead } from "../../lib/workspaceRefresh";
import { isCredentialLabel, isProfessionalCertificate, documentMatches, staffWarnings, staffSearchText, matchStaff, matchesStaffAssignmentFilters, type StaffSelectionCriteria } from "./selection";
import { assignmentCheck, calendarDate, filteredAssignments } from "./selection";
import { editDocument, isExtension, newCertificateVersion, preserveManualRenewals, resetOwnerProofs } from "./certificateVersions";
import { mergeImportedStaffData, zeroExperienceConflict, type StaffUpdateReview } from "./importUpdate";
import { StaffSelectionDocuments, staffDocumentNumber } from "./StaffSelectionDocuments";
import { pruneStaffDocumentSelection, selectedStaffAttachmentPaths } from "./documentSelection";
import { staffEmailHint, validateStaffEmail } from "./emailValidation";
import { StaffReadCard } from "./StaffReadCard";
import { StaffOptionalDateField } from "./StaffOptionalDateField";
import { useRegistryColumnWidths } from "../contracts/RegistryColumnWidths";
import { RegistryTableView, useRegistryColumns, type RegistryColumn } from "../contracts/RegistryTableView";
import { RegistryExportMenu } from "../contracts/RegistryExportMenu";
import { RegistryCellText, RegistryScrollHint } from "../contracts/RegistryOverviewCells";
import "../contracts/registry.css";
import {
  applyStaffImportOverrides,
  buildStaffImportOverride,
  hasStaffImportOverride,
  unconfirmedStaffImportIssues,
  type StaffImportOverride,
} from "./importOverrides";

const date = (value: string) =>
  value ? new Date(`${value}T00:00:00`).toLocaleDateString("ru-RU") : "—";
type StaffSortKey = "name" | "legalEntity" | "department" | "position" | "basis" | "status" | "qualification" | "document" | "readiness";
const categoryLabels: Record<StaffDocument["category"], string> = {
  education: "Образование и дипломы",
  certificate: "Сертификаты",
  contract: "Договоры",
  permit: "Удостоверения и допуски",
  other: "Прочие документы",
};

const expiryLabels: Record<ExpiryCategory, string> = {
  expired: "Истёк",
  expiring: "Истекает",
  valid: "Действует",
  unlimited: "Бессрочный",
  missing: "Нет срока",
};
const criteriaNames:Record<keyof StaffSelectionCriteria,string>={
  procurementTitle:"Закупка",keywords:"Слова",legalEntity:"Юрлицо",department:"Отдел",position:"Должность",status:"Статус",
  minExperienceYears:"Стаж от",maxHourlyRate:"Ставка до",location:"Город",travelRequired:"Командировки",availableFrom:"Доступен с",
  availableTo:"Доступен до",validDocumentsOnly:"Весь комплект действителен",disclosureOnly:"Для заявки",certificateMode:"Сертификат",
  certificateQuery:"Название",educationRequired:"С образованием",educationQuery:"Образование",cooperationMode:"Основание",onDate:"Дата",issuer:"Эмитент",
};
const valueLabels:Record<string,string>={"in-house":"Штат выбранного юрлица","part-time":"Совместители",any:"Любой",valid:"Действующий"};
export const normalizeStaffData = (payload: StaffData): StaffData => {
  const source = {
    ...emptyStaff(),
    ...structuredClone(payload),
    skills: payload.skills || [],
    documents: payload.documents || [],
    additionalSpecializations: payload.additionalSpecializations || [],
    competencies: payload.competencies || [],
    industries: payload.industries || [],
  };
  return { ...source, organizationalAssignments: staffAssignments(source) };
};

export function mergeStaffImportUpdate(previous: StaffData, imported: StaffData, mapping: StaffImportMapping, sourceRow?: readonly string[], review?: StaffUpdateReview): StaffData {
  return normalizeStaffData(mergeImportedStaffData(previous, imported, mapping, sourceRow, review));
}
const requiredStaffImportFields: ImportRequiredField<StaffData>[] = [
  { key: "fullName", label: "ФИО", missing: (item) => !item.fullName.trim() },
  {
    key: "legalEntity",
    label: "Юрлицо",
    missing: (item) => !primaryAssignment(item).legalEntity.trim(),
  },
  {
    key: "department",
    label: "Отдел",
    missing: (item) => !primaryAssignment(item).department.trim(),
  },
  {
    key: "position",
    label: "Должность",
    missing: (item) => !primaryAssignment(item).position.trim(),
  },
  {
    key: "engagementOther",
    label: "Пояснение основания «Иное»",
    missing: (item) =>
      primaryAssignment(item).engagementType === "Иное" &&
      !primaryAssignment(item).engagementOther.trim(),
  },
];

const registryColumns: (RegistryColumn & { key: StaffSortKey; width: number; heading?: string })[] = [
  { key: "name", label: "ФИО", compact: true, width: 184 },
  { key: "legalEntity", label: "Юрлицо", compact: false, width: 154 },
  { key: "department", label: "Отдел", compact: false, width: 144 },
  { key: "position", label: "Должность", heading: "Должность / роль", compact: true, width: 99 },
  { key: "basis", label: "Основание", compact: true, width: 113 },
  { key: "status", label: "Статус", compact: false, width: 124 },
  { key: "qualification", label: "Квалификация", compact: false, width: 170 },
  { key: "document", label: "Документы", heading: "Самый срочный документ", compact: false, width: 170 },
  { key: "readiness", label: "Полнота карточки", compact: true, width: 104 },
];

export function StaffRegistry({ openRecordId, onRecordOpened, intelligenceHandoff, onIntelligenceHandoffConsumed }: { openRecordId?: string; onRecordOpened?: () => void; intelligenceHandoff?: Extract<IntelligenceHandoff, { destination: "staff" }>; onIntelligenceHandoffConsumed?: () => void } = {}) {
  const tableColumns = useRegistryColumns("staff", registryColumns);
  const sizing = useRegistryColumnWidths("staff", registryColumns, tableColumns.selected);
  const workspaceAccess = useWorkspaceAccess();
  const readOnly = !workspaceAccess.editor;
  const store = useRecords<StaffData>("staff");
  const settings = useRecords<{ expiryDays?: 30 | 60 | 90 }>("settings");
  const expiryDays =
    settings.records.find((record) => record.title === "application")?.payload
      .expiryDays || 60;
  const [search, setSearch] = useViewState("staff.search", "");
  const [basisFilter, setBasisFilter] = useViewState("staff.basis", "");
  const [statusFilter, setStatusFilter] = useViewState("staff.status", "");
  const [legalEntityFilter, setLegalEntityFilter] = useViewState("staff.legalEntity", "");
  const [departmentFilter, setDepartmentFilter] = useViewState("staff.department", "");
  const [expiryFilter, setExpiryFilter] = useViewState<
    "" | ExpiryCategory | "no-document"
  >("staff.expiry", "");
  const [editing, setEditingRecord] = useState<
    StoredRecord<StaffData> | "new" | null
  >(null);
  const [viewingCard, setViewingCard] = useState(false);
  const [focus, setFocus] = useState<StaffFocus>();
  const [intelligenceSeed, setIntelligenceSeed] = useState<{ id: string; data: StaffData } | null>(null);
  const consumedIntelligence = useRef("");
  const setEditing = (record: StoredRecord<StaffData> | "new" | null, target?:StaffFocus) => {
    setFocus(target);
    setIntelligenceSeed(null);
    if (record !== null) setViewingCard(readOnly);
    setEditingRecord(record);
  };
  useEffect(() => {
    if (!intelligenceHandoff || consumedIntelligence.current === intelligenceHandoff.id || editing || readOnly) return;
    consumedIntelligence.current = intelligenceHandoff.id;
    setIntelligenceSeed({ id: intelligenceHandoff.id, data: structuredClone(intelligenceHandoff.data) });
    setViewingCard(false);
    setEditingRecord("new");
    onIntelligenceHandoffConsumed?.();
  }, [intelligenceHandoff, editing, readOnly, onIntelligenceHandoffConsumed]);
  useEffect(() => {
    if (!openRecordId || store.loading || store.error || editing) return;
    const record = store.records.find((entry) => entry.id === openRecordId);
    if (record) { setViewingCard(readOnly); setEditingRecord(record); onRecordOpened?.(); }
  }, [openRecordId, store.loading, store.error, store.records, editing, readOnly, onRecordOpened]);
  const [archiving, setArchiving] = useState<StoredRecord<StaffData> | null>(
    null,
  );
  const [importRows, setImportRows] = useState<StaffData[] | null>(null);
  const [importMode, setImportMode] = useState<"add" | "update">("add");
  const [importEditingIndex, setImportEditingIndex] = useState<number | null>(
    null,
  );
  const [importReviewIndex, setImportReviewIndex] = useState<number | null>(null);
  const [importOverrides, setImportOverrides] = useState<
    Map<number, StaffImportOverride>
  >(new Map());
  const [importReport, setImportReport] = useState<string | null>(null);
  const [zeroDecisions, setZeroDecisions] = useState(new Map<string, "keep" | "replace">());
  const [importSourceIssues, setImportSourceIssues] = useState<string[]>([]);
  const [confirmedImportIssues, setConfirmedImportIssues] = useState<
    Set<string>
  >(new Set());
  const [importSource, setImportSource] = useState<{
    headers: string[];
    rows: string[][];
    mapping: StaffImportMapping;
  } | null>(null);
  const [importDefaults, setImportDefaults] = useState({
    legalEntity: "",
    department: "",
    basis: "Трудовой договор" as StaffData["basis"],
    status: "Не указано" as StaffData["status"],
  });
  const [selectionOpen, setSelectionOpen] = useState(false);
  const [sort, setSort] = useViewState<{ key: StaffSortKey; direction: SortDirection }>("staff.sort", { key: "department", direction: "asc" });
  const [selectedStaff, setSelectedStaff] = useState<Set<string>>(new Set());
  const [selectedRegistryStaff, setSelectedRegistryStaff] = useState<Set<string>>(new Set());
  const [bulkArchiveIds, setBulkArchiveIds] = useState<string[]>([]);
  const [selectedDocumentKeys, setSelectedDocumentKeys] = useState<Set<string>>(new Set());
  const selectionZipPending = useRef(false);
  const [selectionZipExporting, setSelectionZipExporting] = useState(false);
  const [registryMode, setMode] = useViewState<"people"|"certificates">("staff.mode","people");
  const defaultCriteria:StaffSelectionCriteria={
      procurementTitle: "",
      keywords: "",
      legalEntity: "",
      department: "",
      position: "",
      status: "",
      minExperienceYears: 0,
      maxHourlyRate: 0,
      location: "",
      travelRequired: false,
      availableFrom: "",
      availableTo: "",
      validDocumentsOnly: false,
      disclosureOnly: true,
      certificateMode: "",
      certificateQuery: "",
      educationRequired: false,
      educationQuery: "",
      cooperationMode: "",
    };
  const [selectionCriteria, setSelectionCriteria]=useViewState("staff.selection",defaultCriteria);
  const [exclusions,setExclusions]=useState(false);
  const [calendar,setCalendar] = useState<StoredRecord<ProcurementData>[] | "failed" | null>(null);
  useEffect(() => {
    if (!selectionOpen) { setCalendar(null); return; }
    return watchWorkspaceRead(() => listRecords<ProcurementData>("procurement"), setCalendar,
      () => setCalendar("failed"), () => setCalendar(null));
  }, [selectionOpen]);
  const start = selectionCriteria.availableFrom || selectionCriteria.availableTo || selectionCriteria.onDate || new Date().toLocaleDateString("sv-SE");
  const end = selectionCriteria.availableTo || start;
  const plans = useMemo(() => staffingCalendar(Array.isArray(calendar) ? calendar : [], start, end), [calendar,start,end]);
  const normalizedRecords = useMemo(
    () =>
      store.records.map((record) => ({
        ...record,
        payload: normalizeStaffData(record.payload),
      })),
    [store.records],
  );

  const referenceDate = selectionCriteria.onDate || new Date().toLocaleDateString("sv-SE");
  const referenceDay = useMemo(()=>calendarDate(referenceDate) ? new Date(referenceDate+"T12:00:00") : new Date(),[referenceDate]);
  const assignmentFilters=useMemo(()=>({ legalEntity:legalEntityFilter,department:departmentFilter,basis:basisFilter,status:statusFilter }),
    [legalEntityFilter,departmentFilter,basisFilter,statusFilter]);
  const visibleAssignment = (item:StaffData) => {
    const jobs=filteredAssignments(item,assignmentFilters);
    const current=jobs.filter(j=>assignmentCheck(j,referenceDate).active);
    return current.find(j=>j.isPrimary)||current[0]||jobs.find(j=>j.isPrimary)||jobs[0]||primaryAssignment(item);
  };
  const prepared=useMemo(()=>new Map(normalizedRecords.map(record=>[record.id,prepareTerms(staffSearchText(record.payload))])),[normalizedRecords]);
  const checkQuery=useMemo(()=>compileTerms(search),[search]);
  const filtered = useMemo(
    () =>
      normalizedRecords
        .filter((record) => {
          const item = record.payload;
          const matches = checkQuery(prepared.get(record.id)!).kind==="exact";
          const categories = currentStaffDocuments(item.documents).map((document) =>
            documentExpiry(document, expiryDays,referenceDay),
          );
          const expiryMatches =
            !expiryFilter ||
            (expiryFilter === "no-document"
              ? item.documents.length === 0
              : categories.includes(expiryFilter));
          return (
            matches &&
            matchesStaffAssignmentFilters(item, { legalEntity: legalEntityFilter, department: departmentFilter, basis: basisFilter, status: statusFilter }) &&
            expiryMatches
          );
        })
        .sort((leftRecord, rightRecord) => {
          const value = (record: StoredRecord<StaffData>) => {
            const item = record.payload;
            const assignment = visibleAssignment(item);
            const urgent = urgentDocument(item.documents, expiryDays,referenceDay);
            const requirements = staffRequirements(item, expiryDays,referenceDay);
            return {
              name: item.fullName,
              legalEntity: assignment.legalEntity,
              department: `${assignment.department}\u0000${item.fullName}`,
              position: assignment.position || item.role,
              basis: assignment.engagementType,
              status: assignment.status,
              qualification: item.primarySpecialization || item.qualification,
              document: urgent?.document.expiresDate || "9999-12-31",
              readiness: requirements.met / Math.max(1, requirements.total),
            }[sort.key];
          };
          return compareSortValues(value(leftRecord), value(rightRecord), sort.direction);
        }),
    [
      normalizedRecords,
      prepared, checkQuery, referenceDay, assignmentFilters,
      legalEntityFilter,
      departmentFilter,
      basisFilter,
      statusFilter,
      expiryFilter,
      expiryDays,
      sort,
    ],
  );
  const legalEntities = [
    ...new Set(
      normalizedRecords
        .flatMap((record) =>
          staffAssignments(record.payload).map((entry) => entry.legalEntity),
        )
        .filter(Boolean),
    ),
  ].sort();
  const departments = [
    ...new Set(
      normalizedRecords
        .flatMap((record) =>
          staffAssignments(record.payload).map((entry) => entry.department),
        )
        .filter(Boolean),
    ),
  ].sort();
  const positions = [
    ...new Set(
      normalizedRecords
        .flatMap((record) =>
          staffAssignments(record.payload).map((entry) => entry.position),
        )
        .filter(Boolean),
    ),
  ].sort();
  const locations = [
    ...new Set(
      normalizedRecords
        .map((record) => record.payload.location)
        .filter(Boolean),
    ),
  ].sort();
  const evaluated=useMemo(()=>normalizedRecords.map(record=>({record,match:matchStaff(record.payload,selectionCriteria)})),[normalizedRecords,selectionCriteria]);
  const staffMatches=useMemo(()=>evaluated.filter(entry=>entry.match.eligible)
    .sort((a,b)=>b.match.score-a.match.score),[evaluated]);
  const excluded=evaluated.filter(entry=>!entry.match.eligible);
  const limits=new Map<string,number>();
  for(const entry of excluded)for(const reason of entry.match.reasons)limits.set(reason,(limits.get(reason)??0)+1);
  const permitted=({payload}:StoredRecord<StaffData>)=>payload.disclosureAllowed===true && !payload.documents?.some(d=>d.disclosureBlocked);
  const eligible=staffMatches.filter(({record})=>permitted(record));
  useEffect(() => {
    const visible = new Set(eligible.map(({ record }) => record.id));
    setSelectedStaff(
      (current) => new Set([...current].filter((id) => visible.has(id))),
    );
  }, [staffMatches]);
  const selectedStaffRecords = useMemo(() => staffMatches.filter(({ record }) => permitted(record)&&selectedStaff.has(record.id)).map(({ record }) => record), [staffMatches, selectedStaff]);
  const selectedStaffFiles = selectedStaffAttachmentPaths(selectedStaffRecords, selectedDocumentKeys);
  useEffect(() => {
    setSelectedDocumentKeys((current) => {
      const next = pruneStaffDocumentSelection(selectedStaffRecords, current);
      return next.size === current.size ? current : next;
    });
  }, [selectedStaffRecords]);
  const documentCount = normalizedRecords.reduce(
    (sum, record) => sum + currentStaffDocuments(record.payload.documents).length,
    0,
  );
  const expiringCount = useMemo(() => normalizedRecords.reduce(
    (count, record) => count + currentStaffDocuments(record.payload.documents).filter(
      document => documentExpiry(document, expiryDays, referenceDay) === "expiring",
    ).length, 0,
  ), [normalizedRecords, expiryDays, referenceDay]);

  const selectedRegistryRecords = normalizedRecords.filter((record) => selectedRegistryStaff.has(record.id));
  useEffect(() => {
    setSelectedRegistryStaff((current) => {
      const next = new Set([...current].filter((id) => normalizedRecords.some((record) => record.id === id)));
      return next.size === current.size ? current : next;
    });
  }, [normalizedRecords]);
  const currentSelection=async (chosen:StoredRecord<StaffData>[])=>{
    if(!chosen.length||chosen.some(r=>!permitted(r))) {
      window.alert("Выбраны карточки или файлы без разрешения на включение в заявку. Снимите отметки.");
      return false;
    }
    const current=new Map((await listRecords<StaffData>("staff")).map(r=>[r.id,r]));
    if(chosen.some(r=>{
      const latest=current.get(r.id);
      return !latest || latest.archived || latest.updatedAt!==r.updatedAt || !permitted(latest);
    })){
      window.alert("Карточки или разрешения изменились. Обновите список и проверьте выбор.");
      return false;
    }
    return true;
  };
  const exportSelection = async () => {
    if (!selectedRegistryRecords.length) return;
    const path=await chooseSavePath("Экспорт кадров","кадры.csv",["csv"]);
    if (!path || !await currentSelection(selectedRegistryRecords))return;
    await writeTextFile(path,
      toCsv(
        [
          "ФИО",
          "Юрлицо",
          "Отдел",
          "Должность",
          "Основание",
          "Статус",
          "Основная специализация",
          "Компетенции",
          "Отрасли",
          "Телефон",
          "Email",
          "Стаж",
          "Документов",
        ],
        selectedRegistryRecords.map(({ payload: item }) => {
          const assignment = visibleAssignment(item);
          return [
            item.fullName,
            assignment.legalEntity,
            assignment.department,
            assignment.position || item.role,
            assignment.engagementType,
            assignment.status,
            item.primarySpecialization || item.qualification,
            formatStaffList(item.competencies),
            formatStaffList(item.industries),
            item.phone,
            item.email,
            item.experienceYears || item.experienceConfirmedZero ? item.experienceYears : "",
            currentStaffDocuments(item.documents).length,
          ];
        }),
      ),
    );
  };
  const exportXlsx = async () => {
    if (!selectedRegistryRecords.length) return;
    const path = await chooseSavePath("Экспорт кадров в Excel", "кадры.xlsx", [
      "xlsx",
    ]);
    if (!path || !await currentSelection(selectedRegistryRecords)) return;
    await writeXlsx(path, {
      sheetName: "Кадры",
      rows: [
        [
          "ФИО",
          "Юрлицо",
          "Отдел",
          "Должность",
          "Основание",
          "Статус",
          "Основная специализация",
          "Компетенции",
          "Отрасли",
          "Телефон",
          "Email",
          "Стаж",
        ],
        ...selectedRegistryRecords.map(({ payload: item }) => {
          const assignment = visibleAssignment(item);
          return [
            item.fullName,
            assignment.legalEntity,
            assignment.department,
            assignment.position || item.role,
            assignment.engagementType,
            assignment.status,
            item.primarySpecialization || item.qualification,
            formatStaffList(item.competencies),
            formatStaffList(item.industries),
            item.phone,
            item.email,
            item.experienceYears || item.experienceConfirmedZero ? String(item.experienceYears) : "",
          ];
        }),
      ],
    });
  };
  const exportArchive = async (
    recordIds = selectedRegistryRecords.map((record) => record.id),
    attachmentPaths?: string[],
  ) => {
    if (!recordIds.length) return window.alert("Нет сотрудников для экспорта.");
    const selected = new Set(recordIds);
    const chosen=normalizedRecords.filter(r=>selected.has(r.id));
    if(chosen.length!==selected.size||chosen.some(r=>!permitted(r)))return window.alert("Запрет раскрытия. Снимите отметки с закрытых карточек.");
    const path = await chooseSavePath(
      attachmentPaths ? "Подбор кадров и выбранные файлы" : "Кадры и все документы",
      "кадры-с-документами.zip",
      ["zip"],
    );
    if (!path) return;
    try {
      if(!await currentSelection(chosen))return;
      const result = await createRegistryArchive("staff", path, recordIds, attachmentPaths);
      window.alert(`Архив создан: ${result.fileName}`);
    } catch (reason) {
      window.alert(`Не удалось создать архив: ${String(reason)}`);
    }
  };
  const exportSelectedDocuments = async () => {
    if (selectionZipPending.current || !selectedStaffRecords.length || !selectedStaffFiles.length) return;
    selectionZipPending.current = true;
    setSelectionZipExporting(true);
    try {
      await exportArchive(selectedStaffRecords.map((record) => record.id), selectedStaffFiles);
    } catch (reason) {
      window.alert(`Не удалось создать архив: ${String(reason)}`);
    } finally {
      selectionZipPending.current = false;
      setSelectionZipExporting(false);
    }
  };
  const exportStaffSelection = async () => {
    const selected = eligible.filter(({ record }) =>
      selectedStaff.has(record.id),
    );
    if (!selected.length)
      return window.alert("Отметьте хотя бы одного сотрудника.");
    const path = await chooseSavePath(
      "Подбор кадров в Excel",
      "подбор-кадров.xlsx",
      ["xlsx"],
    );
    if (!path || !await currentSelection(selected.map(({record})=>record))) return;
    await writeXlsx(path, {
      sheetName: "Подбор кадров",
      rows: [
        [
          "Закупка",
          "ФИО",
          "Релевантность поиска",
          "Юрлицо",
          "Отдел",
          "Должность",
          "Стаж",
          "Специализация",
          "Почему подходит",
        ],
        ...selected.map(({ record, match }) => {
          const item = record.payload;
          const assignment =
            staffAssignments(item).find(
              (entry) => entry.id === match.assignmentId,
            ) || primaryAssignment(item);
          return [
            selectionCriteria.procurementTitle,
            item.fullName,
            String(match.score),
            assignment.legalEntity,
            assignment.department,
            assignment.position,
            item.experienceYears || item.experienceConfirmedZero ? String(item.experienceYears) : "",
            item.primarySpecialization || item.qualification,
            match.reasons.join("; "),
          ];
        }),
      ],
    });
  };

  const openImport = async (mode: "add" | "update" = "add") => {
    const path = await chooseOpenPath("Импорт кадров", ["csv", "xlsx"]);
    if (!path) return;
    setImportMode(mode);
    setZeroDecisions(new Map());
    const [headers, ...rows] = path.toLowerCase().endsWith(".xlsx")
      ? (await readXlsx(path)).rows
      : parseCsv(await readTextFile(path));
    const mapping = detectStaffMapping(headers);
    const parsed = mapStaffRows(rows, mapping, importDefaults);
    setImportSource({ headers, rows, mapping });
    setImportRows(parsed.items);
    setImportReviewIndex(null);
    setImportSourceIssues(parsed.issues);
    setConfirmedImportIssues(new Set());
    setImportOverrides(new Map());
    setImportReport(null);
  };

  const mergeImportDrafts = (items: StaffData[], issues: string[]) => {
    setImportRows(applyStaffImportOverrides(items, importOverrides));
    setImportSourceIssues(
      unconfirmedStaffImportIssues(issues, confirmedImportIssues),
    );
  };

  const reparseStaffImport = (
    mapping = importSource?.mapping,
    defaults = importDefaults,
  ) => {
    if (!importSource || !mapping) return [];
    return mapStaffRows(importSource.rows, mapping, defaults).items;
  };

  const updateStaffImportRow = (
    index: number,
    field:
      | "fullName"
      | "legalEntity"
      | "department"
      | "position"
      | "engagementOther",
    value: string,
  ) => {
    setImportReviewIndex(index);
    setImportRows((current) => {
      if (!current?.[index]) return current;
      const source = current[index];
      let edited = source;
      if (field === "fullName") edited = { ...source, fullName: value };
      else {
        const assignments = staffAssignments(source);
        const primary =
          assignments.find((entry) => entry.isPrimary) || assignments[0];
        const organizationalAssignments = assignments.map((entry) =>
          entry.id === primary.id ? { ...entry, [field]: value } : entry,
        );
        edited = {
          ...source,
          organizationalAssignments,
          ...(field === "position" ? { role: value } : {}),
          ...(field === "engagementOther" ? { basisOther: value } : {}),
        };
      }
      const baseline = reparseStaffImport()[index] || source;
      const override = buildStaffImportOverride(baseline, edited);
      setImportOverrides((existing) => {
        const next = new Map(existing);
        if (hasStaffImportOverride(override)) next.set(index, override);
        else next.delete(index);
        return next;
      });
      return replaceImportReviewRow(current, index, edited);
    });
    setImportReport(null);
  };

  const importDataRows = importSource?.rows.filter((row) => row.some((cell) => cell.trim())) || [];
  const staffUpdateTarget = (item: StaffData) => {
    let candidates = normalizedRecords.filter((record) => record.payload.fullName.trim().toLocaleLowerCase("ru-RU") === item.fullName.trim().toLocaleLowerCase("ru-RU"));
    if (item.birthDate) candidates = candidates.filter((record) => record.payload.birthDate === item.birthDate);
    if (candidates.length !== 1) throw new Error(`${candidates.length ? "Найдено несколько кадровых карточек" : "Сотрудник не найден"}. Уточните ФИО и дату рождения.`);
    return candidates[0];
  };
  // A decision applies only to this source row and this version of the matched person.
  const decisionKey = (previous: StoredRecord<StaffData>, index: number) =>
    JSON.stringify([index, previous.id, previous.updatedAt, previous.payload.experienceYears, importSource?.mapping.experienceYears]);
  const staffUpdate = (item: StaffData, index: number) => {
    const previous = staffUpdateTarget(item);
    const payload = mergeStaffImportUpdate(previous.payload, item, importSource?.mapping || detectStaffMapping([]), importDataRows[index], {
      manual: importOverrides.get(index)?.fields,
      zeroDecision: zeroDecisions.get(decisionKey(previous, index)),
    });
    return { id: previous.id, title: payload.fullName, payload };
  };
  const staffImportProblems = importRows
    ? importProblemRows(importRows, (item, index) => {
        const issues = (importMode === "add" ? missingImportFields(item, requiredStaffImportFields) : item.fullName.trim() ? [] : [{ label: "ФИО" }]).map(
          (field) => `Не заполнено: ${field.label}`,
        );
        if (importMode === "update" && item.fullName.trim()) {
          try { staffUpdate(item, index); }
          catch (reason) { issues.push(reason instanceof Error ? reason.message : String(reason)); }
        }
        issues.push(
          ...importSourceIssues
            .filter((issue) => issue.startsWith(`Строка ${index + 2}:`))
            .map((issue) => issue.replace(/^Строка \d+:\s*/, "")),
        );
        if (
          importRows.some(
            (other, otherIndex) =>
              otherIndex < index &&
              other.fullName.trim().toLowerCase() ===
                item.fullName.trim().toLowerCase() &&
              other.birthDate === item.birthDate,
          )
        )
          issues.push("Сотрудник повторяется внутри импортируемого файла");
        if (
          importMode === "add" &&
          normalizedRecords.some(
            (record) =>
              record.payload.fullName.toLowerCase() ===
                item.fullName.toLowerCase() &&
              record.payload.birthDate === item.birthDate,
          )
        )
          issues.push("Такая карточка уже есть в реестре");
        return issues;
      })
    : [];
  useEffect(() => {
    if (importRows && importReviewIndex === null && staffImportProblems[0])
      setImportReviewIndex(staffImportProblems[0].index);
  }, [importRows, importReviewIndex, staffImportProblems]);
  const staffImportReview = (() => {
    const index = currentImportReviewIndex(
      importReviewIndex,
      staffImportProblems.map((entry) => entry.index),
      importRows?.length || 0,
    );
    if (index == null || !importRows?.[index]) return null;
    const problem = staffImportProblems.find((entry) => entry.index === index);
    return { index, item: importRows[index], issues: problem?.issues || [] };
  })();

  const commitImport = async () => {
    if (!importRows) return;
    const errors: string[] = [...importSourceIssues];
    const keys = new Set<string>();
    for (const [index, item] of importRows.entries()) {
      if (!validStaffExperience(item.experienceYears)) errors.push("Строка " + (index + 2) + ": проверьте стаж.");
      const assignment = primaryAssignment(item);
      if (importMode === "add" && (
        !item.fullName || !item.role || !assignment.legalEntity || !assignment.department ||
        (assignment.engagementType === "Иное" && !assignment.engagementOther)
      ))
        errors.push(
          `Строка ${index + 2}: нужны ФИО, должность, юрлицо, отдел и пояснение для «Иное»`,
        );
      const key = `${item.fullName.trim().toLowerCase()}|${item.birthDate}`;
      if (keys.has(key))
        errors.push(`Строка ${index + 2}: дубль внутри файла ${item.fullName}`);
      keys.add(key);
      const duplicate = normalizedRecords.some(
        (record) =>
          record.payload.fullName.toLowerCase() ===
            item.fullName.toLowerCase() &&
          record.payload.birthDate === item.birthDate,
      );
      if (duplicate && importMode === "add")
        errors.push(
          `Строка ${index + 2}: дубль существующей карточки ${item.fullName}`,
        );
    }
    if (errors.length) {
      setImportReport(
        `Импорт отменён: ${errors.length} ошибок. Реестр не изменён.\n${errors.slice(0, 12).join("\n")}`,
      );
      return;
    }
    try {
      if (importMode === "update") {
        const updates = importRows.map((item, index) => {
          try { return staffUpdate(item, index); }
          catch (reason) { throw new Error(`Строка ${index + 2}: ${reason instanceof Error ? reason.message : String(reason)}`); }
        });
        await updateRecordsAtomic("staff", updates);
      } else {
        await importRecordsAtomic("staff", importRows.map((item) => ({ id: crypto.randomUUID(), title: item.fullName, payload: item })));
      }
      await store.reload();
      setImportRows(null);
      setImportSource(null);
      setImportSourceIssues([]);
    } catch (reason) {
      setImportReport(`Пакет не сохранён: ${String(reason)}`);
    }
  };

  return (
    <div className="module-stack registry-module staff-list">
      <div className="stats-row registry-stats-compact">
        <div className="staff-controls" role="group" aria-label="Вид кадрового реестра">
          <button type="button" className={registryMode==="people"?"primary small":"secondary small"} aria-pressed={registryMode==="people"} onClick={()=>setMode("people")}>Люди</button>
          <button type="button" className={registryMode==="certificates"?"primary small":"secondary small"} aria-pressed={registryMode==="certificates"} onClick={()=>setMode("certificates")}>Сертификаты</button>
        </div>
        <div className="stat" data-tone="primary">
          <RegistryIcon name="people" />
          <span>Людей в реестре</span>
          <strong>{normalizedRecords.length}</strong>
        </div>
        <div className="stat" data-tone="blue">
          <RegistryIcon name="files" />
          <span>Документов</span>
          <strong>{documentCount}</strong>
        </div>
        <div className="stat" data-tone="amber">
          <RegistryIcon name="clock" />
          <span title={`Документы со сроком окончания в ближайшие ${expiryDays} дней, включая выбранную дату`}>Скоро истекают</span>
          <strong>{expiringCount}</strong>
        </div>
      </div>
      {readOnly && (
        <div className="notice warning">
          <strong>Режим просмотра</strong>
          <span>{workspaceAccess.message}</span>
        </div>
      )}
      <div className="registry-toolbar">
        <label className="search-box"><RegistryIcon name="search" />
          <span>Поиск</span>
          <input
            title="ФИО, юрлицо, сертификат или номер" placeholder="ФИО, юрлицо, сертификат или номер"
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
          <span>Отдел</span>
          <select
            value={departmentFilter}
            onChange={(event) => setDepartmentFilter(event.target.value)}
          >
            <option value="">Все</option>
            {departments.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        {registryMode === "people" && <DateFilter label={<span>Назначения на дату</span>} value={referenceDate}
          onChange={onDate => setSelectionCriteria(c => ({ ...c, onDate }))} />}
        <details className="registry-extra-filters"><summary>Ещё фильтры ({[basisFilter, statusFilter, expiryFilter].filter(Boolean).length})</summary><div className="form-grid">
        <label>
          <span>Основание</span>
          <select
            value={basisFilter}
            onChange={(event) => setBasisFilter(event.target.value)}
          >
            <option value="">Все</option>
            {cooperationBases.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Статус</span>
          <select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            <option value="">Все</option>
            {workStatuses.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Документы</span>
          <select
            value={expiryFilter}
            onChange={(event) =>
              setExpiryFilter(event.target.value as typeof expiryFilter)
            }
          >
            <option value="">Все</option>
            <option value="expired">Истёкшие</option>
            <option value="expiring">Истекают ≤{expiryDays} дней</option>
            <option value="unlimited">Бессрочные</option>
            <option value="no-document">Нет документов</option>
          </select>
        </label>
        </div></details>
        <div className="toolbar-actions">
          <div className="toolbar-action-group"><span>Обмен</span>
            {!readOnly && <button className="secondary" type="button" onClick={() => void openImport("add")}>Добавить из файла</button>}
            {!readOnly && <button className="secondary" type="button" onClick={() => void openImport("update")}>Обновить из файла</button>}
            <RegistryExportMenu module="staff" records={selectedRegistryRecords} readOnly={readOnly}>
              <button className="secondary" type="button" disabled={!selectedRegistryRecords.length} onClick={() => void exportArchive().catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Документы и сведения (ZIP)</button>
              <button className="secondary" type="button" disabled={!selectedRegistryRecords.length} onClick={() => void exportSelection().catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Таблица CSV</button>
              <button className="secondary" type="button" disabled={!selectedRegistryRecords.length} onClick={() => void exportXlsx().catch((reason) => window.alert(`Экспорт не выполнен: ${String(reason)}`))}>Таблица XLSX</button>
            </RegistryExportMenu>
          </div>
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setSelectedStaff(new Set());
              if(legalEntityFilter) setSelectionCriteria(c=>({...c,legalEntity:legalEntityFilter}));
              setSelectionOpen(true);
            }}
          >
            Подбор под закупку
          </button>
          {!!selectedRegistryRecords.length && <button className="secondary" type="button" onClick={() => setSelectedRegistryStaff(new Set())}>Снять выбор ({selectedRegistryRecords.length})</button>}
          {!readOnly && selectedRegistryRecords.length > 1 && <button className="secondary danger" type="button" onClick={() => setBulkArchiveIds(selectedRegistryRecords.map((record) => record.id))}>В архив выбранные ({selectedRegistryRecords.length})</button>}
          {!readOnly && (
            <button
              className="primary"
              type="button"
              onClick={() => setEditing("new")}
            >
              <RegistryIcon name="plus" />Добавить человека
            </button>
          )}
        </div>
      </div>
      {!readOnly && bulkArchiveIds.length > 0 && <ConfirmDialog title="Перенести выбранные карточки в архив?" message={`Будут перенесены только отмеченные кадровые карточки: ${bulkArchiveIds.length}. Их можно восстановить в архиве.`} confirmLabel="Перенести в архив" onClose={() => setBulkArchiveIds([])} onConfirm={async () => { await store.archiveMany(bulkArchiveIds); setBulkArchiveIds([]); }} />}
      {store.error && (
        <div className="notice error">
          <strong>Не удалось открыть кадровый реестр.</strong>
          <span>{store.error}</span>
          {store.records.length > 0 && <span>Показаны данные последнего успешного чтения.</span>}
          <button className="secondary" type="button" disabled={store.loading} onClick={() => void store.reload()}>Повторить чтение</button>
        </div>
      )}
      {(search||legalEntityFilter||basisFilter||statusFilter||departmentFilter||expiryFilter)&&<div className="staff-controls">
        {[[search,setSearch],[legalEntityFilter,setLegalEntityFilter],[basisFilter,setBasisFilter],[statusFilter,setStatusFilter],[departmentFilter,setDepartmentFilter],
          [expiryFilter,()=>setExpiryFilter("")]].map(([label,clear],i)=>typeof label==="string"&&label&&typeof clear==="function"?
          <button type="button" key={i} className="secondary small" onClick={()=>clear("")}>{i===5?label==="no-document"?"Нет документов":expiryLabels[label as ExpiryCategory]:label} ×</button>:null)}
        <button type="button" className="secondary small" onClick={()=>{setSearch("");setBasisFilter("");setStatusFilter("");setLegalEntityFilter("");setDepartmentFilter("");setExpiryFilter("");}}>Сбросить всё</button>
      </div>}
      {registryMode==="certificates"?<CertificateRegistry records={filtered} legalEntity={legalEntityFilter} query={search} onOpen={setEditing}
        filters={assignmentFilters} expiryFilter={expiryFilter} expiryDays={expiryDays} day={referenceDate} onDay={onDate=>setSelectionCriteria(c=>({...c,onDate}))}/>:<div className="surface table-surface registry-overview-surface">
        <RegistryTableView count={filtered.length} cacheNotice={store.cacheNotice} columns={registryColumns} selected={tableColumns.selected} onChange={tableColumns.update} resetWidths={sizing.resetButton} />
        <RegistryScrollHint resizable id="staff-scroll-hint" />
        <div {...sizing.scrollProps} className="table-scroll registry-overview-scroll" role="region" aria-label="Кадровый реестр" aria-describedby="staff-scroll-hint" tabIndex={0}>
          <table className="registry-staff-table registry-compact-table registry-overview-table" {...sizing.tableProps}>
            {sizing.colgroup}
            <thead>
              <tr>
                <th className="selection-cell"><input type="checkbox" aria-label="Выбрать все найденные кадровые карточки" checked={filtered.length > 0 && filtered.every((record) => selectedRegistryStaff.has(record.id))} ref={(input) => { if (input) input.indeterminate = filtered.some((record) => selectedRegistryStaff.has(record.id)) && !filtered.every((record) => selectedRegistryStaff.has(record.id)); }} onChange={(event) => { const checked = event.target.checked; setSelectedRegistryStaff((current) => { const next = new Set(current); filtered.forEach((record) => checked ? next.add(record.id) : next.delete(record.id)); return next; }); }} /></th>
                {registryColumns.filter(({ key }) => tableColumns.visible(key)).map(({ key: column, label, heading }) => (
                  <SortableHeader key={column} label={heading || label} column={column}
                    active={sort.key === column} direction={sort.direction}
                    onSort={(key) => setSort((current) => toggleSort(current, key))}
                    resizeHandle={sizing.grip(column, heading || label)} />
                ))}
                <th className="registry-row-actions" scope="col">Действия</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((record, index) => {
                const item = record.payload;
                const assignment = visibleAssignment(item);
                const jobCheck = assignmentCheck(assignment,referenceDate);
                const department = assignment.department || "Без отдела";
                const previousDepartment =
                  index > 0
                    ? visibleAssignment(filtered[index - 1].payload)
                        .department || "Без отдела"
                    : "";
                const urgent = urgentDocument(item.documents, expiryDays,referenceDay);
                const requirements = staffRequirements(item, expiryDays,referenceDay);
                const attachmentSummary = staffAttachmentSummary(requirements.files);
                return (
                  <Fragment key={record.id}>
                    {sort.key === "department" && department !== previousDepartment && (
                      <tr className="department-group-row">
                        <td colSpan={tableColumns.selected.length + 2}>{department}</td>
                      </tr>
                    )}
                    <tr
                      onDoubleClick={() => {
                        setEditing(record);
                      }}
                    >
                      <td className="selection-cell" onDoubleClick={(event) => event.stopPropagation()}><input type="checkbox" aria-label={`Выбрать сотрудника ${item.fullName}`} checked={selectedRegistryStaff.has(record.id)} onChange={(event) => { const checked = event.target.checked; setSelectedRegistryStaff((current) => { const next = new Set(current); if (checked) next.add(record.id); else next.delete(record.id); return next; }); }} /></td>
                      <td className="sticky-cell">
                        {(
                          <button
                            className="link-button"
                            type="button"
                            {...selectableCell(() => setEditing(record))}
                          >
                            <span className="person-initials" aria-hidden="true">{(item.fullName || "").trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join("").toUpperCase()}</span>
                            <span>
                              <strong>{item.fullName}</strong>
                              {isCredentialLabel(search) && !currentStaffDocuments(item.documents).some(d=>isProfessionalCertificate(d) && documentMatches(d,search))
                                && <small className="staff-gap">Упоминание · проверьте сертификат</small>}
                              <small>
                                {item.birthDate
                                  ? `р. ${date(item.birthDate)}`
                                  : ""}
                              </small>
                            </span>
                          </button>
                        )}
                      </td>
                      {tableColumns.visible("legalEntity") && <td><RegistryCellText text={assignment.legalEntity || "Не указано"} /></td>}
                      {tableColumns.visible("department") && <td>
                        <RegistryCellText text={department} />
                      </td>}
                      {tableColumns.visible("position") && <td><RegistryCellText text={assignment.position || item.role} /></td>}
                      {tableColumns.visible("basis") && <td>
                        <span className={`status ${staffBasisTone(assignment.engagementType)}`}>
                          {assignment.engagementType}
                          {assignment.engagementType === "Иное" &&
                          assignment.engagementOther
                            ? `: ${assignment.engagementOther}`
                            : ""}
                        </span>
                      </td>}
                      {tableColumns.visible("status") && <td>{assignment.status}<small>{jobCheck.reason} · {date(referenceDate)}</small>
                        {!jobCheck.active&&<button type="button" className="link-button" onClick={()=>setEditing(record,{tab:"work",id:assignment.id,field:jobCheck.field})}>Проверить назначение</button>}
                      </td>}
                      {tableColumns.visible("qualification") && <td>
                        <RegistryCellText text={item.primarySpecialization || item.qualification || "—"} />
                      </td>}
                      {tableColumns.visible("document") && <td>
                        {urgent ? (
                          <span
                            className={`status ${urgent.category === "expired" ? "danger" : "warning"}`}
                          >
                            {expiryLabels[urgent.category]}:{" "}
                            {urgent.document.name || urgent.document.type} ·{" "}
                            {date(urgent.document.expiresDate)}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>}
                      {tableColumns.visible("readiness") && <td>
                        <span
                          className={`status ${requirements.ready ? "success" : "warning"}`}
                          title={
                            requirements.missing.length
                              ? `Не хватает: ${requirements.missing.join(", ")}`
                              : "Сведения заполнены. Соответствие конкретной закупке не проверено."
                          }
                        >
                          {requirements.met} из {requirements.total} ·{" "}
                          {requirements.ready ? "заполнено" : "неполно"}
                        </span>
                        <small title={attachmentSummary.title}>{attachmentSummary.label}</small>
                      </td>}
                      <td className="registry-row-actions">
                        <div className="row-actions">
                          <button
                            className="secondary small"
                            type="button"
                            aria-label={`${readOnly ? "Открыть" : "Редактировать"} сотрудника ${item.fullName}`}
                            onClick={() => setEditing(record)}
                          >
                            Открыть
                          </button>
                          <VersionHistory module="staff" id={record.id} title={record.title} payload={record.payload} />
                          {!readOnly && <button
                            className="icon-button danger"
                            type="button"
                            aria-label={`Архивировать ${item.fullName}`}
                            onClick={() => setArchiving(record)}
                          >
                            <RegistryIcon name="archive" />
                          </button>}
                        </div>
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {store.loading && <div className="empty-state" role="status">Загружаем кадровый реестр…</div>}
        {!store.loading && !store.error && filtered.length === 0 && (
          <div className="empty-state">
            <span className="empty-icon">●</span>
            <h2>
              {store.records.length
                ? "Ничего не найдено"
                : "Добавьте первого человека"}
            </h2>
            <p>
              {store.records.length
                ? "Измените поиск или фильтры."
                : "Здесь будут юрлица, отделы, основания сотрудничества и документы."}
            </p>
            {store.records.length > 0 && <button className="secondary" type="button" onClick={() => { setSearch(""); setBasisFilter(""); setStatusFilter(""); setLegalEntityFilter(""); setDepartmentFilter(""); setExpiryFilter(""); }}>Сбросить фильтры</button>}
            {!store.records.length && !readOnly && (
              <button
                className="primary"
                type="button"
                onClick={() => setEditing("new")}
              >
                Добавить человека
              </button>
            )}
          </div>
        )}
      </div>}
      {editing && viewingCard && editing !== "new" ? <StaffReadCard record={{ ...editing, payload: normalizeStaffData(editing.payload) }} onClose={() => setEditing(null)} /> : editing && (
        <StaffEditor
          focus={focus}
          onRestored={async restored => {
            setEditingRecord(restored);
            await refreshRestoredRegistry("staff", store.reload);
          }}
          key={intelligenceSeed?.id || (editing === "new" ? "new" : editing.id)}
          record={editing === "new" ? undefined : editing}
          initialValue={editing === "new" ? intelligenceSeed?.data : undefined}
          onClose={() => setEditing(null)}
          onSave={async (item, id) => {
            await store.save(item.fullName, item, id, editing === "new" ? undefined : editing.updatedAt);
            setEditing(null);
          }}
        />
      )}
      {!readOnly && archiving && (
        <ConfirmDialog
          title="Переместить карточку в архив?"
          message={`${archiving.payload.fullName} и сведения о документах останутся в базе.`}
          confirmLabel="В архив"
          onClose={() => setArchiving(null)}
          onConfirm={async () => {
            await store.archive(archiving.id);
            setArchiving(null);
          }}
        />
      )}
      {selectionOpen && (
        <Dialog
          title="Подбор кадров под закупку"
          description="Поиск учитывает специализацию, навыки, опыт, доступность, действующие документы и разрешение на раскрытие."
          onClose={() => setSelectionOpen(false)}
          width="1180px"
        >
          <div className="dialog-body staff-picker" data-workspace-viewer-allowed>
            <div className="staff-picker-head"><div className="form-grid selection-filters">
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
                Навыки, специализация и требования
                <input
                  value={selectionCriteria.keywords}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      keywords: event.target.value,
                    })
                  }
                  placeholder="аудит, информационная безопасность, ISO 27001…"
                />
              </label>
            </div>
            <div className="staff-controls">
              <small>По умолчанию в подборе только разрешённые для заявки. Строгая проверка всего комплекта выключена.</small>
              <button type="button" className="secondary small" onClick={()=>setSelectionCriteria(defaultCriteria)}>Сбросить всё</button>
            </div></div>
            <div className="staff-picker-options">
            <div className="staff-filter-chips">
              {(Object.keys(selectionCriteria) as (keyof StaffSelectionCriteria)[]).filter(key=>selectionCriteria[key]).map(key=>
                <button className="secondary small" type="button" key={key} onClick={()=>setSelectionCriteria({...selectionCriteria,[key]:typeof selectionCriteria[key]==="boolean"?false:typeof selectionCriteria[key]==="number"?0:""})}>
                  {criteriaNames[key]}{typeof selectionCriteria[key]==="boolean"?"":" · "+(valueLabels[String(selectionCriteria[key])]??selectionCriteria[key])} ×
                </button>)}
            </div>
            <details className="registry-extra-filters"><summary>Дополнительные условия ({Object.entries(selectionCriteria).filter(([key, value]) => !["procurementTitle", "keywords"].includes(key) && Boolean(value)).length}) · найдено: {staffMatches.length}</summary>
            <p className="help-text">Применяются все заданные ограничения одновременно. Совпадение не заменяет проверку документов и требований закупки.</p>
            <div className="form-grid selection-filters">
              <label>
                Юрлицо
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
                Отдел
                <select
                  value={selectionCriteria.department}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      department: event.target.value,
                    })
                  }
                >
                  <option value="">Любой</option>
                  {departments.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Должность
                <select
                  value={selectionCriteria.position}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      position: event.target.value,
                    })
                  }
                >
                  <option value="">Любая</option>
                  {positions.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Статус
                <select
                  value={selectionCriteria.status}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      status: event.target
                        .value as StaffSelectionCriteria["status"],
                    })
                  }
                >
                  <option value="">Любой</option>
                  {workStatuses.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Минимальный стаж, лет
                <GroupedNumberInput
                  min="0"
                  value={selectionCriteria.minExperienceYears}
                  onValueChange={(numberText) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      minExperienceYears: Number(numberText),
                    })
                  }
                />
              </label>
              <label>
                Ставка не выше, ₽/ч
                <GroupedNumberInput
                  min="0"
                  value={selectionCriteria.maxHourlyRate}
                  onValueChange={(numberText) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      maxHourlyRate: Number(numberText),
                    })
                  }
                />
              </label>
              <label>
                Локация
                <select
                  value={selectionCriteria.location}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      location: event.target.value,
                    })
                  }
                >
                  <option value="">Любая</option>
                  {locations.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Доступен с
                <input
                  type="date"
                  value={selectionCriteria.availableFrom}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      availableFrom: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                Доступен по
                <input
                  type="date"
                  value={selectionCriteria.availableTo}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      availableTo: event.target.value,
                    })
                  }
                />
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.travelRequired}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      travelRequired: event.target.checked,
                    })
                  }
                />{" "}
                Нужна готовность к командировкам
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.validDocumentsOnly}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      validDocumentsOnly: event.target.checked,
                    })
                  }
                />{" "}
                Строгий режим · действителен весь комплект
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.disclosureOnly}
                  onChange={(event) =>
                    setSelectionCriteria({
                      ...selectionCriteria,
                      disclosureOnly: event.target.checked,
                    })
                  }
                />{" "}
                Только разрешённые для заявки
              </label>
              <label>
                Сертификаты
                <select
                  value={selectionCriteria.certificateMode}
                  onChange={(event) => setSelectionCriteria({
                    ...selectionCriteria,
                    certificateMode: event.target.value as StaffSelectionCriteria["certificateMode"],
                  })}
                >
                  <option value="">Не учитывать</option>
                  <option value="any">Есть сертификат</option>
                  <option value="valid">Есть действующий сертификат</option>
                </select>
              </label>
              <label>
                Название или номер сертификата
                <input
                  value={selectionCriteria.certificateQuery}
                  placeholder="ISO 27001, серия, организация…"
                  onChange={(event) => setSelectionCriteria({ ...selectionCriteria, certificateQuery: event.target.value })}
                />
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={selectionCriteria.educationRequired}
                  onChange={(event) => setSelectionCriteria({ ...selectionCriteria, educationRequired: event.target.checked })}
                />{" "}
                Требуется документ об образовании
              </label>
              <label>
                Образование
                <input
                  value={selectionCriteria.educationQuery}
                  placeholder="ВУЗ, специальность, диплом…"
                  onChange={(event) => setSelectionCriteria({ ...selectionCriteria, educationQuery: event.target.value })}
                />
              </label>
              <label>
                Основание сотрудничества
                <select
                  value={selectionCriteria.cooperationMode}
                  onChange={(event) => setSelectionCriteria({
                    ...selectionCriteria,
                    cooperationMode: event.target.value as StaffSelectionCriteria["cooperationMode"],
                  })}
                >
                  <option value="">Не учитывать</option>
                  <option value="in-house">Штат выбранного юрлица</option>
                  <option value="ГПХ">ГПХ</option>
                  <option value="part-time">Любое совместительство</option>
                  <option value="Внутреннее совместительство">Внутреннее</option>
                  <option value="Внешнее совместительство">Внешнее</option>
                </select>
              </label>
              <label>Проверить на дату<input type="date" value={selectionCriteria.onDate??""} onChange={e=>setSelectionCriteria({...selectionCriteria,onDate:e.target.value})}/></label>
              <label>Эмитент<input value={selectionCriteria.issuer??""} onChange={e=>setSelectionCriteria({...selectionCriteria,issuer:e.target.value})}/></label>
            </div>
            </details>
            <TeamBuilder records={normalizedRecords} legalEntity={selectionCriteria.legalEntity} date={referenceDate}
              workFrom={selectionCriteria.availableFrom} workTo={selectionCriteria.availableTo}
              onPeriod={(onDate,availableFrom,availableTo)=>setSelectionCriteria(c=>({...c,onDate,availableFrom,availableTo}))}/>
            {excluded.length>0&&<div className="staff-omissions">
              <button className="secondary small" type="button" aria-expanded={exclusions} onClick={()=>setExclusions(!exclusions)}>Разобрать исключения ({excluded.length})</button>
              <small>{Array.from(limits).map(([reason,n])=>reason+" · "+n).join(" / ")}</small>
              {exclusions&&<ul>{excluded.map(({record,match})=><li key={record.id}><strong>{record.title}</strong> · {match.reasons.join(" · ")}</li>)}</ul>}
            </div>}
            </div>
            <div className="import-summary">
              <strong>
                Поиск по карточкам · {staffMatches.length} · можно раскрывать · {eligible.length} · выбрано · {selectedStaffRecords.length}
              </strong>
              <button
                className="secondary small"
                type="button"
                disabled={!eligible.length}
                onClick={() =>
                  setSelectedStaff(
                    new Set(eligible.map(({ record }) => record.id)),
                  )
                }
              >
                Выбрать разрешённых
              </button>
            </div>
            <div className="staff-picker-results"><div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th />
                    <th>Релевантность поиска</th>
                    <th>Сотрудник</th>
                    <th>Юрлицо</th>
                    <th>Должность</th>
                    <th>Стаж</th>
                    <th>Сертификат и файл</th>
                    <th>Доступность</th>
                    <th>Основания и ограничения</th>
                  </tr>
                </thead>
                <tbody>
                  {staffMatches.map(({ record, match }) => {
                    const item = record.payload;
                    const load = plans.get(record.id);
                    const assignment =
                      staffAssignments(item).find(
                        (entry) => entry.id === match.assignmentId,
                      ) || primaryAssignment(item);
                    return (
                      <tr key={record.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Выбрать ${item.fullName}`}
                            disabled={!permitted(record)}
                            checked={permitted(record)&&selectedStaff.has(record.id)}
                            onChange={(event) =>
                              setSelectedStaff((current) => {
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
                        <td>
                          {item.fullName}
                          <small>
                            {item.primarySpecialization || item.qualification}
                          </small>
                        </td>
                        <td>{assignment.legalEntity||"Не указано"}<small>{assignment.engagementType}</small></td>
                        <td>{assignment.position || item.role}</td>
                        <td>{item.experienceYears||item.experienceConfirmedZero?item.experienceYears+" лет":"Уточнить"}</td>
                        <td>{match.certificate?<>{match.certificate.name||match.certificate.type}<small>{match.certificate.unlimited?"Бессрочный":date(match.certificate.expiresDate)} · {match.certificate.relativePath?"С файлом":"Нет файла"}</small></>:"Нет подтверждения"}</td>
                        <td>{item.availableFrom&&item.availableTo?date(item.availableFrom)+" – "+date(item.availableTo):"Нужно уточнить"}<small>{item.hourlyRate||item.rateConfirmedZero?item.hourlyRate+" ₽/ч":"Ставка не указана"}</small>
                          <small>Командировки · {item.travelReadiness||"Нужно уточнить"}</small>
                          {calendar===null ? <small>Проверяем занятость…</small> : calendar==="failed" ? <small>Календарь недоступен</small> :
                            load ? <details><summary className={load.peak>=100?"staff-gap":undefined}>Занято до {load.peak}%{load.peak>100?" · конфликт":""}</summary>
                              {load.labels.map((label,i)=><small key={i}>{label}</small>)}</details> : <small>В плане нет назначений на период</small>}
                        </td>
                        <td>
                          <small>{match.reasons.join(" · ")}</small>
                          <small className="staff-gap">{match.warnings?.join(" · ")}{item.documents.some(d=>d.disclosureBlocked)?" · Есть закрытые файлы":""}</small>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {!staffMatches.length && (
              <div className="empty-inline">
                Подходящие сотрудники не найдены. Измените требования или
                снимите часть ограничений.
              </div>
            )}
            <StaffSelectionDocuments records={selectedStaffRecords} selected={selectedDocumentKeys} onChange={setSelectedDocumentKeys} /></div>
          </div>
          <footer className="dialog-actions">
            <button
              className="secondary"
              type="button"
              onClick={() => setSelectionOpen(false)}
            >
              Закрыть
            </button>
            <button
              className="secondary"
              disabled={selectionZipExporting || !selectedStaffRecords.length || !selectedStaffFiles.length}
              type="button"
              onClick={() => void exportSelectedDocuments()}
            >
              {selectionZipExporting ? "Создаём архив…" : `ZIP · выбранные файлы (${selectedStaffFiles.length})`}
            </button>
            <button
              className="primary"
              disabled={!selectedStaffRecords.length}
              type="button"
              onClick={() => void exportStaffSelection().catch(reason=>window.alert("Выгрузка не выполнена. "+String(reason)))}
            >
              Excel
            </button>
          </footer>
        </Dialog>
      )}
      {!readOnly && importRows && importSource && importEditingIndex === null && (
        <Dialog
          title={importMode === "update" ? "Проверка обновления кадров" : "Проверка импорта кадров"}
          description={importMode === "update" ? "Сопоставляем существующих сотрудников и документы. Неоднозначные строки не записываются; пакет сохраняется одной транзакцией." : "Показываем только сотрудников, чьи обязательные данные требуют дополнения. Готовые строки скрыты; пакет сохраняется одной транзакцией."}
          onClose={() => {
            setImportRows(null);
            setImportSource(null);
            setImportEditingIndex(null);
            setImportReviewIndex(null);
            setImportOverrides(new Map());
          }}
          width="880px"
        >
          <div className="dialog-body">
            {importMode === "update" && <div className="notice warning"><strong>Обновление без удаления документов</strong><span>Пустые ячейки оставляют прежние значения. При продлении прежний документ сохраняется. Новая версия требует своего файла, проверки и разрешения на передачу. Чтобы очистить поле или удалить документ, сделайте это явно в карточке.</span></div>}
            <div className="form-grid">
              <label>
                Быстрый шаблон юрлица — необязательно
                <input
                  value={importDefaults.legalEntity}
                  onChange={(event) => {
                    const defaults = {
                      ...importDefaults,
                      legalEntity: event.target.value,
                    };
                    const parsed = mapStaffRows(
                      importSource.rows,
                      importSource.mapping,
                      defaults,
                    );
                    setImportDefaults(defaults);
                    mergeImportDrafts(parsed.items, parsed.issues);
                  }}
                />
                <small>Ручное юрлицо сотрудника всегда имеет приоритет.</small>
              </label>
              <label>
                Шаблон отдела — необязательно
                <input
                  value={importDefaults.department}
                  onChange={(event) => {
                    const defaults = {
                      ...importDefaults,
                      department: event.target.value,
                    };
                    const parsed = mapStaffRows(
                      importSource.rows,
                      importSource.mapping,
                      defaults,
                    );
                    setImportDefaults(defaults);
                    mergeImportDrafts(parsed.items, parsed.issues);
                  }}
                />
              </label>
              <label>
                Шаблон основания
                <select
                  value={importDefaults.basis}
                  onChange={(event) => {
                    const defaults = {
                      ...importDefaults,
                      basis: event.target.value as StaffData["basis"],
                    };
                    const parsed = mapStaffRows(
                      importSource.rows,
                      importSource.mapping,
                      defaults,
                    );
                    setImportDefaults(defaults);
                    mergeImportDrafts(parsed.items, parsed.issues);
                  }}
                >
                  {cooperationBases.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Шаблон статуса
                <select
                  value={importDefaults.status}
                  onChange={(event) => {
                    const defaults = {
                      ...importDefaults,
                      status: event.target.value as StaffData["status"],
                    };
                    const parsed = mapStaffRows(
                      importSource.rows,
                      importSource.mapping,
                      defaults,
                    );
                    setImportDefaults(defaults);
                    mergeImportDrafts(parsed.items, parsed.issues);
                  }}
                >
                  {workStatuses.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
            </div>
            <details>
              <summary>Настроить колонки</summary>
              <div className="mapping-grid">
                {staffImportFields.map(([key, label]) => (
                  <label key={key}>
                    {label}
                    <select
                      value={importSource.mapping[key]}
                      onChange={(event) => {
                        const mapping = {
                          ...importSource.mapping,
                          [key]: Number(event.target.value),
                        };
                        const parsed = mapStaffRows(
                          importSource.rows,
                          mapping,
                          importDefaults,
                        );
                        setImportSource({ ...importSource, mapping });
                        mergeImportDrafts(parsed.items, parsed.issues);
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
                {importRows.length - staffImportProblems.length} · требуют
                дополнения: {staffImportProblems.length}
              </strong>
              <span>
                {staffImportProblems.length
                  ? "Заполните текущего сотрудника и нажмите «Сохранить и перейти дальше»."
                  : "Все сотрудники проверены и готовы к атомарному импорту."}
              </span>
            </div>
            {staffImportReview ? (
              (() => {
                const problem = staffImportReview;
                const item = problem.item;
                const target = problem.issues.includes(zeroExperienceConflict) ? staffUpdateTarget(item) : null;
                const assignment = primaryAssignment(item);
                const missing = new Set(
                  requiredStaffImportFields
                    .filter(
                      (field) =>
                        field.key !== "engagementOther" ||
                        assignment.engagementType === "Иное",
                    )
                    .map((field) => field.key),
                );
                return (
                  <section className="document-card">
                    <div className="document-card-header">
                      <strong>
                        Строка {problem.index + 2}:{" "}
                        {item.fullName || "сотрудник без ФИО"}
                      </strong>
                      <span className="status warning">
                        Осталось {staffImportProblems.length}
                      </span>
                    </div>
                    <div className="notice warning">
                      {problem.issues.map((issue) => (
                        <span key={issue}>{issue}</span>
                      ))}
                    </div>
                    {target && <div className="button-row">
                      <button type="button" className="secondary"
                        onClick={() => setZeroDecisions(current => new Map(current).set(decisionKey(target, problem.index), "keep"))}>
                        Оставить текущий стаж ({target.payload.experienceYears} лет)
                      </button>
                      <button type="button" className="secondary"
                        onClick={() => setZeroDecisions(current => new Map(current).set(decisionKey(target, problem.index), "replace"))}>
                        Заменить стаж на ноль
                      </button>
                    </div>}
                    <div className="form-grid">
                      {missing.has("fullName") && (
                        <label className="wide">
                          ФИО *
                          <input
                            autoFocus
                            value={item.fullName}
                            onChange={(event) =>
                              updateStaffImportRow(
                                problem.index,
                                "fullName",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                      {missing.has("legalEntity") && (
                        <label>
                          Юрлицо *
                          <input
                            value={assignment.legalEntity}
                            onChange={(event) =>
                              updateStaffImportRow(
                                problem.index,
                                "legalEntity",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                      {missing.has("department") && (
                        <label>
                          Отдел *
                          <input
                            value={assignment.department}
                            onChange={(event) =>
                              updateStaffImportRow(
                                problem.index,
                                "department",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                      {missing.has("position") && (
                        <label className="wide">
                          Должность / роль *
                          <input
                            value={assignment.position}
                            onChange={(event) =>
                              updateStaffImportRow(
                                problem.index,
                                "position",
                                event.target.value,
                              )
                            }
                          />
                        </label>
                      )}
                      {missing.has("engagementOther") && (
                        <label className="wide">
                          Пояснение основания «Иное» *
                          <input
                            value={assignment.engagementOther}
                            onChange={(event) =>
                              updateStaffImportRow(
                                problem.index,
                                "engagementOther",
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
                      onClick={() => setImportEditingIndex(problem.index)}
                    >
                      Открыть карточку для исправления остальных замечаний
                    </button>
                    <button
                      className="primary"
                      type="button"
                      disabled={problem.issues.length > 0}
                      onClick={() =>
                        setImportReviewIndex(
                          nextImportProblemIndex(
                            staffImportProblems.map((entry) => entry.index),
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
            ) : (
              <div className="notice success">
                <strong>Проверка завершена</strong>
                <span>
                  Проблемных сотрудников нет. Можно импортировать весь пакет.
                </span>
              </div>
            )}
            {importReport && (
              <pre className="import-report">{importReport}</pre>
            )}
          </div>
          <footer className="dialog-actions">
            <button
              className="secondary"
              type="button"
              onClick={() => {
                setImportRows(null);
                setImportSource(null);
                setImportEditingIndex(null);
                setImportReviewIndex(null);
                setImportOverrides(new Map());
              }}
            >
              Отмена
            </button>
            <button
              className="primary"
              disabled={staffImportProblems.length > 0}
              type="button"
              onClick={() => void commitImport()}
            >
              Импортировать {importRows.length} сотрудников
            </button>
          </footer>
        </Dialog>
      )}
      {importRows &&
        importEditingIndex !== null &&
        importRows[importEditingIndex] && (
          <StaffEditor
            initialValue={importRows[importEditingIndex]}
            importMode
            onClose={() => setImportEditingIndex(null)}
            onSave={async (item) => {
              const reviewedIndex = importEditingIndex;
              const baseline =
                reparseStaffImport()[reviewedIndex] ||
                importRows[reviewedIndex];
              const override = buildStaffImportOverride(baseline, item);
              setImportRows((current) =>
                current
                  ? replaceImportReviewRow(current, reviewedIndex, item)
                  : null,
              );
              setImportOverrides((current) => {
                const next = new Map(current);
                if (hasStaffImportOverride(override))
                  next.set(reviewedIndex, override);
                else next.delete(reviewedIndex);
                return next;
              });
              const prefix = `Строка ${reviewedIndex + 2}:`;
              setConfirmedImportIssues(
                (current) =>
                  new Set([
                    ...current,
                    ...importSourceIssues.filter((issue) =>
                      issue.startsWith(prefix),
                    ),
                  ]),
              );
              setImportSourceIssues((current) =>
                clearImportRowIssues(current, reviewedIndex + 2),
              );
              setImportReport(null);
              setImportEditingIndex(null);
            }}
          />
        )}
    </div>
  );
}

type StaffTab =
  | "general"
  | "work"
  | "education"
  | "certificates"
  | "contracts"
  | "experience"
  | "files"
  | "notes";

function invalidPeriod(start?: string, end?: string) {
  return Boolean((start && !calendarDate(start)) || (end && !calendarDate(end)) ||
    (start && end && start > end));
}

function invalidDocumentPeriod(doc: StaffDocument) {
  return invalidPeriod(doc.issuedDate, doc.expiresDate) || Boolean(doc.unlimited && doc.expiresDate);
}

export function StaffEditor({
  focus,
  record,
  initialValue,
  importMode = false,
  onRestored,
  onSave,
  onClose,
}: {
  focus?:StaffFocus;
  record?: StoredRecord<StaffData>;
  initialValue?: StaffData;
  importMode?: boolean;
  onRestored?: (record: StoredRecord<StaffData>) => Promise<void>;
  onSave: (item: StaffData, id: string) => Promise<void>;
  onClose: () => void;
}) {
  const editorAccess = useWorkspaceAccess();
  const [recordId] = useState(() => record?.id || crypto.randomUUID());
  const [item, setItem] = useState<StaffData>(() =>
    normalizeStaffData(record?.payload || initialValue || emptyStaff()),
  );
  const [savedSnapshot, setSavedSnapshot] = useState(() => initialValue && !record && !importMode ? "" : JSON.stringify(item));
  const [tab, setTab] = useState<StaffTab>(focus?.tab||"general");
  const [expanded,expand]=useState(false);
  const [error, setError, errorPanel] = useDrawerError();
  const [submitting, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const attachmentInFlight = useRef(false);
  const [attaching, setAttaching] = useState(false);
  const { history, progress, needsRefresh, restore } = useRegistryHistory<StaffData>({
    module: "staff", id: record?.id, editor: editorAccess.editor, busy: saveInFlight, attaching: attachmentInFlight,
    question: "Вернуть данные карточки к этой версии? Текущая версия останется в истории." +
      (JSON.stringify(item) !== savedSnapshot ? " Несохранённые изменения будут потеряны." : ""),
    apply: restored => {
      const value = normalizeStaffData(restored.payload);
      setItem(value);
      setSavedSnapshot(JSON.stringify(value));
      return restored;
    },
    onRestored, setError,
  });
  const saving = submitting || Boolean(progress);
  const runAttachment = async (operation: () => Promise<void>) => {
    if (attachmentInFlight.current || saveInFlight.current || needsRefresh || !editorAccess.editor) return;
    attachmentInFlight.current = true;
    setAttaching(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError("Не удалось прикрепить файл. Предыдущие данные сохранены в форме. Проверьте доступ к файлу и повторите попытку. " + String(reason));
    } finally {
      attachmentInFlight.current = false;
      setAttaching(false);
    }
  };
  const [workspacePath, setWorkspacePath] = useState("");
  const [validationAttempt, setValidationAttempt] = useState(0);
  const emailHintId = useId();
  const emailValidation = validateStaffEmail(item.email, record?.payload.email);
  const emailMessage = emailValidation.error || emailValidation.warning;
  useEffect(() => {
    void getWorkspaceInfo().then((workspace) => setWorkspacePath(workspace.root)).catch(() => undefined);
  }, [record?.id]);
  useEffect(
    () => () => {
      void discardStagedAttachments("staff", recordId);
    },
    [recordId],
  );
  const update = <K extends keyof StaffData>(key: K, value: StaffData[K]) =>
    setItem((current) => ({ ...current, [key]: value,
      ...((key==="fullName"||key==="birthDate")&&value!==current[key]&&record ? {documents:resetOwnerProofs(current)}:{}) }));
  const save = async () => {
    if (saveInFlight.current || attachmentInFlight.current || needsRefresh) return;
    if (!editorAccess.editor) { setError("Режим редактора завершён. Введённые поля сохранены в открытом окне, но запись в общую базу запрещена."); return; }
    if (!item.fullName.trim()) {
      setError("Заполните ФИО.");
      setTab("general");
      return;
    }
    if (emailValidation.error) {
      setError(emailValidation.error);
      setTab("general");
      return;
    }
    if (!validStaffExperience(item.experienceYears)) {
      setError("Стаж должен быть от 0 до " + maxStaffExperienceYears + " лет.");
      setTab("experience");
      return;
    }
    const assignments = staffAssignments(item);
    if (assignments.some((entry) => entry.engagementType === "Не указано")) {
      setError("Выберите подтверждённое основание сотрудничества для каждого места работы. Значение «Не указано» не заменяется трудовым договором автоматически.");
      setValidationAttempt((current) => current + 1);
      setTab("work");
      return;
    }
    if (
      !assignments.length ||
      assignments.some(
        (entry) =>
          !entry.legalEntity.trim() ||
          !entry.department.trim() ||
          !entry.position.trim() ||
          (entry.engagementType === "Иное" && !entry.engagementOther.trim()),
      )
    ) {
      setError(
        "Для каждого места работы заполните юрлицо, отдел, должность и пояснение основания «Иное».",
      );
      setValidationAttempt((current) => current + 1);
      setTab("work");
      return;
    }
    // Keep previously stored date conflicts editable without rewriting history.
    const previous = record?.payload;
    const invalidJob = assignments.find(entry => {
      if (!invalidPeriod(entry.startDate, entry.endDate)) return false;
      const old = previous?.organizationalAssignments?.find(job => job.id === entry.id);
      return !old || old.startDate !== entry.startDate || old.endDate !== entry.endDate;
    });
    if (invalidJob) {
      setError("Проверьте даты назначения. Окончание не может быть раньше начала.");
      setValidationAttempt(current => current + 1);
      setTab("work");
      return;
    }
    if (invalidPeriod(item.availableFrom, item.availableTo)
        && (previous?.availableFrom !== item.availableFrom || previous?.availableTo !== item.availableTo)) {
      setError("Проверьте период доступности. Окончание не может быть раньше начала.");
      setTab("experience");
      return;
    }
    const invalidDoc = !importMode && item.documents.find(doc => {
      if (!invalidDocumentPeriod(doc)) return false;
      const old = previous?.documents?.find(entry => entry.id === doc.id);
      return !old || old.issuedDate !== doc.issuedDate || old.expiresDate !== doc.expiresDate || old.unlimited !== doc.unlimited;
    });
    if (invalidDoc) {
      setError(invalidDoc.unlimited && invalidDoc.expiresDate
        ? "Проверьте даты документа. У бессрочного документа не должно быть даты окончания."
        : "Проверьте даты документа. Срок действия не может закончиться до выдачи.");
      setValidationAttempt(current => current + 1);
      const category = invalidDoc.category;
      setTab(category === "education" ? "education" : category === "contract" ? "contracts"
        : category === "other" ? "files" : "certificates");
      return;
    }
    const primary =
      assignments.find((entry) => entry.isPrimary) || assignments[0];
    saveInFlight.current = true;
    setSaving(true); setError("");
    try {
    await onSave(
      {
        ...item,
        documents:preserveManualRenewals(record?.payload,item),
        organizationalAssignments: assignments.map((entry) => ({
          ...entry,
          isPrimary: entry.id === primary.id,
        })),
        role: primary.position,
        basis: primary.engagementType,
        basisOther: primary.engagementOther,
        basisNumber: primary.basisNumber,
        startDate: primary.startDate,
        endDate: primary.endDate,
        status: primary.status,
      },
      recordId,
    );
    setSavedSnapshot(JSON.stringify(item));
    } catch (reason) {
      setError(/(Карточка|Запись) изменилась/iu.test(String(reason))
        ? "Карточка уже изменена. Ваши правки остались в форме. Скопируйте их и откройте актуальную версию для сверки."
        : `Карточка не сохранена. Введённые данные остались в форме. Проверьте доступность рабочей папки и повторите сохранение. ${String(reason)}`);
    } finally { saveInFlight.current = false; setSaving(false); }
  };
  const tabs: Array<[StaffTab, string]> = importMode
    ? [
        ["general", "Общие"],
        ["work", "Работа"],
        ["experience", "Стаж"],
        ["notes", "Примечания"],
      ]
    : [
        ["general", "Общие"],
        ["work", "Работа"],
        ["education", "Дипломы"],
        ["certificates", "Сертификаты"],
        ["contracts", "Договоры"],
        ["experience", "Стаж"],
        ["files", "Все файлы"],
        ["notes", "Примечания"],
      ];
  // Preview the same primary-assignment fields that Save will copy, without
  // rewriting the draft or its legacy fields while the user is still editing.
  const readinessAssignment = primaryAssignment(item);
  const requirements = staffRequirements({
    ...item,
    role: readinessAssignment.position,
    basis: readinessAssignment.engagementType,
    basisOther: readinessAssignment.engagementOther,
    startDate: readinessAssignment.startDate,
  });
  const { requestClose: confirmClose, confirmation: discardConfirmation } = useUnsavedChanges(!saving && JSON.stringify(item) !== savedSnapshot, async () => {
    if (saveInFlight.current || attachmentInFlight.current) return;
    await discardStagedAttachments("staff", recordId).catch(() => undefined);
    onClose();
  });
  const requestClose = () => { if (!saveInFlight.current && !attachmentInFlight.current) confirmClose(); };
  return (<>
    <DrawerBackdrop onClose={requestClose}>
    <aside
      className={"detail-drawer wide-drawer"+(expanded?" staff-expanded":"")}
      role="dialog"
      aria-modal="true"
      aria-label="Карточка человека"
    >
      <header>
        <div>
          <h2>
            {record || initialValue
              ? item.fullName || "Дополнение импортируемого сотрудника"
              : "Новый человек"}
          </h2>
          <p>
            {importMode
              ? "Изменения применяются только к этому сотруднику; файлы добавляются после импорта"
              : "Карточка и подтверждающие документы"}
          </p>
        </div>
        <button type="button" className="secondary small" aria-pressed={expanded} onClick={()=>expand(!expanded)}>{expanded?"Свернуть":"Развернуть"}</button>
        <button
          className="icon-button"
          type="button"
          aria-label="Закрыть карточку сотрудника"
          title="Закрыть"
          disabled={saving || attaching}
          onClick={requestClose}
        >
          ×
        </button>
      </header>
      <nav className="drawer-tabs">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            className={tab === id ? "active" : ""}
            type="button"
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="drawer-body">
        {error && <div className="notice error" role="alert" ref={errorPanel} tabIndex={-1}>
          {error}
          {needsRefresh && <button className="secondary small" type="button" disabled={saving} onClick={() => restore()}>Обновить список и историю</button>}
        </div>}
        {!editorAccess.editor && <p className="notice warning" role="status">Редактирование недоступно. Введённые данные сохранены в открытой форме; не закрывайте её, если хотите продолжить после возврата доступа.</p>}
        <p className="registry-save-status" role="status">{progress || (attaching ? "Прикрепляем файл…" : saving ? "Сохраняем карточку… Не закрывайте программу." : JSON.stringify(item) !== savedSnapshot ? "Есть несохранённые изменения" : "Карточка без несохранённых изменений")}{workspacePath && <><br />Рабочая папка: {workspacePath}</>}</p>
        <fieldset className="registry-editor-fields" disabled={saving || needsRefresh || attaching || !editorAccess.editor}>
        {tab === "general" && (
          <>
            <h3>Общие сведения</h3>
            <div className="form-grid">
              <label className="wide">
                ФИО *
                <input
                  value={item.fullName}
                  onChange={(event) => update("fullName", event.target.value)}
                />
              </label>
              <label>
                Дата рождения
                <input
                  type="date"
                  value={item.birthDate}
                  onChange={(event) => update("birthDate", event.target.value)}
                />
              </label>
              <label>
                Грейд
                <input
                  value={item.grade}
                  onChange={(event) => update("grade", event.target.value)}
                  placeholder="Ведущий, главный…"
                />
              </label>
              <label className="wide">
                Основная специализация
                <input
                  value={item.primarySpecialization}
                  onChange={(event) =>
                    update("primarySpecialization", event.target.value)
                  }
                />
              </label>
              <label className="wide">
                Дополнительные специализации, через запятую
                <input
                  value={item.additionalSpecializations.join(", ")}
                  onChange={(event) =>
                    update(
                      "additionalSpecializations",
                      event.target.value
                        .split(",")
                        .map((value) => value.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </label>
              <label className="wide">
                Ключевые компетенции, через запятую
                <input
                  value={item.competencies.join(", ")}
                  onChange={(event) =>
                    update(
                      "competencies",
                      event.target.value
                        .split(",")
                        .map((value) => value.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </label>
              <label className="wide">
                Отраслевой опыт, через запятую
                <input
                  value={item.industries.join(", ")}
                  onChange={(event) =>
                    update(
                      "industries",
                      event.target.value
                        .split(",")
                        .map((value) => value.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </label>
              <label className="wide">
                Навыки, через запятую
                <input
                  value={item.skills.join(", ")}
                  onChange={(event) =>
                    update(
                      "skills",
                      event.target.value
                        .split(",")
                        .map((value) => value.trim())
                        .filter(Boolean),
                    )
                  }
                />
              </label>
              <label>
                Город / страна
                <input
                  value={item.location}
                  onChange={(event) => update("location", event.target.value)}
                />
              </label>
              <label>
                Готовность к командировкам
                <input
                  value={item.travelReadiness}
                  onChange={(event) =>
                    update("travelReadiness", event.target.value)
                  }
                />
              </label>
              <label>
                Телефон
                <input
                  value={item.phone}
                  onChange={(event) => update("phone", event.target.value)}
                />
              </label>
              <label>
                Email
                <input
                  type="email"
                  aria-label="Email"
                  aria-invalid={Boolean(emailValidation.error)}
                  aria-describedby={`${emailHintId}${emailMessage ? ` ${emailHintId}-message` : ""}`}
                  value={item.email}
                  onChange={(event) => update("email", event.target.value)}
                />
                <small id={emailHintId} className="help-text">{staffEmailHint}</small>
                {emailMessage && <small id={`${emailHintId}-message`} className={emailValidation.error ? "field-error" : "notice warning"} role="status">{emailMessage}</small>}
              </label>
            </div>
          </>
        )}
        {tab === "work" && (
          <OrganizationalAssignmentsEditor
            focus={focus}
            assignments={item.organizationalAssignments}
            validationAttempt={validationAttempt}
            onChange={(assignments) =>
              update("organizationalAssignments", assignments)
            }
          />
        )}
        {tab === "education" && (
          <DocumentsEditor
            runAttachment={runAttachment}
            onFileError={setError}
            title="Образование и дипломы"
            categories={["education"]}
            recordId={recordId}
            documents={item.documents}
            validationAttempt={validationAttempt}
            disabled={saving || attaching || !editorAccess.editor}
            onChange={(documents) => update("documents", documents)}
          />
        )}
        {tab === "certificates" && (
          <DocumentsEditor
            runAttachment={runAttachment}
            onFileError={setError}
            focus={focus}
            previous={record?.payload.documents}
            title="Сертификаты, удостоверения и допуски"
            categories={["certificate", "permit"]}
            recordId={recordId}
            documents={item.documents}
            validationAttempt={validationAttempt}
            disabled={saving || attaching || !editorAccess.editor}
            onChange={(documents) => update("documents", documents)}
          />
        )}
        {tab === "contracts" && (
          <DocumentsEditor
            runAttachment={runAttachment}
            onFileError={setError}
            title="Договоры — основания сотрудничества"
            categories={["contract"]}
            recordId={recordId}
            documents={item.documents}
            validationAttempt={validationAttempt}
            disabled={saving || attaching || !editorAccess.editor}
            onChange={(documents) => update("documents", documents)}
          />
        )}
        {tab === "experience" && (
          <>
            <h3>Стаж, опыт и доступность</h3>
            {staffWarnings(item).map(message=><p className="staff-gap" key={message}>{message}</p>)}
            {Array.from(new Set(staffAssignments(item).map(a=>a.legalEntity).filter(Boolean))).map(company=><p key={company}>{company} · стаж по периодам без пересечений, дней — {employerDays(item,company,new Date().toLocaleDateString("sv-SE"))??"Нужно уточнить"}</p>)}
            <div className="form-grid">
              <label>
                Стаж, лет
                <GroupedNumberInput
                  min="0"
                  max={maxStaffExperienceYears}
                  step="0.5"
                  value={item.experienceYears}
                  onValueChange={(numberText) =>
                    setItem(old=>({...old,experienceYears:Number(numberText),experienceConfirmedZero:false}))
                  }
                />
              </label>
              <label>
                Ставка, ₽/час
                <GroupedNumberInput
                  min="0"
                  value={item.hourlyRate}
                  onValueChange={(numberText) =>
                    setItem(old=>({...old,hourlyRate:Number(numberText),rateConfirmedZero:false}))
                  }
                />
              </label>
              {item.experienceYears===0&&<label className="checkbox-row"><input type="checkbox" checked={!!item.experienceConfirmedZero} onChange={e=>update("experienceConfirmedZero",e.target.checked)}/>Подтверждён нулевой стаж</label>}
              {item.hourlyRate===0&&<label className="checkbox-row"><input type="checkbox" checked={!!item.rateConfirmedZero} onChange={e=>update("rateConfirmedZero",e.target.checked)}/>Подтверждена нулевая ставка</label>}
              <label>Профильный стаж, лет<input type="number" min={0} step="0.5" value={item.profileYears??""} onChange={e=>update("profileYears",e.target.value?Math.max(0,Number(e.target.value)):undefined)}/></label>
              <label>Проектный стаж, лет<input type="number" min={0} step="0.5" value={item.projectYears??""} onChange={e=>update("projectYears",e.target.value?Math.max(0,Number(e.target.value)):undefined)}/></label>
              <label>
                Доступен с
                <input
                  type="date"
                  value={item.availableFrom}
                  onChange={(event) =>
                    update("availableFrom", event.target.value)
                  }
                />
              </label>
              <label>
                Доступен до
                <input
                  type="date"
                  value={item.availableTo}
                  onChange={(event) =>
                    update("availableTo", event.target.value)
                  }
                />
              </label>
              <label className="checkbox-row wide">
                <input
                  type="checkbox"
                  checked={item.disclosureAllowed}
                  onChange={(event) =>
                    update("disclosureAllowed", event.target.checked)
                  }
                />{" "}
                Разрешено включать сведения в заявку
              </label>
              <label className="wide">
                Описание опыта
                <textarea
                  rows={8}
                  value={item.experienceNotes}
                  onChange={(event) =>
                    update("experienceNotes", event.target.value)
                  }
                />
              </label>
            </div>
          </>
        )}
        {tab === "files" && (
          <>
            <DocumentsEditor
              runAttachment={runAttachment}
              onFileError={setError}
              title="Прочие документы"
              categories={["other"]}
              recordId={recordId}
              documents={item.documents}
              validationAttempt={validationAttempt}
              disabled={saving || attaching || !editorAccess.editor}
              onChange={(documents) => update("documents", documents)}
            />
            <h3>Все сохранённые файлы</h3>
            {item.documents.filter((doc) => doc.relativePath).length ? (
              <div className="file-list">
                {item.documents
                  .filter((doc) => doc.relativePath)
                  .map((doc) => (
                    <div key={doc.id}>
                      <span>▧</span>
                      <div>
                        <strong>{doc.fileName}</strong>
                        <small>
                          {categoryLabels[doc.category]} ·{" "}
                          {doc.name || doc.type}
                        </small>
                      </div>
                    </div>
                  ))}
              </div>
            ) : (
              <div className="empty-inline">
                Файлы не прикреплены. Их можно добавить внутри диплома,
                сертификата или договора.
              </div>
            )}
          </>
        )}
        {tab === "notes" && (
          <>
            <h3>Примечания и история</h3>
            <label>
              Примечания
              <textarea
                rows={10}
                value={item.notes}
                onChange={(event) => update("notes", event.target.value)}
              />
            </label>
            {record && (
              <div className="history-note">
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
                        disabled={saving || needsRefresh || attaching || !editorAccess.editor}
                        onClick={() => restore(entry.id)}
                      >
                        Вернуть эту версию
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </>
        )}
        </fieldset>
      </div>
      <footer>
        <span
          className="drawer-completeness"
          title={
            requirements.missing.length
              ? `Не хватает: ${requirements.missing.join(", ")}`
              : "Сведения заполнены. Соответствие конкретной закупке не проверено."
          }
        >
          Полнота карточки: {requirements.met} из {requirements.total}
          {requirements.missing.length
            ? ` · нет: ${requirements.missing.join(", ")}`
            : " · заполнено"}
          {` · ${staffAttachmentSummary(requirements.files).label}`}
        </span>
        <button
          className="secondary"
          type="button"
          disabled={saving || attaching}
          onClick={requestClose}
        >
          Отмена
        </button>
        <button className="primary" type="button" disabled={!editorAccess.editor || saving || needsRefresh || attaching} onClick={() => void save()}>
          {submitting ? "Сохраняем…" : "Сохранить карточку"}
        </button>
      </footer>
    </aside>
    </DrawerBackdrop>
    {discardConfirmation}
  </>
  );
}

function OrganizationalAssignmentsEditor({
  focus,
  assignments,
  onChange,
  validationAttempt = 0,
}: {
  focus?:StaffFocus;
  assignments: OrganizationalAssignment[];
  onChange: (items: OrganizationalAssignment[]) => void;
  validationAttempt?: number;
}) {
  const update = (id: string, patch: Partial<OrganizationalAssignment>) =>
    onChange(
      assignments.map((entry) =>
        entry.id === id ? { ...entry, ...patch } : entry,
      ),
    );
  const makePrimary = (id: string) =>
    onChange(
      assignments.map((entry) => ({ ...entry, isPrimary: entry.id === id })),
    );
  return (
    <>
      <div className="inline-heading">
        <div>
          <h3>Юрлица, отделы и оформление</h3>
          <p>
            У сотрудника может быть несколько назначений. Основное используется
            в реестре и календаре.
          </p>
        </div>
        <button
          className="primary"
          type="button"
          onClick={() =>
            onChange([
              ...assignments,
              {
                ...emptyOrganizationalAssignment(),
                isPrimary: assignments.length === 0,
              },
            ])
          }
        >
          Добавить назначение
        </button>
      </div>
      {assignments.map((assignment) => (
        <CollapsibleEditorBlock
          key={assignment.id}
          title={assignment.position.trim() || assignment.legalEntity.trim() || "Новое назначение"}
          summary={[assignment.legalEntity, assignment.department, assignment.isPrimary ? "Основное" : "Дополнительное"].filter(Boolean).join(" · ")}
          defaultExpanded={(focus?.tab==="work"&&focus.id===assignment.id) || !assignment.legalEntity.trim() || !assignment.department.trim() || !assignment.position.trim()}
          revealKey={invalidPeriod(assignment.startDate, assignment.endDate) || !assignment.legalEntity.trim() || !assignment.department.trim() || !assignment.position.trim() || assignment.engagementType === "Не указано" || (assignment.engagementType === "Иное" && !assignment.engagementOther.trim()) ? validationAttempt : 0}
        >
          <div className="document-card-header">
            <label className="checkbox-row">
              <input
                type="radio"
                name="primary-assignment"
                checked={assignment.isPrimary}
                onChange={() => makePrimary(assignment.id)}
              />{" "}
              Основное назначение
            </label>
            <button
              className="icon-button danger"
              type="button"
              disabled={assignments.length === 1}
              aria-label={`Удалить назначение ${assignment.position || assignment.legalEntity || "без названия"}`}
              onClick={() =>
                onChange(
                  assignments.filter((entry) => entry.id !== assignment.id),
                )
              }
            >
              ×
            </button>
          </div>
          <div className="form-grid">
            <label>
              Юрлицо *
              <input
                data-autofocus={focus?.tab==="work"&&focus.id===assignment.id&&focus.field==="legalEntity"||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={assignment.legalEntity}
                onChange={(event) =>
                  update(assignment.id, { legalEntity: event.target.value })
                }
              />
            </label>
            <label>
              Отдел *
              <input
                value={assignment.department}
                onChange={(event) =>
                  update(assignment.id, { department: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Должность / роль *
              <input
                value={assignment.position}
                onChange={(event) =>
                  update(assignment.id, { position: event.target.value })
                }
              />
            </label>
            <label>
              Основание
              <select
                data-autofocus={focus?.tab==="work"&&focus.id===assignment.id&&focus.field==="engagementType"||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={assignment.engagementType}
                onChange={(event) =>
                  update(assignment.id, {
                    engagementType: event.target
                      .value as OrganizationalAssignment["engagementType"],
                  })
                }
              >
                {cooperationBases.map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            </label>
            <label>
              Статус
              <select
                data-autofocus={focus?.tab==="work"&&focus.id===assignment.id&&focus.field==="status"||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={assignment.status}
                onChange={(event) =>
                  update(assignment.id, {
                    status: event.target
                      .value as OrganizationalAssignment["status"],
                  })
                }
              >
                {workStatuses.map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            </label>
            {assignment.engagementType === "Иное" && (
              <label className="wide">
                Пояснение основания *
                <input
                  value={assignment.engagementOther}
                  onChange={(event) =>
                    update(assignment.id, {
                      engagementOther: event.target.value,
                    })
                  }
                />
              </label>
            )}
            <label className="wide">
              Реквизиты основания
              <input
                value={assignment.basisNumber}
                onChange={(event) =>
                  update(assignment.id, { basisNumber: event.target.value })
                }
                placeholder="Номер трудового договора, ГПХ или соглашения"
              />
            </label>
            <label>
              Дата начала
              <input
                type="date"
                data-autofocus={focus?.tab==="work"&&focus.id===assignment.id&&focus.field==="startDate"||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={assignment.startDate}
                onChange={(event) =>
                  update(assignment.id, { startDate: event.target.value })
                }
              />
            </label>
            <label>
              Дата окончания
              <input
                type="date"
                data-autofocus={focus?.tab==="work"&&focus.id===assignment.id&&focus.field==="endDate"||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={assignment.endDate}
                onChange={(event) =>
                  update(assignment.id, { endDate: event.target.value })
                }
              />
            </label>
            <label className="wide">
              Комментарий
              <textarea
                rows={2}
                value={assignment.notes}
                onChange={(event) =>
                  update(assignment.id, { notes: event.target.value })
                }
              />
            </label>
          </div>
        </CollapsibleEditorBlock>
      ))}
    </>
  );
}

const documentExtensions = ["pdf", "png", "jpg", "jpeg", "doc", "docx"];

function DocumentsEditor({
  runAttachment,
  onFileError,
  validationAttempt,
  focus,
  previous,
  title,
  categories,
  recordId,
  documents,
  onChange,
  disabled = false,
}: {
  focus?:StaffFocus;
  previous?:StaffDocument[];
  validationAttempt: number;
  runAttachment: (operation: () => Promise<void>) => Promise<void>;
  onFileError: (message: string) => void;
  title: string;
  categories: StaffDocument["category"][];
  recordId: string;
  documents: StaffDocument[];
  onChange: (items: StaffDocument[]) => void;
  disabled?: boolean;
}) {
  const visible = documents.filter((item) =>
    categories.includes(item.category),
  );
  const update = (id: string, patch: Partial<StaffDocument>) =>
    onChange(
      documents.map((item) => (item.id === id ? editDocument(item,patch) : item)),
    );
  const addFile = async (doc: StaffDocument) => {
    const path = await chooseOpenPath("Выберите подтверждающий документ", documentExtensions);
    if (!path) return;
    // The Windows picker also accepts a manually entered filename outside its filter.
    const name = path.split(/[\\/]/).pop() || "";
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || !documentExtensions.includes(name.slice(dot + 1).toLowerCase())) {
      onFileError("Не удалось прикрепить файл. Неподдерживаемый формат. Выберите PDF, PNG, JPG, JPEG, DOC или DOCX.");
      return;
    }
    const attachment = await copyAttachment(path, "staff", recordId);
    update(doc.id, {
      verifiedOn: "", verificationSource:"",
      relativePath: attachment.relativePath,
      fileName: attachment.fileName,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256,
      mimeType: attachment.mimeType,
    });
  };
  const openFile = async (doc: StaffDocument) => {
    if (!doc.relativePath) return;
    const workspace = await getWorkspaceInfo();
    const separator = workspace.root.includes("\\") ? "\\" : "/";
    await openPath(
      `${workspace.root}${separator}${doc.relativePath.replace(/\//g, separator)}`,
    );
  };
  const removeDocument = async (doc: StaffDocument) => {
    if (
      !(await confirmAction(
        `Удалить запись «${doc.name || doc.type || "Документ"}» из карточки? Файл будет удалён при очистке непривязанных вложений после сохранения.`,
      ))
    )
      return;
    onChange(documents.filter((item) => item.id !== doc.id));
  };
  return (
    <>
      <div className="inline-heading">
        <div>
          <h3>{title}</h3>
          <p>Каждый документ хранится отдельной записью.</p>
        </div>
        <button
          className="primary"
          type="button"
          onClick={() =>
            onChange([...documents, emptyStaffDocument(categories[0])])
          }
        >
          Добавить документ
        </button>
      </div>
      {visible.length === 0 && (
        <div className="empty-inline">Документов пока нет.</div>
      )}
      {visible.map((doc) => (
        <CollapsibleEditorBlock
          key={doc.id}
          title={doc.name.trim() || doc.type.trim() || doc.fileName || "Новый документ"}
          summary={[categoryLabels[doc.category], doc.seriesNumber && staffDocumentNumber(doc.seriesNumber), doc.fileName ? "Файл прикреплён" : "Без файла"].filter(Boolean).join(" · ")}
          revealKey={invalidDocumentPeriod(doc) ? validationAttempt : 0}
          defaultExpanded={(focus?.tab==="certificates"&&focus.id===doc.id)||(!doc.name.trim() && !doc.type.trim() && !doc.fileName)}
        >
          <div className="document-card-header">
            <select
              aria-label="Категория документа"
              value={doc.category}
              onChange={(event) =>
                update(doc.id, {
                  category: event.target.value as StaffDocument["category"],
                })
              }
            >
              <option value="education">Диплом / образование</option>
              <option value="certificate">Сертификат</option>
              <option value="permit">Удостоверение / допуск</option>
              <option value="contract">Договор</option>
              <option value="other">Другое · Все файлы</option>
            </select>
            <button
              className="icon-button danger"
              type="button"
              aria-label={`Удалить документ ${doc.name || doc.type || "без названия"}`}
              onClick={() => void removeDocument(doc)}
            >
              ×
            </button>
          </div>
          <div className="form-grid">
            <label>
              Тип
              <input
                value={doc.type}
                onChange={(event) =>
                  update(doc.id, { type: event.target.value })
                }
                placeholder="Диплом, удостоверение…"
              />
            </label>
            <label>
              Название
              <input
                data-autofocus={focus?.tab==="certificates"&&focus.id===doc.id||undefined} onFocus={e=>e.currentTarget.scrollIntoView({block:"nearest"})} value={doc.name}
                onChange={(event) =>
                  update(doc.id, { name: event.target.value })
                }
              />
            </label>
            <label>
              Серия / номер
              <input
                value={doc.seriesNumber}
                onChange={(event) =>
                  update(doc.id, { seriesNumber: event.target.value })
                }
              />
            </label>
            <label>
              Кем выдан
              <input
                value={doc.issuer}
                onChange={(event) =>
                  update(doc.id, { issuer: event.target.value })
                }
              />
            </label>
            <StaffOptionalDateField
              label="Дата выдачи"
              value={doc.issuedDate}
              disabled={disabled}
              onChange={(value) => update(doc.id, { issuedDate: value })}
            />
            <label>Вид подтверждения<select value={doc.evidenceKind||""} onChange={e=>update(doc.id,{evidenceKind:e.target.value as StaffDocument["evidenceKind"]})}>
              <option value="">По категории и названию</option><option value="professional">Профессиональный сертификат</option><option value="course">Курс</option>
              <option value="training">Повышение квалификации</option><option value="degree">Диплом</option><option value="qualification">Аттестат</option>
              <option value="employment">Трудовые отношения</option><option value="project">Проектный опыт</option><option value="other">Другое</option>
            </select></label>
            <label className="checkbox-row"><input type="checkbox" checked={!!doc.disclosureBlocked} onChange={e=>update(doc.id,{disclosureBlocked:e.target.checked})}/>Запретить передачу документа</label>
            {doc.category==="certificate"&&previous?.some(old=>old.id===doc.id&&isExtension(old,doc))&&
              <p className="notice warning wide">Продление сохранится как новая версия. Прежний файл и проверка останутся в истории. Подтвердите новый экземпляр и разрешение в отдельной версии.</p>}
            {doc.renewalOf&&<small>Продление · предыдущий документ {documents.find(d=>d.id===doc.renewalOf)?.seriesNumber||"в истории"}</small>}
            <label>Проверено<input type="date" max={new Date().toLocaleDateString("sv-SE")} value={doc.verifiedOn||""} onChange={e=>update(doc.id,{verifiedOn:e.target.value})}/></label>
              <label>Источник проверки<input value={doc.verificationSource||""} onChange={e=>update(doc.id,{verificationSource:e.target.value})}/></label>
              {doc.category==="certificate"&&<>
              <button className="secondary small" type="button" onClick={()=>onChange([...documents,newCertificateVersion(doc)])}>Добавить продление с новым файлом</button>
              <StaffOptionalDateField
                label="Дата экзамена"
                value={doc.examDate || ""}
                disabled={disabled}
                onChange={(value) => update(doc.id, { examDate: value })}
              />
              <label>
                Статус в исходном реестре
                <select aria-label="Статус в исходном реестре" value={doc.reportedValidity || ""} onChange={(event) => update(doc.id, { reportedValidity: event.target.value as StaffDocument["reportedValidity"] })}>
                  <option value="">Не указан</option><option value="Да">Да</option><option value="Нет">Нет</option>
                </select>
                <small>Историческая отметка реестра, не подтверждение действия сегодня.</small>
              </label>
            </>}
            <StaffOptionalDateField
              label="Срок действия"
              value={doc.expiresDate}
              disabled={disabled || doc.unlimited}
              onChange={(value) => update(doc.id, { expiresDate: value })}
            />
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={doc.unlimited}
                onChange={(event) =>
                  update(doc.id, {
                    unlimited: event.target.checked,
                    expiresDate: event.target.checked ? "" : doc.expiresDate,
                  })
                }
              />{" "}
              Бессрочный
            </label>
            <label className="wide">
              Комментарий
              <textarea
                rows={2}
                value={doc.comment}
                onChange={(event) =>
                  update(doc.id, { comment: event.target.value })
                }
              />
            </label>
          </div>
          <div className="document-file">
            {doc.fileName ? (
              <span title={doc.sha256}>
                ▧ {doc.fileName}
                {doc.sizeBytes
                  ? ` · ${(doc.sizeBytes / 1024 / 1024).toFixed(1)} МБ`
                  : ""}
              </span>
            ) : (
              <span className="muted">Файл не сохранён</span>
            )}
            <div className="button-row">
              {doc.relativePath && (
                <button
                  className="secondary small"
                  type="button"
                  onClick={() => openFile(doc).catch(reason => onFileError("Не удалось открыть файл. Проверьте доступ к рабочей папке. " + String(reason)))}
                >
                  Открыть
                </button>
              )}
              <button
                className="secondary small"
                type="button"
                onClick={() => runAttachment(() => addFile(doc))}
              >
                {doc.fileName ? "Заменить файл" : "Добавить файл"}
              </button>
            </div>
          </div>
        </CollapsibleEditorBlock>
      ))}
    </>
  );
}
