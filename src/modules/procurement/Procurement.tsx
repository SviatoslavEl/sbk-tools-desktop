import { useMinuteClock } from "../../hooks/useMinuteClock";
import { useDrawerError } from "../../hooks/useDrawerError";
import { dateText } from "../../lib/calendarDate";
import { selectableCell } from "../../components/selectableCell";
import { RegistryIcon } from "../contracts/RegistryIcon";
import { BidFold, RequirementFold } from "./BidFold";
import { procurementCurrency, rubleNmc } from "./invitationPrice";
import { BidPackage } from "./BidPackage";
import { Correspondence, InvitationPanel } from "./InvitationPanel";
import { Applicant, DecisionSummary } from "./AssessmentPanel";
import { assessment, criterion, freshLinks } from "./assessment";
import { staffProofChanged } from "./staffProof";
import { listRecords, writeTextFile } from "../../lib/storage";
import { matchTerms } from "../search/terms";
import { MAX_AMOUNT, amountIssue } from "../calculator/amount";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/Dialog";
import { DrawerBackdrop } from "../../components/DrawerBackdrop";
import { useRecords } from "../../hooks/useRecords";
import { useViewState } from "../../hooks/useViewState";
import type { IntelligenceHandoff } from "../intelligence/workbenchTypes";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import { chooseSavePath, exportText } from "../../lib/files";
import { writeXlsx, type StoredRecord } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { vatRates, type CalculatorData, type VatRate } from "../calculator/types";
import type { ContractData } from "../contracts/types";
import type { StaffData } from "../staff/types";
import { RegistryCellText } from "../contracts/RegistryOverviewCells";
import {
  buildRebidSteps,
  markSignificantChange,
  procurementNmcIssue,
  procurementWarnings,
  suggestedExperience,
  suggestedTeam,
  type RebidPreset,
} from "./domain";
import {
  anonymousCalculationBody,
  documentHtml,
  experienceReferenceBody,
  money,
  nmcLabel,
  safeBase,
  reviewedMatrix,
  summaryBody,
  teamListBody,
  workAllocationBody,
} from "./documents";
import {
  complianceStatuses,
  emptyChecklist,
  emptyPartner,
  emptyPriceRound,
  emptyProcurement,
  emptyRequirement,
  evidenceKinds,
  normalizeProcurement,
  procurementStatuses,
  type ProcurementData,
  type SnapshotLink,
} from "./types";
import { Stage2Workspace } from "./Stage2Workspace";
import { procurementDeadline } from "./deadlines";
import { procurementWorkflow, stage2Section, workflowStage, type ProcurementSection } from "./workflow";
import "./procurement.css";
import { RegistryTableView, useRegistryColumns } from "../contracts/RegistryTableView";
import { useRegistryColumnWidths } from "../contracts/RegistryColumnWidths";
import "./procurement-registry.css";
import { snapshotDifferences, snapshotFieldLabels, snapshotValue } from "./snapshotComparison";
import type { ProposalData } from "../proposals/types";
import { ProcurementProposalSource } from "../proposals/ProcurementProposalSource";
import { RebidProposalExport } from "../proposals/RebidProposalExport";
import { RebidWorkbookDialog } from "./RebidWorkbookDialog";
import { SubmissionCheckDialog } from "./SubmissionCheckDialog";
import { attachCapturedSubmission, wasSubmissionCaptured, type SubmissionCapture } from "./submissionCapture";

type RequiredProcurementField = "name" | "customer" | "subject";

function blocksProcurementSave(item: ProcurementData, warning: string) {
  return warning.startsWith("Не заполнены") ||
    warning === procurementNmcIssue(item, item.status === "Черновик") ||
    warning.startsWith("Срок вопросов") ||
    warning.startsWith("Ставка НДС") ||
    warning.startsWith("Некорректно") ||
    warning.includes("превышает 100");
}

function snapshot(
  sourceModule: SnapshotLink["sourceModule"],
  record: StoredRecord<unknown>,
): SnapshotLink {
  return {
    id: crypto.randomUUID(),
    sourceModule,
    sourceId: record.id,
    title: record.title,
    capturedAt: new Date().toISOString(),
    snapshot: structuredClone(record.payload) as Record<string, unknown>,
  };
}

const procurementColumns = [
  { key: "name", label: "Закупка", compact: true, width: 144 },
  { key: "customer", label: "Заказчик", compact: true, width: 112 },
  { key: "subject", label: "Предмет", compact: false, width: 216 },
  { key: "nmc", label: "НМЦ", compact: true, width: 96 },
  { key: "platform", label: "Площадка", compact: false, width: 142 },
  { key: "deadline", label: "Подача", compact: true, width: 104 },
  { key: "status", label: "Статус", compact: true, width: 88 },
  { key: "matrix", label: "Матрица", compact: false, width: 102 },
];

export function ProcurementRegistry({ openRecordId, openField, onRecordOpened, onCreateProposal, intelligenceHandoff, onIntelligenceHandoffConsumed }: { openRecordId?: string; openField?:"deadline"; onRecordOpened?: () => void; onCreateProposal?: (proposal: ProposalData) => void; intelligenceHandoff?: Extract<IntelligenceHandoff, { destination: "procurement" }>; onIntelligenceHandoffConsumed?: () => void } = {}) {
  const workspaceAccess = useWorkspaceAccess();
  const readOnly = !workspaceAccess.editor;
  const store = useRecords<ProcurementData>("procurement");
  const [search, setSearch] = useViewState("procurement:search", "");
  const [status, setStatus] = useViewState("procurement:status", "");
  const [legacyDetails] = useViewState("procurement:table-details", false);
  const columns = useRegistryColumns("procurement", procurementColumns,
    legacyDetails ? procurementColumns.map(column => column.key) : null);
  const sizing = useRegistryColumnWidths("procurement", procurementColumns, columns.selected);
  const [forceTable, setForceTable] = useViewState("procurement:small-table", false);
  const compact = procurementColumns.every(c => columns.visible(c.key) === c.compact);
  const stackRows = compact && !forceTable;
  const [editing, setEditing] = useState<
    StoredRecord<ProcurementData> | "new" | null
  >(null);
  const [inbound,setInbound]=useState<ProcurementData>();
  const [intelligenceSeed, setIntelligenceSeed] = useState<{ id: string; data: ProcurementData } | null>(null);
  const consumedIntelligence = useRef("");
  useEffect(() => {
    if (!intelligenceHandoff || consumedIntelligence.current === intelligenceHandoff.id || editing || readOnly) return;
    consumedIntelligence.current = intelligenceHandoff.id;
    setIntelligenceSeed({ id: intelligenceHandoff.id, data: structuredClone(intelligenceHandoff.data) });
    setEditing("new");
    onIntelligenceHandoffConsumed?.();
  }, [intelligenceHandoff, editing, readOnly, onIntelligenceHandoffConsumed]);
  const [archiving, setArchiving] =
    useState<StoredRecord<ProcurementData> | null>(null);
  const [focusDeadline,setFocusDeadline]=useState(false);
  const [actionError, setActionError] = useState("");
  const [priceReview, setPriceReview] = useState<{sourceId:string; field:string}>();
  const [proposalSource, setProposalSource] = useState<StoredRecord<ProcurementData> | null>(null);
  useEffect(() => {
    if (!openRecordId || store.loading || store.error) return;
    const record = store.records.find((entry) => entry.id === openRecordId);
    if (record) {setFocusDeadline(openField==="deadline"); setEditing(record);}
    else setActionError("Закупка недоступна: возможно, её уже перенесли в архив. Обновите список.");
    onRecordOpened?.();
  }, [openField, openRecordId, onRecordOpened, store.loading, store.error, store.records]);
  const query = search.trim();
  const searched = useMemo(() => {
    if (!query) return store.records;
    return store.records.filter(({ payload: item }) => {
      const text = [item.name, item.customer, item.subject, item.platform].join(" ");
      return text.toLocaleLowerCase("ru-RU").includes(query.toLocaleLowerCase("ru-RU")) ||
        matchTerms(query, text).kind === "exact";
    });
  }, [store.records, query]);
  const filtered = status ? searched.filter(({payload}) => payload.status === status) : searched;
  const emptyReason = !searched.length ? "Измените поисковый запрос или снимите ограничение по тексту."
    : query ? "Совпадения по тексту есть, но у них другой статус." : "В реестре нет закупок с этим статусом.";
  const now = useMinuteClock();
  const byRecord = useMemo(() => new Map(store.records.map(record =>
    [record.id, procurementDeadline(record.payload, now)])), [store.records, now]);
  const deadlines = [...byRecord.values()];
  const stats = [
    ["Закупок",store.records.length],
    ["Просрочено",deadlines.filter(d=>d.overdue).length],
    ["Ближайшие 7 дней",deadlines.filter(d=>d.pending && !d.overdue && d.days!=null && d.days>=0 && d.days<=7).length],
    ["Подано",store.records.filter(r=>r.payload.status==="Подана").length],
    ["Побед",store.records.filter(r=>r.payload.status==="Победа").length],
  ];
  return (
    <div className="module-stack registry-module procurement-list">
      <div className="bid-stats" role="group" aria-label="Все закупки">
        {stats.map(([label, count], index) => (
          <span key={label} data-tone={["primary","rose","amber","blue","teal"][index]}>
            <RegistryIcon name={(["bids","clock","calendar","sent","won"] as const)[index]} />
            <span>{label}</span> <strong>{count}</strong>
          </span>
        ))}
      </div>
      {readOnly && (
        <div className="notice warning">
          <strong>Режим просмотра</strong>
          <span>{workspaceAccess.message}</span>
        </div>
      )}
      {(store.error || actionError) && <div className="notice error" role="alert">{store.error || actionError}</div>}
      <div className="registry-toolbar">
        <label className="search-box"><RegistryIcon name="search" />
          <input
            aria-label="Поиск по закупкам"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Поиск по закупкам" title="Название, заказчик, предмет, площадка"
          />
        </label>
        <label>
          <select aria-label="Статус закупки"
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="">Все статусы</option>
            {procurementStatuses.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        {!readOnly && (
          <div className="toolbar-actions">
            <InvitationPanel records={store.records} open={(value,row)=>{setInbound(value);setEditing(row||"new")}}/>
            <button
              className="primary"
              type="button"
              onClick={() => setEditing("new")}
            >
              <RegistryIcon name="plus" />Добавить закупку
            </button>
          </div>
        )}
      </div>
      <div className="surface table-surface registry-overview-surface procurement-registry">
        <RegistryTableView count={filtered.length} cacheNotice={store.cacheNotice}
          columns={procurementColumns} selected={columns.selected}
          onChange={columns.update} resetWidths={<>
            {compact && <button type="button" className="secondary small bid-table-switch"
              title={forceTable ? "Показывать все основные сведения без горизонтальной прокрутки" : "Перейти к таблице с настройкой ширины столбцов"}
              onClick={() => setForceTable(!forceTable)}>
              {forceTable ? "Список" : "Таблица"}
            </button>}
            {sizing.resetButton}
          </>} />
        {(query || status) && <div className="procurement-active-filters" data-workspace-viewer-allowed>
          {query && <button className="secondary small" type="button" aria-label="Снять ограничение по тексту"
            onClick={() => setSearch("")}>Поиск · {query} ×</button>}
          {status && <button className="secondary small" type="button" aria-label="Снять ограничение по статусу"
            onClick={() => setStatus("")}>Статус · {status} ×</button>}
          <button type="button" className="link-button" onClick={() => {setSearch(""); setStatus("");}}>Сбросить все</button>
        </div>}
        <span id="procurement-scroll-hint" hidden>Тяните границу столбца для изменения ширины. Двойной щелчок сбрасывает ширину. Дополнительные столбцы доступны при прокрутке по горизонтали.</span>
        <div {...sizing.scrollProps} className="table-scroll registry-overview-scroll" role="region" aria-label="Список закупок" aria-describedby="procurement-scroll-hint" tabIndex={0}>
          <table {...sizing.tableProps} data-stack={stackRows} className="registry-overview-table procurement-overview-table">
            {sizing.colgroup}
            <thead>
              <tr>
                {procurementColumns.filter(c => columns.visible(c.key)).map(({key, label}) =>
                  <th scope="col" key={key} className={key === "nmc" ? "registry-money-header" : undefined}>
                    {label}{sizing.grip(key, label)}
                  </th>)}
                <th className="registry-row-actions" scope="col">Действия</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((record) => {
                const item = record.payload;
                const deadline = byRecord.get(record.id)!;
                const compliance = reviewedMatrix(item);
                return (
                  <tr key={record.id}>
                    <td className="sticky-cell">
                        <button
                          className="link-button"
                          type="button"
                          {...selectableCell(() => setEditing(record))}
                        >
                          <strong className="registry-identifier-text" title={item.name}>{item.name}</strong>
                          <small>{dateText(record.updatedAt.slice(0, 10))}</small>
                        </button>
                    </td>
                    {columns.visible("customer") && <td className="bid-col-customer"><RegistryCellText text={item.customer} /></td>}
                    {columns.visible("subject") && <td className="wide-cell"><RegistryCellText text={item.subject} /></td>}
                    {columns.visible("nmc") && <td className="bid-col-nmc"><span className="bid-stack-label">НМЦ</span><span className="registry-money">{nmcLabel(item.nmc, item.nmcNotRequired === true,procurementCurrency(item))}</span></td>}
                    {columns.visible("platform") && <td><RegistryCellText text={item.platform || "—"} /></td>}
                    {columns.visible("deadline") && <td className="bid-col-deadline">
                      <span className="bid-stack-label">Подача</span>
                      <span className={`status ${deadline.tone}`}>
                        {dateText(item.submissionDeadline)} {item.submissionTime} {item.timeZone}
                      </span>
                      {deadline.label && <small>{deadline.label}</small>}
                    </td>}
                    {columns.visible("status") && <td className="bid-col-status"><span className="bid-row-status" data-status={item.status}>{item.status}</span></td>}
                    {columns.visible("matrix") && <td>
                      {compliance.confirmed} из {compliance.total}
                      {item.requirements.some(row=>row.evidenceKind==="Сотрудник" || row.evidenceKind==="Опыт")&&<small>по снимку</small>}
                    </td>}
                    <td className="registry-row-actions"><div className="row-actions">
                      <button className="secondary small" type="button" aria-label={`Открыть закупку ${item.name}`} onClick={() => setEditing(record)}>Открыть</button>
                      {onCreateProposal && <button className="secondary small" type="button" aria-label={`Создать КП из закупки ${item.name}`} onClick={() => setProposalSource(record)}>КП</button>}
                      {!readOnly && (
                        <button
                          className="icon-button danger"
                          type="button"
                          title="Переместить в архив"
                          aria-label={`Архивировать ${item.name}`}
                          onClick={() => setArchiving(record)}
                        >
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
                            <rect x="3" y="4" width="18" height="5" rx="1" />
                            <path d="M5 9v11h14V9M9 13h6" />
                          </svg>
                        </button>
                      )}
                    </div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {store.loading && <div className="empty-inline" role="status">Загружаем закупки…</div>}
        {!store.loading && !store.error && filtered.length === 0 && (
          <div className="empty-state">
            <span className="empty-icon">◆</span>
            <h2>
              {store.records.length
                ? "Ничего не найдено"
                : readOnly ? "В реестре пока нет закупок" : "Создайте первую закупку"}
            </h2>
            <p>{store.records.length ? emptyReason : "Требования, расчёты, команда, документы и переторжка будут собраны в одной карточке."}</p>
          </div>
        )}
      </div>
      {proposalSource && onCreateProposal && <ProcurementProposalSource data={normalizeProcurement({ ...proposalSource.payload })} recordId={proposalSource.id}
        onReview={(sourceId,field) => {
          setPriceReview({sourceId,field});
          setEditing(proposalSource);
          setProposalSource(null);
        }}
        onClose={() => setProposalSource(null)} onCreate={(proposal) => { setProposalSource(null); onCreateProposal(proposal); }} />}
      {editing && (
        <ProcurementEditor
          key={editing === "new" ? intelligenceSeed?.id || "new" : editing.id}
          record={editing === "new" ? undefined : editing}
          focusDeadline={focusDeadline}
          priceReview={priceReview}
          incoming={inbound}
          initialValue={editing === "new" ? intelligenceSeed?.data : undefined}
          readOnly={readOnly}
          onClose={() => { setFocusDeadline(false); setPriceReview(undefined); setInbound(undefined); setEditing(null); setIntelligenceSeed(null); }}
          onSave={async (item, id) => {
            const saved = await store.save(item.name, item, id, editing === "new" ? undefined : editing.updatedAt);
            setIntelligenceSeed(null);
            setInbound(undefined);setEditing(saved);
            return saved.payload;
          }}
        />
      )}
      {!readOnly && archiving && (
        <ConfirmDialog
          title="Переместить закупку в архив?"
          message={archiving.payload.name}
          confirmLabel="В архив"
          onClose={() => setArchiving(null)}
          onConfirm={async () => {
            await store.archive(archiving.id);
            setArchiving(null);
            setActionError("");
          }}
        />
      )}
    </div>
  );
}

export function ProcurementEditor({
  focusDeadline,
  priceReview,
  incoming,
  record,
  initialValue,
  onSave,
  onClose,
  readOnly = false,
}: {
  focusDeadline?:boolean;
  priceReview?: { sourceId:string; field:string };
  incoming?: ProcurementData;
  record?: StoredRecord<ProcurementData>;
  initialValue?: ProcurementData;
  onSave: (item: ProcurementData, id?: string) => Promise<ProcurementData | void>;
  onClose: () => void;
  readOnly?: boolean;
}) {
  const calculations = useRecords<CalculatorData>("calculator");
  const contracts = useRecords<ContractData>("contract-experience");
  const staff = useRecords<StaffData>("staff");
  const [item, setItem] = useState<ProcurementData>(
    incoming ? normalizeProcurement({...incoming}) : record
      ? normalizeProcurement(
          structuredClone(record.payload) as ProcurementData &
            Record<string, unknown>,
        )
      : initialValue ? normalizeProcurement(structuredClone(initialValue) as ProcurementData & Record<string, unknown>) : emptyProcurement(),
  );
  const [savedSnapshot, setSavedSnapshot] = useState(() => incoming || (initialValue && !record) ? "" : JSON.stringify(item));
  const dirty = JSON.stringify(item) !== savedSnapshot;
  useEffect(()=>{
    if(!focusDeadline)return;
    const frame=requestAnimationFrame(()=>{
      const el=document.querySelector<HTMLInputElement>("[data-sbk-deadline]");
      el?.focus(); el?.scrollIntoView({block:"center"});
    });
    return ()=>cancelAnimationFrame(frame);
  },[focusDeadline]);
  const [expanded, setExpanded] = useState(false);
  const [selectionQuery,setSelectionQuery] = useState("");
  const [showReview, setShowReview] = useState(false);
  const drawerBody = useRef<HTMLDivElement>(null);
  const [tab, changeTab] = useState<ProcurementSection>(priceReview
    ? priceReview.sourceId.startsWith("scenario:") ? "s2:finance" : "calculations"
    : "main");
  useEffect(() => {
    if (!priceReview) return;
    const frame = requestAnimationFrame(() => {
      const row = Array.from(document.querySelectorAll<HTMLElement>("[data-price-source]"))
        .find(node=>node.dataset.priceSource === priceReview.sourceId);
      const target = Array.from(row?.querySelectorAll<HTMLElement>("[data-price-field]") ?? [])
        .find(input=>input.dataset.priceField === priceReview.field);
      (target ?? row)?.focus();
      (target ?? row)?.scrollIntoView({block:"center"});
    });
    return () => cancelAnimationFrame(frame);
  },[priceReview]);
  function setTab(section: ProcurementSection) {
    setShowReview(false);
    changeTab(section);
    if (drawerBody.current) drawerBody.current.scrollTop = 0;
  }
  const activeStage = workflowStage(tab);
  const expertSection = stage2Section(tab);
  const [error, setError, errorPanel] = useDrawerError();
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const focusField = useRef<RequiredProcurementField | null>(null);
  const requiredFieldRefs = useRef<Record<RequiredProcurementField, HTMLInputElement | HTMLTextAreaElement | null>>({ name: null, customer: null, subject: null });
  const validationSummaryRef = useRef<HTMLDivElement | null>(null);
  const fieldId = useRef(crypto.randomUUID()).current;
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const [savedMessage, setSavedMessage] = useState("");
  const [cost, setCost] = useState("");
  const [rebidVat, setRebidVat] = useState<VatRate | "">(() => {
    const rate = item.participationScenarios.find((entry) => entry.selected)?.vatRate ?? item.calculations[0]?.snapshot.priceVatRate;
    return vatRates.includes(rate as VatRate) ? rate as VatRate : "";
  });
  const [rebidOffersOpen, setRebidOffersOpen] = useState(false);
  const [rebidWorkbookOpen, setRebidWorkbookOpen] = useState(false);
  const [submissionCheckOpen, setSubmissionCheckOpen] = useState(false);
  const [stepCount, setStepCount] = useState(6);
  const [reduction, setReduction] = useState(1);
  const [rebidPreset, setRebidPreset] = useState<RebidPreset>("comfort");
  const warnings = procurementWarnings(item);
  const requiredErrors: Record<RequiredProcurementField, string> = {
    name: item.name.trim() ? "" : "Укажите название закупки.",
    customer: item.customer.trim() ? "" : "Укажите заказчика.",
    subject: item.subject.trim() ? "" : "Укажите предмет закупки.",
  };
  const fieldErrors = validationAttempted ? requiredErrors : { name: "", customer: "", subject: "" };
  const blockingWarnings = [
    ...Object.values(requiredErrors).filter(Boolean),
    ...warnings.filter((warning) => blocksProcurementSave(item, warning) && !warning.startsWith("Не заполнены")),
  ];
  const recommendations = warnings.filter((warning) => !blocksProcurementSave(item, warning));
  useEffect(() => {
    if (!focusRequest || readOnlyRef.current || saveInFlight.current) return;
    const target = focusField.current ? requiredFieldRefs.current[focusField.current] : validationSummaryRef.current;
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }, [focusRequest]);
  const protectedClose = () => { if (!saveInFlight.current) onClose(); };
  const { requestClose: checkClose, confirmation: discardConfirmation } = useUnsavedChanges(dirty, protectedClose);
  const requestClose = () => { if (!saveInFlight.current) checkClose(); };
  const liveContracts = contracts.loading||contracts.stale||contracts.error ? [] : contracts.records;
  const liveStaff = staff.loading||staff.stale||staff.error ? [] : staff.records;
  const compliance = reviewedMatrix(item,liveStaff,liveContracts);
  const review = assessment(item, liveStaff, liveContracts);
  const attention = review.pending.filter(x => x.row.evidenceKind === "Сотрудник").length
    + recommendations.length + (item.goNoGoDecision.requiresReview ? 1 : 0);
  const rebid = useMemo(() => {
    try {
      if (item.nmc > 0 && !rubleNmc(item)) throw new Error("Сначала подтвердите рублёвую цену. Переторжка с иностранной НМЦ недоступна.");
      if (item.nmcNotRequired === true && item.nmc === 0) throw new Error("Для переторжки нужна НМЦ, от которой считаются шаги снижения.");
      if (cost.trim() === "" || rebidVat === "") throw new Error("Укажите затраты без НДС и ставку НДС предложения.");
      const issue = amountIssue(cost);
      if (issue) throw new Error(issue);
      return { steps: buildRebidSteps(rubleNmc(item), Number(cost), stepCount, reduction, rebidPreset, rebidVat), error: "" };
    } catch (reason) {
      return { steps: [], error: reason instanceof Error ? reason.message : String(reason) };
    }
  }, [item.nmc, item.nmcNotRequired, item.nmcCurrency, item.invitation, cost, stepCount, reduction, rebidPreset, rebidVat]);
  const { steps } = rebid;
  const update = <K extends keyof ProcurementData>(
    key: K,
    value: ProcurementData[K],
  ) => {
    if (readOnlyRef.current || saveInFlight.current) return;
    setError("");
    setSavedMessage("");
    setItem((current) => markSignificantChange({ ...current, [key]: value }));
  };
  const save = async () => {
    if (readOnlyRef.current || saveInFlight.current) return;
    setValidationAttempted(true);
    if (blockingWarnings.length) {
      setError("");
      setSavedMessage("");
      focusField.current = (["name", "customer", "subject"] as const).find((key) => requiredErrors[key]) || null;
      if (focusField.current) setTab("main");
      setFocusRequest((current) => current + 1);
      return;
    }
    try {
      await persist(item);
    } catch (reason) {
      setError(`Закупка не сохранена. Введённые данные остаются в карточке. ${reason instanceof Error ? reason.message : String(reason)}`);
    }
  };
  const persist = async (next: ProcurementData) => {
    if (readOnlyRef.current || saveInFlight.current) throw new Error("Сохранение пока недоступно. Проверьте режим редактора.");
    saveInFlight.current = true;
    setSaving(true);
    setSavedMessage("");
    try {
      const saved = await onSave(normalizeProcurement({ ...next }), record?.id);
      const current = saved ? normalizeProcurement({ ...saved }) : next;
      setItem(current);
      setSavedSnapshot(JSON.stringify(current));
      setError("");
      setSavedMessage("Закупка сохранена в рабочей папке.");
    } finally { saveInFlight.current = false; setSaving(false); }
  };
  const saveCapturedSubmission = async (capture: SubmissionCapture) => {
    if (readOnlyRef.current || saveInFlight.current) throw new Error("Сохранение пока недоступно. Проверьте режим редактора.");
    const next = wasSubmissionCaptured(item, capture.sentDate, capture.selected) ? item : attachCapturedSubmission(item, capture);
    if (blockingWarnings.length) {
      setItem(next);
      throw new Error("Исправьте ошибки карточки закупки и сохраните её. Копии КП и ТП уже добавлены в черновик.");
    }
    try {
      await persist(next);
    } catch (reason) {
      setItem(next);
      throw reason;
    }
  };
  const addLink = (
    key: "calculations" | "experience" | "team",
    link: SnapshotLink,
  ) => {
    if (item[key].some((existing) => existing.sourceId === link.sourceId))
      return;
    update(key, [...item[key], link]);
  };
  const remove = <
    K extends
      | "requirements"
      | "partners"
      | "checklist"
      | "priceHistory"
      | "calculations"
      | "experience"
      | "team",
  >(
    key: K,
    id: string,
  ) =>
    update(
      key,
      item[key].filter((entry) => entry.id !== id) as ProcurementData[K],
    );
  const exportInFlight = useRef(false);
  const [exporting, setExporting] = useState(false);
  async function runExport(write: () => Promise<unknown>) {
    if (exportInFlight.current || saveInFlight.current) return;
    exportInFlight.current = true;
    setExporting(true);
    setError("");
    try {
      await write();
    } catch (reason) {
      setError("Не удалось выгрузить документ. " + (reason instanceof Error ? reason.message : String(reason)));
    } finally {
      exportInFlight.current = false;
      setExporting(false);
    }
  }
  const reference = async (team:boolean) => {
    const title=team?"Состав команды":"Справка об опыте";
    const path=await chooseSavePath(title,team?"команда.html":"опыт.html",["html"]);
    if(!path) return;
    const links=team?item.team:item.experience;
    const current=await listRecords(team?"staff":"contract-experience");
    const allowed=freshLinks(links,current).filter(l=>team || ["discloseCustomer","discloseSubject","discloseAmount","discloseNumber"].every(k=>l.snapshot[k]===true));
    if(!links.length || links.length!==allowed.length) throw new Error("Снимок устарел, не выбран или раскрытие не разрешено. Проверьте раздел «Опыт и команда».");
    if(team && item.requirements.some(row=>row.evidenceKind==="Сотрудник" && row.status!=="Неприменимо" &&
      (row.mandatory||row.rule?.staffProof) && !criterion(item,row,current).confirmed))
      throw new Error("Сверьте сотрудника, назначение и версию документа до выдачи состава команды.");
    if(!team && item.requirements.some(row=>row.evidenceKind==="Опыт" && row.status!=="Неприменимо" &&
      row.rule?.proofIds?.length && !criterion(item,row,undefined,current as StoredRecord<ContractData>[]).confirmed)){
      throw Error("Сверьте требования и подтвердите актуальный подбор до выдачи справки.");
    }
    const body=team?teamListBody(item):experienceReferenceBody(item);
    await writeTextFile(path,documentHtml(item,title,body));
  };
  const exportSummary = async () => {
    const path = await chooseSavePath("Сводка закупки", `${safeBase(item.name)}-сводка.html`, ["html"]);
    if (!path) return;
    // The file dialog may stay open while a certificate or consent changes.
    const confirmed = item.requirements.filter(row => row.status === "Подтверждено");
    const [people, experience] = await Promise.all([
      confirmed.some(row => row.evidenceKind === "Сотрудник") ? listRecords<StaffData>("staff") : [],
      confirmed.some(row => row.evidenceKind === "Опыт") ? listRecords<ContractData>("contract-experience") : [],
    ]);
    await writeTextFile(path, documentHtml(item, "Сводка закупки", summaryBody(item, people, experience)));
  };
  const exportHtmlDocument = async (
    label: string,
    suffix: string,
    body: string,
  ) =>
    exportText(
      label,
      `${safeBase(item.name)}-${suffix}.html`,
      ["html"],
      documentHtml(item, label, body),
    );
  const exportChecklist = async () => {
    const path = await chooseSavePath(
      "Чек-лист подачи",
      `${safeBase(item.name)}-чек-лист.xlsx`,
      ["xlsx"],
    );
    if (path)
      await writeXlsx(path, {
        sheetName: "Чек-лист",
        rows: [
          ["Готово", "Пункт", "Ответственный", "Срок"],
          ...item.checklist.map((row) => [
            row.done ? "Да" : "Нет",
            row.text,
            row.responsible,
            row.dueDate,
          ]),
        ],
      });
  };
  const exportRebid = async () => {
    if (!steps.length) return;
    const path = await chooseSavePath(
      "Таблица переторжки",
      `${safeBase(item.name)}-переторжка.xlsx`,
      ["xlsx"],
    );
    if (!path) return;
    await writeXlsx(path, {
      sheetName: "Переторжка",
      rows: [
        ["Шаг", "Цена с НДС", "Снижение от НМЦ", "Прибыль без НДС", "Маржа, %", "Убыток"],
        ...steps.map((step) => [
          String(step.number),
          String(step.price),
          String(step.reduction),
          String(step.profit),
          step.margin.toFixed(2),
          step.loss ? "Да" : "Нет",
        ]),
      ],
    });
  };
  return (<>
    <DrawerBackdrop onClose={requestClose}>
    <aside
      className={"detail-drawer procurement-drawer" + (expanded?" bid-expanded":"")}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${fieldId}-title`}
    >
      <header>
        <div className="bid-heading">
          <h2 id={`${fieldId}-title`} title={item.name}>{record ? item.name || "Без названия" : "Новая закупка"}</h2>
          <p>{readOnly ? "Режим просмотра" : item.status} · рев. {item.revision}
            {dirty ? " · есть несохранённые изменения" : record ? ` · сохранено ${new Date(record.updatedAt).toLocaleString("ru-RU")}` : " · ещё не сохранена"}
          </p>
        </div>
        <button type="button" className="secondary small" aria-pressed={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"Свернуть":"Развернуть"}</button>
        <button className="icon-button" type="button" aria-label="Закрыть карточку закупки" title="Закрыть" onClick={requestClose}>
          ×
        </button>
      </header>
      <div className="bid-navigation" data-workspace-viewer-allowed>
        <nav className="drawer-tabs procurement-workflow" aria-label="Этапы подготовки закупки">
          {procurementWorkflow.map((stage, index) => (
            <button
              key={stage.id}
              className={activeStage.id === stage.id ? "active" : ""}
              aria-current={activeStage.id === stage.id ? "step" : undefined}
              type="button"
              onClick={() => setTab(stage.sections[0][0])}
            >
              <span>{index + 1}</span> {stage.label}
            </button>
          ))}
        </nav>
        <div className="bid-navigation-row">
          <label className="bid-stage-select">
            <select aria-label="Этап подготовки закупки" value={activeStage.id}
              onChange={(event) => {
                const stage = procurementWorkflow.find(({ id }) => id === event.target.value);
                if (stage) setTab(stage.sections[0][0]);
              }}>
              {procurementWorkflow.map((stage, index) =>
                <option key={stage.id} value={stage.id}>{index + 1}. {stage.label}</option>)}
            </select>
          </label>
          {activeStage.sections.length > 1 && <label className="procurement-section-select">
            <span>Раздел</span>
            <select aria-label={`Раздел этапа «${activeStage.label}»`} value={tab}
              onChange={(event) => setTab(event.target.value as ProcurementSection)}>
              {activeStage.sections.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>}
          <button type="button" className="secondary small bid-review-toggle"
            aria-expanded={showReview} aria-controls={`${fieldId}-review`}
            onClick={() => {
              setShowReview(!showReview);
              if (drawerBody.current) drawerBody.current.scrollTop = 0;
            }}>
            Сводка
            {review.blockers.length > 0 && <span className="bid-blockers">Препятствий {review.blockers.length}</span>}
            {attention > 0 && <span className="bid-attention">Уточнить {attention}</span>}
            <span aria-hidden="true">{showReview ? "▴" : "▾"}</span>
          </button>
        </div>
      </div>
      <div className="drawer-body" ref={drawerBody}>
        <section className="bid-review" id={`${fieldId}-review`} hidden={!showReview}>
          {showReview && <DecisionSummary item={item} review={review} navigate={setTab}/>}
          {recommendations.length > 0 && (
            <div className="notice warning procurement-recommendations" role="note" aria-label="Рекомендации по закупке">
              <strong>Рекомендации · не блокируют сохранение</strong>
              <ul>{recommendations.map((warning) => <li key={warning}>{warning}</li>)}</ul>
            </div>
          )}
        </section>
        {([...item.team,...item.experience,...item.calculations]).some(l=>{
          const store=l.sourceModule==="staff"?staff:l.sourceModule==="calculator"?calculations:contracts;
          if(store.loading)return false;
          const row=store.records.find(r=>r.id===l.sourceId);
          return !row || !!snapshotDifferences(l.snapshot,row.payload)?.length;
        })&&<div className="notice warning">Реестр изменился или недоступен. Выводы по снимкам требуют проверки. <button type="button" className="secondary small" onClick={()=>setTab("links")}>Сверить опыт и команду</button><button type="button" className="secondary small" onClick={()=>setTab("calculations")}>Сверить расчёты</button></div>}
        {exporting && <div className="notice" role="status">Подготовка документа…</div>}
        {error && <div className="notice error" role="alert" ref={errorPanel} tabIndex={-1}>{error}</div>}
        {savedMessage && <div className="notice success" role="status">{savedMessage}</div>}
        {validationAttempted && blockingWarnings.length > 0 && (
          <div className="notice error procurement-validation-summary" role="alert" aria-label="Ошибки сохранения закупки" tabIndex={-1} ref={validationSummaryRef}>
            <strong>Нужно исправить перед сохранением</strong>
            <ul>{blockingWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
          </div>
        )}
        {tab === "s2:application" && <div className="button-row">
          <button className="primary" type="button" disabled={saving} onClick={() => setSubmissionCheckOpen(true)}>Проверить файлы к отправке</button>
        </div>}
        <fieldset className="procurement-fields" disabled={saving || (readOnly && !["exports", "s2:documents", "s2:revision-comparison", "s2:contract-comparison", "s2:participation-coverage"].includes(tab))}>
        {tab === "main" && (
          <>
            <div className="form-grid bid-identity">
              <label className={`bid-title${fieldErrors.name ? " procurement-field-invalid" : ""}`}>
                Название *
                <input
                  id={`${fieldId}-name`}
                  ref={(element) => { requiredFieldRefs.current.name = element; }}
                  aria-required="true"
                  aria-invalid={Boolean(fieldErrors.name)}
                  aria-describedby={fieldErrors.name ? `${fieldId}-name-error` : undefined}
                  value={item.name}
                  onChange={(event) => update("name", event.target.value)}
                />
                {fieldErrors.name && <small id={`${fieldId}-name-error`} className="field-error procurement-field-error">{fieldErrors.name}</small>}
              </label>
              <label className={`bid-customer${fieldErrors.customer ? " procurement-field-invalid" : ""}`}>
                Заказчик *
                <input
                  id={`${fieldId}-customer`}
                  ref={(element) => { requiredFieldRefs.current.customer = element; }}
                  aria-required="true"
                  aria-invalid={Boolean(fieldErrors.customer)}
                  aria-describedby={fieldErrors.customer ? `${fieldId}-customer-error` : undefined}
                  value={item.customer}
                  onChange={(event) => update("customer", event.target.value)}
                />
                {fieldErrors.customer && <small id={`${fieldId}-customer-error`} className="field-error procurement-field-error">{fieldErrors.customer}</small>}
              </label>
              <label className={`wide${fieldErrors.subject ? " procurement-field-invalid" : ""}`}>
                Предмет *
                <textarea
                  id={`${fieldId}-subject`}
                  ref={(element) => { requiredFieldRefs.current.subject = element; }}
                  aria-required="true"
                  aria-invalid={Boolean(fieldErrors.subject)}
                  aria-describedby={fieldErrors.subject ? `${fieldId}-subject-error` : undefined}
                  rows={2}
                  value={item.subject}
                  onChange={(event) => update("subject", event.target.value)}
                />
                {fieldErrors.subject && <small id={`${fieldId}-subject-error`} className="field-error procurement-field-error">{fieldErrors.subject}</small>}
              </label>
            </div>
            <div className="form-grid bid-pricing">
              <label>
                НМЦ
                <GroupedNumberInput
                  min="0"
                  value={item.nmc === 0 ? "" : item.nmc}
                  placeholder={item.nmcNotRequired === true ? "Без НМЦ" : "Не указана"}
                  onValueChange={(numberText) =>
                    update("nmc", Number(numberText))
                  }
                />
              </label>
              <label>Валюта НМЦ
                <input value={item.nmcCurrency ?? procurementCurrency(item)} maxLength={3}
                  placeholder="Код валюты" onChange={e=>update("nmcCurrency",e.target.value.toUpperCase())}/>
                {procurementCurrency(item)!=="RUB" && <small>Без подтверждённого пересчёта сумма не участвует в рублёвых расчётах.</small>}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={item.nmcNotRequired === true}
                  onChange={(event) => update("nmcNotRequired", event.target.checked)} />
                Заказчик не установил НМЦ
              </label>
            </div>
            <h3>Подача заявки</h3>
            <div className="form-grid bid-dates">
              <label>
                Подача до
                <input
                  type="date"
                  data-sbk-deadline="" value={item.submissionDeadline}
                  onChange={(event) =>
                    update("submissionDeadline", event.target.value)
                  }
                />
              </label>
              <label>Время подачи<input type="time" value={item.submissionTime??""} onChange={e=>update("submissionTime",e.target.value)}/></label>
              <label>Часовой пояс<input placeholder="Уточните по извещению" value={item.timeZone??""} onChange={e=>update("timeZone",e.target.value)}/></label>
              <label>
                Публикация
                <input
                  type="date"
                  value={item.publishedDate}
                  onChange={(event) =>
                    update("publishedDate", event.target.value)
                  }
                />
              </label>
              <label>
                Вопросы до
                <input
                  type="date"
                  value={item.questionDeadline}
                  onChange={(event) =>
                    update("questionDeadline", event.target.value)
                  }
                />
              </label>
              <label>
                Статус
                <select
                  value={item.status}
                  onChange={(event) =>
                    update(
                      "status",
                      event.target.value as ProcurementData["status"],
                    )
                  }
                >
                  {procurementStatuses.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
            </div>
            <h3>Участник и процедура</h3>
            <div className="form-grid bid-procedure">
              <Applicant item={item} change={p=>setItem(markSignificantChange(p))}/>
              <label>
                Площадка
                <input
                  value={item.platform}
                  onChange={(event) => update("platform", event.target.value)}
                />
              </label>
              <label>Номер процедуры<input value={item.procedureId||""} onChange={e=>update("procedureId",e.target.value)}/></label>
              <label>Лот<input value={item.lot||""} onChange={e=>update("lot",e.target.value)}/></label>
              <label>Ссылка на процедуру<input value={item.sourceUrl||""} onChange={e=>update("sourceUrl",e.target.value)}/></label>
            </div>
            <Correspondence item={item} change={setItem}/>
            <div className="form-grid bid-notes">
              <label>
                Результат
                <textarea
                  rows={2}
                  value={item.result}
                  onChange={(event) => update("result", event.target.value)}
                />
              </label>
              <label>
                Примечания
                <textarea
                  rows={2}
                  value={item.notes}
                  onChange={(event) => update("notes", event.target.value)}
                />
              </label>
            </div>
          </>
        )}
        {tab === "compliance" && (
          <>
            <div className="inline-heading">
              <div>
                <h3>Матрица соответствия</h3>
                <p>
                  {compliance.confirmed} из {compliance.total} подтверждено ·
                  пробелов {compliance.gaps.length} · вопросов{" "}
                  {compliance.questions.length}
                </p>
              </div>
              <button
                className="secondary small"
                type="button"
                onClick={() =>
                  update("requirements", [
                    ...item.requirements,
                    emptyRequirement(),
                  ])
                }
              >
                Добавить требование
              </button>
            </div>
            {item.requirements.map((row) => (
              <RequirementFold key={row.id} row={row}>
                <div className="form-grid">
                  <label className="wide">
                    Требование
                    <textarea
                      rows={2}
                      value={row.text}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? { ...entry, text: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label>
                    Источник
                    <select
                      value={row.evidenceKind}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? {
                                  ...entry,
                                  evidenceKind: event.target
                                    .value as typeof row.evidenceKind,
                                }
                              : entry,
                          ),
                        )
                      }
                    >
                      {evidenceKinds.map((value) => (
                        <option key={value}>{value}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Статус
                    <select
                      value={row.status}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? {
                                  ...entry,
                                  status: event.target
                                    .value as typeof row.status,
                                }
                              : entry,
                          ),
                        )
                      }
                    >
                      {complianceStatuses.map((value) => (
                        <option key={value}>{value}</option>
                      ))}
                    </select>
                  </label>
                  <label className="wide">
                    Подтверждение
                    <input
                      value={row.evidence}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? { ...entry, evidence: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label>
                    Действует до
                    <input
                      type="date"
                      value={row.expiresDate}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? { ...entry, expiresDate: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="wide">
                    Вопрос заказчику
                    <input
                      value={row.question}
                      onChange={(event) =>
                        update(
                          "requirements",
                          item.requirements.map((entry) =>
                            entry.id === row.id
                              ? { ...entry, question: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
                <button
                  className="link-button danger"
                  type="button"
                  onClick={() => remove("requirements", row.id)}
                >
                  Удалить
                </button>
              </RequirementFold>
            ))}
          </>
        )}
        {(tab === "links" || tab === "calculations") && (
          <LinkSelection
            query={selectionQuery} setQuery={setSelectionQuery}
            groups={tab === "calculations" ? ["calculations"] : ["experience", "team"]}
            item={item}
            calculations={calculations.records}
            contracts={contracts.records}
            staff={staff.records}
            addLink={addLink}
            refresh={(key,old,current)=>{
              if(readOnly||saving||item.status==="Подана"||item.status==="Победа"||item.status==="Проигрыш")return;
              const replacement={...snapshot(old.sourceModule,current),id:old.id};
              const requirements=item.requirements.map(r=>{
                if(!r.rule?.proofIds?.includes(old.id)||r.status==="Неприменимо") return r;
                if(old.sourceModule==="staff"&&r.rule.staffProof&&!staffProofChanged(r.rule,old,current.payload)) return r;
                return {...r,status:"Требует уточнения" as const,history:[...r.history,{
                  id:crypto.randomUUID(), changedAt:new Date().toISOString(), changedBy:item.responsible||"Пользователь",
                  fromStatus:r.status,toStatus:"Требует уточнения" as const, comment:"Обновлено основание после сверки со справочником",
                }]};
              });
              setItem(markSignificantChange({...item,previousSnapshots:[...(item.previousSnapshots||[]),old],requirements,[key]:item[key].map(l=>l.id===old.id?replacement:l)}));
            }}
            remove={remove}
          />
        )}
        {tab === "partners" && (
          <>
            <div className="inline-heading">
              <h3>Партнёры и консорциум</h3>
              <button
                className="secondary small"
                type="button"
                onClick={() =>
                  update("partners", [...item.partners, emptyPartner()])
                }
              >
                Добавить партнёра
              </button>
            </div>
            {item.partners.map((partner) => (
              <BidFold key={partner.id} title={partner.name} placeholder="Новый партнёр"
                meta={partner.role} status={`Доля ${partner.workShare}%`}>
                <div className="form-grid">
                  <label>
                    Организация
                    <input
                      value={partner.name}
                      onChange={(event) =>
                        update(
                          "partners",
                          item.partners.map((entry) =>
                            entry.id === partner.id
                              ? { ...entry, name: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label>
                    Роль
                    <input
                      value={partner.role}
                      onChange={(event) =>
                        update(
                          "partners",
                          item.partners.map((entry) =>
                            entry.id === partner.id
                              ? { ...entry, role: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label>
                    Доля работ, %
                    <GroupedNumberInput
                      min="0"
                      max="100"
                      value={partner.workShare}
                      onValueChange={(numberText) =>
                        update(
                          "partners",
                          item.partners.map((entry) =>
                            entry.id === partner.id
                              ? {
                                  ...entry,
                                  workShare: Number(numberText),
                                }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="wide">
                    Зона ответственности
                    <input
                      value={partner.responsibility}
                      onChange={(event) =>
                        update(
                          "partners",
                          item.partners.map((entry) =>
                            entry.id === partner.id
                              ? { ...entry, responsibility: event.target.value }
                              : entry,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
                <button
                  className="link-button danger"
                  type="button"
                  onClick={() => remove("partners", partner.id)}
                >
                  Удалить
                </button>
              </BidFold>
            ))}
          </>
        )}
        {tab === "checklist" && (
          <>
            <div className="inline-heading">
              <h3>Чек-лист подачи</h3>
              <button
                className="secondary small"
                type="button"
                onClick={() =>
                  update("checklist", [...item.checklist, emptyChecklist()])
                }
              >
                Добавить пункт
              </button>
            </div>
            {item.checklist.map((row) => (
              <div className="checklist-row" key={row.id}>
                <input
                  type="checkbox"
                  checked={row.done}
                  onChange={(event) =>
                    update(
                      "checklist",
                      item.checklist.map((entry) =>
                        entry.id === row.id
                          ? { ...entry, done: event.target.checked }
                          : entry,
                      ),
                    )
                  }
                />
                <input
                  aria-label="Пункт"
                  value={row.text}
                  onChange={(event) =>
                    update(
                      "checklist",
                      item.checklist.map((entry) =>
                        entry.id === row.id
                          ? { ...entry, text: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <input
                  aria-label="Ответственный"
                  placeholder="Ответственный"
                  value={row.responsible}
                  onChange={(event) =>
                    update(
                      "checklist",
                      item.checklist.map((entry) =>
                        entry.id === row.id
                          ? { ...entry, responsible: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <input
                  aria-label="Срок"
                  type="date"
                  value={row.dueDate}
                  onChange={(event) =>
                    update(
                      "checklist",
                      item.checklist.map((entry) =>
                        entry.id === row.id
                          ? { ...entry, dueDate: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <button
                  className="icon-button danger"
                  type="button"
                  aria-label={`Удалить пункт чек-листа ${row.text || "без названия"}`}
                  onClick={() => remove("checklist", row.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </>
        )}
        {tab === "rebid" && (
          <>
            <h3>Мастер переторжки</h3>
            <p className="help-text">Настройки мастера действуют до закрытия карточки. {readOnly
              ? "Рассчитать и выгрузить шаги можно в режиме редактора."
              : "Чтобы сохранить шаги в Excel, нажмите «Экспорт таблицы». Таблица содержит внутренние расчёты."}</p>
            <div className="form-grid bid-rebid">
              <label>
                Затраты без НДС
                <GroupedNumberInput min="0" max={MAX_AMOUNT} step="0.01" value={cost}
                  onValueChange={(numberText) => setCost(numberText)} />
              </label>
              <label>
                НДС в цене предложения
                <select value={rebidVat} onChange={(event) => setRebidVat(event.target.value === "" ? "" : Number(event.target.value) as VatRate)}>
                  <option value="">Выберите ставку</option>
                  {vatRates.map((rate) => <option key={rate} value={rate}>{rate === 0 ? "Без НДС" : `${rate}%`}</option>)}
                </select>
              </label>
              <label>
                Шагов
                <GroupedNumberInput
                  min="1"
                  max="20"
                  value={stepCount}
                  onValueChange={(numberText) => setStepCount(Number(numberText))}
                />
              </label>
              <label>
                Снижение на шаг, %
                <GroupedNumberInput
                  min="0.01"
                  max="50"
                  step="0.1"
                  value={reduction}
                  onValueChange={(numberText) => setReduction(Number(numberText))}
                />
              </label>
              <label>
                Стратегия
                <select
                  value={rebidPreset}
                  onChange={(event) =>
                    setRebidPreset(event.target.value as RebidPreset)
                  }
                >
                  <option value="comfort">Комфорт</option>
                  <option value="working-minimum">Рабочий минимум</option>
                  <option value="any-price">Любая цена</option>
                </select>
              </label>
            </div>
            <div className="button-row">
              <button
                className="secondary"
                type="button"
                onClick={() =>
                  update("priceHistory", [
                    ...item.priceHistory,
                    emptyPriceRound(),
                  ])
                }
              >
                Добавить раунд/конкурента
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting || !steps.length}
                onClick={() => void runExport(exportRebid)}
              >
                Экспорт таблицы
              </button>
              <button
                className="secondary"
                type="button"
                disabled={!steps.length}
                onClick={() => setRebidOffersOpen(true)}
              >
                КП для каждого шага
              </button>
              <button className="secondary" type="button" disabled={!steps.length} onClick={() => setRebidWorkbookOpen(true)}>
                КП в форме заказчика
              </button>
            </div>
            <p className="help-text">НМЦ и цены шагов включают НДС. Прибыль и маржа рассчитаны от цены без НДС при указанных фиксированных затратах.</p>
            {rebid.error && <p className="notice warning" role="status">{rebid.error}</p>}
            {!!steps.length && steps.length < stepCount && <p className="help-text">Доступно шагов: {steps.length} из {stepCount}. Расчёт учитывает нижнюю границу стратегии и округление до копеек.</p>}
            {steps.some((step) => step.loss) && (
              <div className="notice error">
                <strong>Есть убыточные шаги.</strong>
                <span>Они выделены и требуют осознанного решения.</span>
              </div>
            )}
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Шаг</th>
                    <th>Цена с НДС</th>
                    <th>Снижение от НМЦ</th>
                    <th>Прибыль</th>
                    <th>Маржа</th>
                  </tr>
                </thead>
                <tbody>
                  {steps.map((step) => (
                    <tr
                      key={step.number}
                      className={step.loss ? "loss-row" : ""}
                    >
                      <td>{step.number}</td>
                      <td>{money(step.price, 2)}</td>
                      <td>{money(step.reduction, 2)}</td>
                      <td>{money(step.profit, 2)}</td>
                      <td>{step.margin.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3>История раундов</h3>
            {item.priceHistory.map((round) => (
              <div className="checklist-row price-row" key={round.id}>
                <GroupedNumberInput
                  aria-label="Наша цена"
                  placeholder="Наша цена"
                  value={round.ourPrice}
                  onValueChange={(numberText) =>
                    update(
                      "priceHistory",
                      item.priceHistory.map((entry) =>
                        entry.id === round.id
                          ? { ...entry, ourPrice: Number(numberText) }
                          : entry,
                      ),
                    )
                  }
                />
                <GroupedNumberInput
                  aria-label="Цена конкурента"
                  placeholder="Конкурент"
                  value={round.competitorPrice}
                  onValueChange={(numberText) =>
                    update(
                      "priceHistory",
                      item.priceHistory.map((entry) =>
                        entry.id === round.id
                          ? {
                              ...entry,
                              competitorPrice: Number(numberText),
                            }
                          : entry,
                      ),
                    )
                  }
                />
                <input
                  aria-label="Комментарий"
                  placeholder="Комментарий"
                  value={round.note}
                  onChange={(event) =>
                    update(
                      "priceHistory",
                      item.priceHistory.map((entry) =>
                        entry.id === round.id
                          ? { ...entry, note: event.target.value }
                          : entry,
                      ),
                    )
                  }
                />
                <button
                  className="icon-button danger"
                  type="button"
                  aria-label={`Удалить ценовой раунд с ценой ${round.ourPrice}`}
                  onClick={() => remove("priceHistory", round.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </>
        )}
        {(tab === "exports" || tab==="s2:application") && <BidPackage liveStaff={liveStaff} liveContracts={liveContracts} item={item} id={record?.id} stamp={record?.updatedAt} dirty={dirty} readOnly={readOnly||saving} onChange={setItem} navigate={setTab}/>}
        {tab === "exports" && (
          <>
            <h3>Документы заявки</h3>
            <p className="muted">
              Создаются локально из текущих данных карточки и выбранных снимков. Шаблон
              SBK-PROCUREMENT/1.
            </p>
            <div className="document-actions">
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(exportSummary)}
              >
                Сводка и матрица HTML
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(() =>
                  exportHtmlDocument(
                    "Обезличенный расчёт",
                    "обезличенный-расчёт",
                    anonymousCalculationBody(item),
                  )
                )}
              >
                Обезличенный расчёт
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(() =>
                  exportHtmlDocument(
                    "Распределение работ",
                    "распределение-работ",
                    workAllocationBody(item),
                  )
                )}
              >
                Распределение работ
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(() => reference(false))}
              >
                Справка об опыте
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(() => reference(true))}
              >
                Состав команды
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting}
                onClick={() => void runExport(exportChecklist)}
              >
                Чек-лист XLSX
              </button>
              <button
                className="secondary"
                type="button"
                disabled={exporting || !steps.length}
                onClick={() => void runExport(exportRebid)}
              >
                Согласование цены XLSX
              </button>
              <button
                className="secondary"
                type="button"
                disabled={!steps.length}
                onClick={() => setRebidOffersOpen(true)}
              >
                Пакет КП по шагам
              </button>
            </div>
            <label>
              Лицензии и допуски, по одному в строке
              <textarea
                readOnly={readOnly}
                rows={6}
                value={item.licenses.join("\n")}
                onChange={(event) =>
                  update(
                    "licenses",
                    event.target.value.split("\n").filter(Boolean),
                  )
                }
              />
            </label>
            <label>
              Документы заявки, по одному в строке
              <textarea
                readOnly={readOnly}
                rows={8}
                value={item.documents.join("\n")}
                onChange={(event) =>
                  update(
                    "documents",
                    event.target.value.split("\n").filter(Boolean),
                  )
                }
              />
            </label>
          </>
        )}
        <div hidden={!expertSection}>
          <Stage2Workspace
            liveStaff={liveStaff} liveContracts={liveContracts}
            section={expertSection || "overview"}
            readOnly={readOnly}
            item={item}
            procurementId={record?.id}
            onNavigate={setTab}
            onSelect={q=>{setSelectionQuery(q);setTab("links")}}
            onChange={(next) => { if (!readOnlyRef.current && !saveInFlight.current) { setItem(next); setSavedMessage(""); } }}
          />
        </div>
        </fieldset>
      </div>
      <footer>
        <span className="drawer-completeness">
          Матрица: {compliance.confirmed} из {compliance.total} · чек-лист:{" "}
          {item.checklist.filter((row) => row.done).length} из{" "}
          {item.checklist.length}
        </span>
        <button className="secondary" type="button" disabled={saving} onClick={requestClose}>
          Закрыть
        </button>
        {!readOnly && <button className="primary" type="button" disabled={saving} onClick={() => void save()}>
          {saving ? "Сохраняем…" : "Сохранить закупку"}
        </button>}
      </footer>
    </aside>
    </DrawerBackdrop>
    {rebidOffersOpen && rebidVat !== "" && <RebidProposalExport item={item} steps={steps} vatRate={rebidVat} onClose={() => setRebidOffersOpen(false)} />}
    {rebidWorkbookOpen && rebidVat !== "" && <RebidWorkbookDialog steps={steps} vatRate={rebidVat} onClose={() => setRebidWorkbookOpen(false)} />}
    {submissionCheckOpen && <SubmissionCheckDialog item={item} initialVat={rebidVat}
      recordId={record?.id} onSaveCapture={readOnly ? undefined : saveCapturedSubmission}
      onClose={() => setSubmissionCheckOpen(false)} />}
    {discardConfirmation}
  </>
  );
}

function LinkSelection({
  query,setQuery,
  groups,
  item,
  calculations,
  contracts,
  staff,
  addLink,refresh,
  remove,
}: {
  query:string;setQuery:(q:string)=>void;
  groups: Array<"calculations" | "experience" | "team">;
  item: ProcurementData;
  calculations: StoredRecord<CalculatorData>[];
  contracts: StoredRecord<ContractData>[];
  staff: StoredRecord<StaffData>[];
  refresh:(key:"calculations"|"experience"|"team",old:SnapshotLink,current:StoredRecord<unknown>)=>void;
  addLink: (
    key: "calculations" | "experience" | "team",
    link: SnapshotLink,
  ) => void;
  remove: <K extends "calculations" | "experience" | "team">(
    key: K,
    id: string,
  ) => void;
}) {
  const context=query?{...item,subject:query,requirements:item.requirements.filter(row=>row.text===query)}:item;
  const experienceSuggestions = new Set(suggestedExperience(context, contracts));
  const teamSuggestions = new Set(suggestedTeam(context, staff));
  const group = (
    title: string,
    key: "calculations" | "experience" | "team",
    source: SnapshotLink["sourceModule"],
    records: StoredRecord<unknown>[],
    suggestions = new Set<string>(),
  ) => {
    const available = records
      .filter(
        (candidate) =>
          !item[key].some((link) => link.sourceId === candidate.id) &&
          (key==="calculations" || !query.trim() || suggestions.has(candidate.id) || matchTerms(query,candidate.title).kind==="exact"),
      )
      .sort(
        (left, right) =>
          Number(suggestions.has(right.id)) -
            Number(suggestions.has(left.id)) ||
          left.title.localeCompare(right.title, "ru"),
      );
    return (
      <section className="link-group">
        <h3>{title}</h3>
        <p className="muted">
          {suggestions.size
            ? `Подходящих вариантов: ${suggestions.size}. `
            : ""}
          Добавление создаёт снимок; окончательный выбор всегда делает
          пользователь.
        </p>
        <div className="snapshot-list">
          {item[key].map((link) => {
            const current = records.find((record) => record.id === link.sourceId);
            const differences = snapshotDifferences(link.snapshot, current?.payload);
            return (
            <div key={link.id} data-price-source={key === "calculations" ? `calculation:${link.id}` : undefined} tabIndex={key === "calculations" ? -1 : undefined}>
              <span>
                <strong>{link.title}</strong>
                <small>
                  Снимок {new Date(link.capturedAt).toLocaleString("ru-RU")}
                </small>
                <small>{differences == null ? "Исходная запись недоступна; сохранённый снимок остаётся в заявке." : differences.length ? `Реестр изменился: ${differences.length} полей. Снимок заявки не изменён.` : "Данные снимка совпадают с текущим реестром."}</small>
                {differences && differences.length > 0 && <details className="procurement-snapshot-comparison"><summary>Сравнить со сведениями реестра</summary><p className="help-text">Реестр сохранён {current ? new Date(current.updatedAt).toLocaleString("ru-RU") : "—"}. Сравнение ничего не заменяет. Обновление сохраняет предыдущий снимок в истории и требует повторной проверки оснований.</p>{differences.map((difference) => <section key={difference.key}><strong>{snapshotFieldLabels[difference.key] || difference.key}</strong><p className="help-text">В снимке заявки</p><pre>{snapshotValue(difference.snapshot)}</pre><p className="help-text">Сейчас в реестре</p><pre>{snapshotValue(difference.current)}</pre></section>)}{current&&!["Подана","Победа","Проигрыш"].includes(item.status)&&<button type="button" className="secondary small" onClick={()=>refresh(key,link,current)}>Обновить после сравнения</button>}</details>}
              </span>
              <button
                className="link-button danger"
                type="button"
                onClick={() => remove(key, link.id)}
              >
                Удалить
              </button>
            </div>
          ); })}
        </div>
        <select
          aria-label={`Добавить ${title}`}
          defaultValue=""
          onChange={(event) => {
            const record = records.find(
              (candidate) => candidate.id === event.target.value,
            );
            if (record) addLink(key, snapshot(source, record));
            event.target.value = "";
          }}
        >
          <option value="">Выбрать и добавить снимок…</option>
          {available.map((record) => {
            const payload = record.payload as Partial<ContractData & StaffData>;
            const disclosureNote =
              source !== "calculator" && !payload.disclosureAllowed
                ? " · раскрытие не разрешено"
                : "";
            return (
              <option value={record.id} key={record.id}>
                {suggestions.has(record.id) ? "★ Подходит · " : ""}
                {record.title}
                {disclosureNote}
              </option>
            );
          })}
        </select>
      </section>
    );
  };
  return (
    <>
      {groups.includes("experience") && <label>Условие подбора<input value={query} onChange={e=>setQuery(e.target.value)}/></label>}
      {groups.includes("calculations") && group(
        "Расчёты",
        "calculations",
        "calculator",
        calculations as StoredRecord<unknown>[],
      )}
      {groups.includes("experience") && group(
        "Опыт",
        "experience",
        "contract-experience",
        contracts as StoredRecord<unknown>[],
        experienceSuggestions,
      )}
      {groups.includes("team") && group(
        "Команда",
        "team",
        "staff",
        staff as StoredRecord<unknown>[],
        teamSuggestions,
      )}
    </>
  );
}
