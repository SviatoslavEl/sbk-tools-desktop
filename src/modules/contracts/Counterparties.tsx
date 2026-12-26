import { activateCell } from "../../components/selectableCell";
import { RegistryIcon } from "../contracts/RegistryIcon";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CompanyExcelDialog } from "./CompanyExcelDialog";
import { companyExportSets, mayReadCompany } from "./companyExport";
import { SortableHeader } from "../../components/SortableHeader";
import { compareSortValues, toggleSort, type SortDirection } from "../../lib/tableSort";
import { matchTerms } from "../search/terms";
import { ConfirmDialog } from "../../components/Dialog";
import { VersionHistory } from "../../components/VersionHistory";
import { useRecords } from "../../hooks/useRecords";
import { useViewState } from "../../hooks/useViewState";
import type { IntelligenceHandoff } from "../intelligence/workbenchTypes";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { CompanyEditor, useCompanyDirectory } from "./CompanyDirectory";
import { visibleRegistration, companyDocumentFields, companyNamesById, companyRelationshipLabel, emptyCompany, type CompanyCard } from "./companies";
import { useRegistryColumnWidths } from "./RegistryColumnWidths";
import { RegistryScrollHint } from "./RegistryOverviewCells";
import type { ContractData } from "./types";

const companyColumns = [
  { key: "name", label: "Компания", width: 174 },
  { key: "details", label: "Реквизиты", width: 123 },
  { key: "decisionMakers", label: "Лица, принимающие решения", width: 163 },
  { key: "authorizedSigners", label: "Право подписи", width: 132 },
  { key: "contacts", label: "Контакты", width: 148 },
  { key: "relations", label: "Связи", width: 112 },
];

type PendingAction = { kind: "archive" | "restore" | "delete"; ids: string[] } | null;

export function CounterpartiesRegistry({ onPayments, openRecordId, onRecordOpened, intelligenceHandoff, onIntelligenceHandoffConsumed }: { onPayments?:(id:string)=>void; openRecordId?: string; onRecordOpened?: () => void; intelligenceHandoff?: Extract<IntelligenceHandoff, { destination: "counterparties" }>; onIntelligenceHandoffConsumed?: () => void } = {}) {
  const contracts = useRecords<ContractData>("contract-experience");
  const directory = useCompanyDirectory(contracts.records);
  const access = useWorkspaceAccess();
  const sizing = useRegistryColumnWidths("counterparties", companyColumns);
  const [search, setSearch] = useViewState("counterparties:search", "");
  const [scope, setScope] = useViewState<"all" | "internal" | "external">("counterparties:scope", "external");
  const [showArchived, setShowArchived] = useViewState("counterparties:archive", false);
  const [editing, setEditing] = useState<CompanyCard | null>(null);
  const [intelligenceSeedId, setIntelligenceSeedId] = useState("");
  const consumedIntelligence = useRef("");
  useEffect(() => {
    if (!intelligenceHandoff || consumedIntelligence.current === intelligenceHandoff.id || editing || !access.editor || directory.loading || directory.error) return;
    consumedIntelligence.current = intelligenceHandoff.id;
    const company = structuredClone(intelligenceHandoff.data);
    setIntelligenceSeedId(company.id);
    setScope(company.scope);
    setShowArchived(false);
    setEditing(company);
    onIntelligenceHandoffConsumed?.();
  }, [intelligenceHandoff, editing, access.editor, directory.loading, directory.error, onIntelligenceHandoffConsumed]);
  const [pending, setPending] = useState<PendingAction>(null);
  const [message, setMessage] = useState("");
  const [exporting,setExporting]=useState(false);
  const [page,setPage]=useState(0);
  const [pageSize,setPageSize]=useViewState("counterparties:size",25);
  const [sort,setSort]=useViewState<{key:string;direction:SortDirection}>("counterparties:sort",{key:"name",direction:"asc"});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!openRecordId || directory.loading || contracts.loading) return;
    const company = directory.companies.find((entry) => entry.id === openRecordId && mayReadCompany(entry));
    if (company) { setScope(company.scope); setShowArchived(company.archived); setEditing(company); }
    else setMessage("Компания больше не найдена. Обновите поиск и повторите переход.");
    onRecordOpened?.();
  }, [openRecordId, directory.loading, contracts.loading, directory.companies, onRecordOpened]);
  useEffect(() => { setSelected(new Set()); }, [scope, showArchived, search]);
  useEffect(()=>setPage(0),[scope,showArchived,search,sort,pageSize]);
  const all=useMemo(()=>{
    function value(c:CompanyCard){
      switch(sort.key) {
        case "details": return visibleRegistration(c).inn;
        case "decisionMakers": return c.decisionMakers[0]?.fullName;
        case "authorizedSigners": return c.authorizedSigners[0]?.fullName;
        case "contacts": return c.decisionMakers[0]?.phone||c.contact;
        case "relations": return c.affiliations.length;
        default: return c.name;
      }
    }
    return directory.companies.filter(mayReadCompany).sort((a,b)=>compareSortValues(value(a),value(b),sort.direction)||a.id.localeCompare(b.id));
  },[directory.companies,sort]);
  const namesById = useMemo(() => companyNamesById(directory.companies), [directory.companies]);
  const filtered = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase("ru-RU");
    return all.filter((company) => {
      if (company.archived !== showArchived) return false;
      if (scope !== "all" && company.scope !== scope) return false;
      if (!needle) return true;
      const registration=visibleRegistration(company);
      const searchable = [
        company.name, company.shortName, registration.inn, registration.kpp, registration.ogrn,
        company.address, company.contact, company.notes,
        ...companyDocumentFields(company), ...(company.nameHistory||[]).map(h=>h.name),
        ...company.decisionMakers.flatMap((person) => [person.fullName, person.position, person.department, person.phone, person.email, person.notes]),
        ...company.authorizedSigners.flatMap((person) => [person.fullName, person.position, person.powerOfAttorneyNumber, person.notes, person.document.fileName || ""]),
      ].join(" ").toLocaleLowerCase("ru-RU");
      return searchable.includes(needle) || matchTerms(needle,searchable).kind==="exact";
    });
  }, [all, search, scope, showArchived]);
  const sets=useMemo(()=>companyExportSets(all,filtered,selected,showArchived),[all,filtered,selected,showArchived]);
  const pageCount=Math.max(1,Math.ceil(filtered.length/pageSize));
  const currentPage=Math.min(pageCount-1,page);
  const visible=filtered.slice(currentPage*pageSize,(currentPage+1)*pageSize);
  const selectedCompanies = filtered.filter((company) => selected.has(company.id));
  const canMutate = access.editor && !directory.loading && !contracts.loading && !directory.error && !contracts.error;

  const runPending = async () => {
    if (!pending) return;
    if (!canMutate) throw new Error("Нет доступа редактора или справочник ещё не прочитан. Действие не выполнено.");
      if (pending.kind === "delete") await directory.deleteArchivedCompanies(pending.ids, contracts.records);
      else await directory.setCompaniesArchived(pending.ids, pending.kind === "archive");
      setMessage(pending.kind === "archive" ? "Карточки перенесены в архив." : pending.kind === "restore" ? "Карточки восстановлены." : "Несвязанные архивные карточки удалены.");
      setPending(null);
      setSelected(new Set());
  };

  return <div className="module-stack registry-module counterparties-tool">
    {(directory.error || contracts.error) && <div className="notice error" role="alert"><strong>Не удалось прочитать справочник.</strong><span>{directory.error || contracts.error}</span><button className="secondary" type="button" disabled={directory.loading || contracts.loading} onClick={() => { void contracts.reload(); void directory.reload(); }}>Повторить чтение</button></div>}
    {message && <div className="notice success" role="status">{message}</div>}
    <div className="registry-toolbar">
      <label className="search-box"><RegistryIcon name="search" /><span>Быстрый поиск</span><input value={search} onChange={(event) => setSearch(event.target.value)} title="Компания, ИНН, ФИО, телефон, документ…" placeholder="Компания, ИНН, ФИО, телефон, документ…" /></label>
      <fieldset className="scope-switcher"><legend>Раздел контрагентов</legend><button type="button" className={scope === "external" ? "active" : ""} aria-pressed={scope === "external"} onClick={() => setScope("external")}>Внешние</button><button type="button" className={scope === "internal" ? "active" : ""} aria-pressed={scope === "internal"} onClick={() => setScope("internal")}>Внутренние</button><button type="button" className={scope === "all" ? "active" : ""} aria-pressed={scope === "all"} onClick={() => setScope("all")}>Все</button></fieldset>
      <label className="checkbox-row"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} /> Архив</label>
      <div className="toolbar-actions">
        {!showArchived && <button className="primary" type="button" disabled={!canMutate} onClick={() => setEditing({ ...emptyCompany(), scope: scope === "internal" ? "internal" : "external" })}><RegistryIcon name="plus" />Добавить компанию</button>}
        <button className="secondary" type="button" disabled={!sets.all.length||!!directory.error||!!contracts.error||directory.loading||contracts.loading} onClick={()=>setExporting(true)}><RegistryIcon name="download" />Выгрузить в Excel</button>
        {selectedCompanies.length > 0 && !showArchived && <button className="secondary" type="button" disabled={!canMutate} onClick={() => setPending({ kind: "archive", ids: selectedCompanies.map((company) => company.id) })}>В архив выбранные ({selectedCompanies.length})</button>}
        {selectedCompanies.length > 0 && showArchived && <><button className="secondary" type="button" disabled={!canMutate} onClick={() => setPending({ kind: "restore", ids: selectedCompanies.map((company) => company.id) })}>Восстановить выбранные ({selectedCompanies.length})</button><button className="danger-button" type="button" disabled={!canMutate} onClick={() => setPending({ kind: "delete", ids: selectedCompanies.map((company) => company.id) })}>Удалить выбранные ({selectedCompanies.length})</button></>}
      </div>
    </div>
    {exporting&&<CompanyExcelDialog sets={sets} companies={all} archived={showArchived} fresh={directory.freshCompanies} onClose={()=>setExporting(false)} />}
    <section className="surface table-surface registry-overview-surface">
      <div className="registry-display-options" role="status"><strong>Найдено: {filtered.length}</strong> · выбрано: {selectedCompanies.length}{directory.cacheNotice && <small title={directory.cacheNotice}>{directory.cacheNotice}</small>}{selectedCompanies.length > 0 && <button className="link-button" type="button" onClick={() => setSelected(new Set())}>Снять выбор</button>}{sizing.resetButton}
        <label className="company-pagination">Строк на странице
          <select aria-label="Строк на странице" value={pageSize} onChange={event=>setPageSize(Number(event.target.value))}>
            {[2,10,25,50,100].map(size=><option key={size}>{size}</option>)}
          </select>
        </label>
        {pageCount>1&&<>
          <button type="button" className="secondary small" disabled={!currentPage} onClick={()=>setPage(currentPage-1)}>Назад</button>
          <span>{currentPage+1} из {pageCount}</span>
          <button type="button" className="secondary small" disabled={currentPage+1>=pageCount} onClick={()=>setPage(currentPage+1)}>Далее</button>
        </>}
      </div>
      <RegistryScrollHint resizable id="companies-scroll-hint" />
      <div {...sizing.scrollProps} className="table-scroll registry-overview-scroll" role="region" aria-label="Список контрагентов" aria-describedby="companies-scroll-hint" tabIndex={0}>
        <table className="registry-counterparties-table registry-compact-table registry-overview-table" {...sizing.tableProps}>
          {sizing.colgroup}
          <thead><tr>
            <th className="selection-cell"><input type="checkbox" aria-label="Выбрать всех найденных контрагентов" checked={filtered.length > 0 && selectedCompanies.length === filtered.length} ref={(input) => { if (input) input.indeterminate = selectedCompanies.length > 0 && selectedCompanies.length < filtered.length; }} onChange={(event) => setSelected(event.target.checked ? new Set(filtered.map((company) => company.id)) : new Set())} /></th>
            {companyColumns.map(({ key, label }) => <SortableHeader key={key} column={key} label={label}
              active={sort.key===key} direction={sort.direction} onSort={column=>setSort(toggleSort(sort,column))} resizeHandle={sizing.grip(key,label)} />)}
            <th className="registry-row-actions" scope="col">Действия</th>
          </tr></thead>
          <tbody>{visible.map((company) => <tr key={company.id}>
            <td className="selection-cell"><input type="checkbox" aria-label={`Выбрать контрагента ${company.name}`} checked={selected.has(company.id)} onChange={(event) => setSelected((current) => { const next = new Set(current); if (event.target.checked) next.add(company.id); else next.delete(company.id); return next; })} /></td>
            <td className="sticky-cell"><button className="link-button" type="button" onClick={activateCell(() => setEditing(company))}><RegistryIcon name="company"/><strong>{company.shortName || company.name}</strong>{company.shortName && <small>{company.name}</small>}</button><span className={`status ${company.scope === "internal" ? "success" : "neutral"}`}>{company.scope === "internal" ? "Внутренняя" : "Внешняя"}</span></td>
            <td>{company.restrictedFields?.includes("inn") ? "ИНН скрыт" : company.inn ? <>ИНН {company.inn}{visibleRegistration(company).kpp ? <><br />КПП {company.kpp}</> : null}</> : "—"}</td>
            <td>{company.decisionMakers.length ? company.decisionMakers.map((person) => <div className="decision-maker-summary" key={person.id}><strong>{person.fullName || "Без имени"}{person.isPrimary ? " ★" : ""}</strong><small>{person.position || person.department || "Должность не указана"}</small></div>) : "—"}</td>
            <td>{company.scope === "internal" && company.authorizedSigners.length ? company.authorizedSigners.map((person) => <div className="decision-maker-summary" key={person.id}><strong>{person.fullName}</strong><small>{person.powerOfAttorneyNumber ? `Доверенность ${person.powerOfAttorneyNumber}` : "Номер не указан"}{person.document.fileName ? ` · ${person.document.fileName}` : ""}</small></div>) : "—"}</td>
            <td>{company.decisionMakers.map((person) => <small className="company-relation" key={person.id}>{[person.phone, person.email].filter(Boolean).join(" · ")}</small>)}{!company.decisionMakers.length && (company.contact || "—")}</td>
            <td>{companyRelationshipLabel(company, namesById).map((label) => <small className="company-relation" key={label}>{label}</small>)}</td>
            <td className="registry-row-actions">
              <div className="row-actions">
                <button className="secondary small" type="button" aria-label={`${access.editor ? "Редактировать" : "Открыть"} контрагента ${company.name}`} onClick={() => setEditing(company)}>Открыть</button>
                <VersionHistory module="contract-experience" id={`company:${company.id}`} title={company.name} payload={company} onRestore={async (snapshot) => { await directory.save({ ...(snapshot as CompanyCard), id: company.id }, company, contracts.records, { restoring: true }); }} />
              </div>
            </td>
          </tr>)}</tbody>
        </table>
      </div>
      {(directory.loading || contracts.loading) && <div className="empty-state" role="status">Загружаем контрагентов…</div>}
      {!directory.loading && !contracts.loading && !directory.error && !contracts.error && filtered.length === 0 && <div className="empty-state"><h2>{directory.companies.length ? "Нет совпадений" : "Справочник пока пуст"}</h2><p>{directory.companies.length ? "Измените поиск или выбранный раздел." : "Добавьте компанию или импортируйте договоры — связанные компании появятся здесь."}</p>{(search || scope !== "all") && directory.companies.length > 0 && <button className="secondary" type="button" onClick={() => { setSearch(""); setScope("all"); }}>Сбросить фильтры</button>}</div>}
    </section>
    {editing && createPortal(<CompanyEditor paymentLinks={onPayments ? contracts.records.filter(r=>r.payload.customerCompanyId===editing.id||r.payload.performingLegalEntityId===editing.id).map(r=>({label:r.payload.number||r.title,id:r.id,open:()=>onPayments(r.id)})):undefined} company={editing} companies={directory.companies} readOnly={!canMutate} unsavedSeed={editing.id === intelligenceSeedId} onClose={() => { setEditing(null); setIntelligenceSeedId(""); }} onSave={async (company, attachmentSessionId, previous) => {
      if (!canMutate) throw new Error("Доступ редактора завершён или справочник недоступен.");
      await directory.save(company, previous, contracts.records, { attachmentSessionId });
      setEditing(null); setIntelligenceSeedId("");
    }} />, document.body)}
    {pending && <ConfirmDialog title={pending.kind === "delete" ? "Удалить выбранные карточки навсегда?" : pending.kind === "archive" ? "Перенести выбранные карточки в архив?" : "Восстановить выбранные карточки?"} message={`Выбрано: ${pending.ids.length}. ${all.filter((company) => pending.ids.includes(company.id)).map((company) => company.name).join("; ")}. ${pending.kind === "delete" ? "Удаление необратимо. Если на выбранную компанию ссылаются договоры или другие карточки, удаление будет отменено." : pending.kind === "archive" ? "Карточки можно восстановить. Существующие связи в договорах сохранятся." : "Карточки вернутся в рабочий справочник."}`} confirmLabel={pending.kind === "delete" ? "Удалить" : "Подтвердить"} onClose={() => setPending(null)} onConfirm={runPending} />}
  </div>;
}
