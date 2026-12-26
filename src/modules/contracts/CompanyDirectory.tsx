import { useDrawerError } from "../../hooks/useDrawerError";
import { selectableCell } from "../../components/selectableCell";
import { preservePaymentFields } from "./paymentGuard";
import { contractImportKey, contractUpdateLookup, type ContractImportUpdate } from "./importUpdates";
import { validateStaffEmail } from "../staff/emailValidation";
import { visibleRegistration, companyChoiceLabel } from "./companies";
import {eligibleLicense} from "./evidence";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openDocumentPath as openPath, networkAccessIsPaused, networkPausedMessage } from "../../lib/networkDiagnostics";
import { useUiListSnapshot } from "../../hooks/useRecords";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import type { UiListData } from "../../lib/uiListCache";
import { Dialog } from "../../components/Dialog";
import { CollapsibleEditorBlock } from "../../components/CollapsibleEditorBlock";
import { DrawerBackdrop } from "../../components/DrawerBackdrop";
import { useUnsavedChanges } from "../../hooks/useUnsavedChanges";
import {
  getWorkspaceInfo,
  copyAttachment,
  discardStagedAttachments,
  importContractsWithCompanyDirectoryAtomic,
  listRecords,
  readContractWorkspace,
  saveContractWithCompanyDirectoryAtomic,
  updateContractsAndCompanyDirectoryAtomic,
  type StoredRecord,
} from "../../lib/storage";
import { chooseOpenPath } from "../../lib/files";
import {
  affiliationTypes,
  buildCompanyDirectoryMigration,
  companyAttachmentsChanged,
  companyContentChanged,
  companyDocumentFields,
  companyNamesById,
  companyUsedAsPerformer,
  companyRelationshipLabel,
  companyInnFormatHint,
  contractCompanySelectionErrors,
  emptyCompany,
  emptyCompanyDirectory,
  linkContractToDirectory,
  mergeCompaniesFromContracts,
  normalizeCompanyDirectory,
  normalizeCompanyName,
  resolveCompanyReference,
  restorableCompany,
  updateContractCompanyReference,
  validateCompany,
  validateCompanyInn,
  validateCompanyDirectory,
  type CompanyCard,
  type CompanyDirectoryData,
} from "./companies";
import type { ContractData } from "./types";
import { CompanyReadCard } from "./RegistryReadCard";
import { CompanyDocumentsEditor } from "./CompanyDocumentsEditor";

export const companyDirectoryRefreshEvent = "sbk-workspace-refresh";

export function subscribeCompanyDirectoryRefresh(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  reload: () => void,
) {
  target.addEventListener(companyDirectoryRefreshEvent, reload);
  return () => target.removeEventListener(companyDirectoryRefreshEvent, reload);
}

// Share inferred legacy identities between both views of the same RAM snapshot.
// Merely opening a list must never persist a migration or request editor rights.
const directoryReadModels = new WeakMap<UiListData<ContractData, CompanyDirectoryData>, ReturnType<typeof buildCompanyDirectoryMigration>>();
function directoryReadModel(snapshot: UiListData<ContractData, CompanyDirectoryData>) {
  let model = directoryReadModels.get(snapshot);
  if (!model) { model = buildCompanyDirectoryMigration(snapshot.directory || emptyCompanyDirectory(), snapshot.records); directoryReadModels.set(snapshot, model); }
  return model;
}

export function useCompanyDirectory(_contracts: StoredRecord<ContractData>[]) {
  const snapshot = useUiListSnapshot<ContractData, CompanyDirectoryData>("contract-experience");
  const access = useWorkspaceAccess();
  const directory = useMemo(() => snapshot.data ? directoryReadModel(snapshot.data).directory : emptyCompanyDirectory(), [snapshot.data]);
  const directoryErrors = useMemo(() => validateCompanyDirectory(directory.companies), [directory]);
  const error = snapshot.error || (directoryErrors.length ? `Справочник требует исправления: ${directoryErrors.join(" ")}` : "");
  const editor = access.editor && !networkAccessIsPaused();
  const accessMessage = networkAccessIsPaused() ? networkPausedMessage : access.message;

  const prepareMutation = useCallback(async (
    contracts: readonly ContractData[] = [],
    previewCompanies: readonly CompanyCard[] = directory.companies,
  ) => {
    // A cached display is not a validation snapshot. Re-read before every
    // company cascade/import/save so unrelated fresh companies are preserved.
    const fresh = await readContractWorkspace<ContractData, CompanyDirectoryData>();
    const nameCounts = new Map<string, number>();
    for (const company of directory.companies) {
      const name = normalizeCompanyName(company.name);
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    }
    const ids = new Map(directory.companies.filter((company) => nameCounts.get(normalizeCompanyName(company.name)) === 1).map((company) => [normalizeCompanyName(company.name), company.id]));
    const migration = buildCompanyDirectoryMigration(fresh.directory || emptyCompanyDirectory(), fresh.records, ids);
    const errors = validateCompanyDirectory(migration.directory.companies);
    if (errors.length) throw new Error(`Справочник требует исправления: ${errors.join(" ")}`);
    if (contracts.length) {
      // Do not let name-based migration recreate a vanished selection or pick its namesake.
      // A background refresh must not replace the identity the editor reviewed.
      const displayed = new Map(previewCompanies.map(c => [c.id, c]));
      const persisted = new Set(snapshot.data?.directory?.companies.map(c => c.id));
      const available = new Set(fresh.directory?.companies.map(c => c.id));
      const actual = new Map(migration.directory.companies.map(c => [c.id, c]));
      for (const contract of contracts) {
        for (const [label, id] of [
          ["Заказчик", contract.customerCompanyId],
          ["Юрлицо-исполнитель", contract.performingLegalEntityId],
        ] as const) {
          if (!id) continue;
          const before = displayed.get(id), current = actual.get(id);
          if (!current || (persisted.has(id) && !available.has(id)) ||
              (before && (before.name !== current.name || before.inn !== current.inn ||
                before.kpp !== current.kpp || before.ogrn !== current.ogrn || before.legalType !== current.legalType ||
                !!before.archived !== !!current.archived || !!before.accessDenied !== !!current.accessDenied))) {
            throw new Error(label + ": выбранная карточка изменилась или недоступна. Обновите справочник и выберите компанию заново.");
          }
        }
      }
    }
    const updates = new Map(migration.updates.map((update) => [update.id, update]));
    return { ...migration, sourceRecords: fresh.records, records: fresh.records.map((record) => updates.has(record.id) ? { ...record, payload: updates.get(record.id)!.payload } : record) };
  }, [directory, snapshot.data?.directory]);

  const save = useCallback(
    async (
      company: CompanyCard,
      previous?: CompanyCard,
      _records: StoredRecord<ContractData>[] = [],
      options: { attachmentSessionId?: string; restoring?: boolean } = {},
    ) => {
      if (!editor) throw new Error("Сохранение компании доступно только редактору.");
      const fresh = await prepareMutation();
      const records = fresh.records;
      const currentPrevious = fresh.directory.companies.find((item) => item.id === company.id);
      if (previous && !currentPrevious) throw new Error("Компания больше не найдена. Обновите справочник.");
      if (currentPrevious?.accessDenied || (!previous && currentPrevious))
        throw new Error("Карточка недоступна или её идентификатор уже занят. Обновите справочник.");
      if (previous && currentPrevious && companyAttachmentsChanged(previous, currentPrevious))
        throw new Error("Список документов компании изменился в другом сеансе. Откройте карточку заново и проверьте документы и доверенности перед сохранением.");
      if (previous && currentPrevious && companyContentChanged(previous, currentPrevious))
        throw new Error("Карточка компании изменилась в другом сеансе. Сверьте изменения и откройте её заново.");
      if (options.restoring && currentPrevious) company = restorableCompany(company, currentPrevious);
      const now = new Date().toISOString();
      // Older history snapshots can lack signers or scope. Upgrade only the
      // candidate, then validate against fresh identities before any merge.
      const [normalized] = normalizeCompanyDirectory({ schemaVersion: 3, companies: [{
        ...company,
        name: (company.name || "").trim(),
        shortName: (company.shortName || "").trim(),
        source: "manual",
        updatedAt: now,
      }] }).companies;
      if (!normalized) throw new Error("Укажите полное название компании.");
      if(currentPrevious && (["name","inn","ogrn"] as const).some(key=>currentPrevious[key]!==normalized[key])){
        normalized.nameHistory=[...(currentPrevious.nameHistory??[]),{name:currentPrevious.name,inn:currentPrevious.inn,ogrn:currentPrevious.ogrn,to:now.slice(0,10)}];
      }
      const errors = validateCompany({ ...normalized, inn: company.inn || "" }, fresh.directory.companies);
      if (errors.length) throw new Error(errors.join(" "));
      if (
        normalized.scope === "external" &&
        (companyUsedAsPerformer(normalized, records, fresh.directory.companies) ||
          (currentPrevious != null && companyUsedAsPerformer(currentPrevious, records, fresh.directory.companies)))
      )
        throw new Error(
          "Компания используется как юрлицо-исполнитель и должна оставаться во внутренней группе.",
        );
      const next: CompanyDirectoryData = {
        schemaVersion: 3,
        companies: [
          normalized,
          ...fresh.directory.companies.filter((item) => item.id !== normalized.id),
        ],
      };
      const mutations = currentPrevious
        ? records
            .map((record) => ({
              record,
              update: updateContractCompanyReference(
                record.payload,
                currentPrevious,
                normalized,
                fresh.directory.companies,
              ),
            }))
            .filter(({ update }) => update.changed)
            .map(({ record, update }) => ({
              id: record.id,
              title: `${update.contract.number} — ${update.contract.customer}`,
              payload: update.contract,
            }))
        : [];
      const updates = new Map([...fresh.updates, ...mutations].map((update) => [update.id, update]));
      await updateContractsAndCompanyDirectoryAtomic([...updates.values()], next, {
        attachmentSessionId: options.attachmentSessionId,
        restoreCompanyId: options.restoring ? normalized.id : undefined,
      });
      return { company: normalized, updatedContracts: mutations.length };
    },
    [prepareMutation, editor],
  );

  const persistContractThenDirectory = useCallback(
    async (item: ContractData, id?: string, expectedUpdatedAt?:string) => {
      const fresh = await prepareMutation([item]);
      if(expectedUpdatedAt!==undefined && (fresh.records.find(r=>r.id===id)?.updatedAt??"")!==expectedUpdatedAt)throw new Error("Карточка изменилась. Обновите список и повторите сверку.");
      const selectionErrors = contractCompanySelectionErrors(item, fresh.directory.companies);
      if (selectionErrors.length) throw new Error(selectionErrors.join(" "));
      const merged = mergeCompaniesFromContracts(fresh.directory, [item]);
      const previous=fresh.records.find(r=>r.id===id)?.payload;
      const linked = preservePaymentFields(previous,linkContractToDirectory(item, merged.directory.companies));
      const saved = await saveContractWithCompanyDirectoryAtomic(
        `${linked.number} — ${linked.customer}`,
        linked,
        merged.directory,
        id,
        expectedUpdatedAt,
        fresh.updates.filter(update => update.id !== id),
      );
      return saved;
    },
    [prepareMutation],
  );

  const persistContractsThenDirectory = useCallback(
    async (items: ContractData[], previewCompanies?: readonly CompanyCard[]) => {
      const fresh = await prepareMutation(items, previewCompanies);
      const selectionErrors = items.flatMap((item, index) => contractCompanySelectionErrors(item, fresh.directory.companies).map((error) => `Строка ${index + 1}: ${error}`));
      if (selectionErrors.length) throw new Error(selectionErrors.join(" "));
      const merged = mergeCompaniesFromContracts(fresh.directory, items);
      const linked = items.map((item) =>
        linkContractToDirectory(item, merged.directory.companies),
      );
      // A new row may have appeared since preview. Link repairs must share the same commit as the new records.
      const existing = new Set(fresh.sourceRecords.filter(r => !r.archived).map(r => contractImportKey(r.payload)));
      const seen = new Set<string>();
      for (const [index, item] of linked.entries()) {
        const key = contractImportKey(item);
        if (existing.has(key) || existing.has(contractImportKey(items[index])))
          throw new Error("Строка " + (index + 2) + ": такой договор уже есть в реестре. Обновите список перед импортом.");
        if (seen.has(key)) throw new Error("Строка " + (index + 2) + ": договор повторяется в файле.");
        seen.add(key);
      }
      await importContractsWithCompanyDirectoryAtomic(
        linked.map((item) => ({
          id: crypto.randomUUID(),
          title: `${item.number} — ${item.customer}`,
          payload: item,
        })),
        merged.directory,
        fresh.updates,
      );
      return linked;
    },
    [prepareMutation],
  );

  const persistContractUpdatesThenDirectory = useCallback(async (items: ContractImportUpdate[], previewCompanies?: readonly CompanyCard[]) => {
    const fresh = await prepareMutation(items.map(item => item.payload), previewCompanies);
    // Match the source names shown in the registry before directory migration normalizes them.
    const resolve = contractUpdateLookup(fresh.sourceRecords);
    for (const [index, item] of items.entries()) {
      if (!item.preview) continue;
      const match = resolve(item.preview.source);
      if ("issue" in match) throw new Error("Строка " + (index + 2) + ": " + match.issue);
      if (match.record.id !== item.id || match.record.updatedAt !== item.preview.updatedAt)
        throw new Error("Строка " + (index + 2) + ": договор изменился после проверки. Обновите реестр и повторите импорт.");
    }
    const selectionErrors = items.flatMap((item, index) => contractCompanySelectionErrors(item.payload, fresh.directory.companies).map((error) => `Строка ${index + 1}: ${error}`));
    if (selectionErrors.length) throw new Error(selectionErrors.join(" "));
    const merged = mergeCompaniesFromContracts(fresh.directory, items.map((item) => item.payload));
    const previous = new Map(fresh.records.map(row=>[row.id,row.payload]));
    const updates = items.map((item) => {
      const payload = preservePaymentFields(previous.get(item.id),linkContractToDirectory(item.payload, merged.directory.companies));
      return { id: item.id, expectedUpdatedAt: item.preview?.updatedAt, title: `${payload.number} — ${payload.customer}`, payload };
    });
    await updateContractsAndCompanyDirectoryAtomic(updates, merged.directory);
    return updates.length;
  }, [prepareMutation]);

  const setCompaniesArchived = useCallback(async (ids: string[], archived: boolean) => {
    if (!editor) throw new Error("Изменить архив может только редактор.");
    const fresh = await prepareMutation();
    const selected = new Set(ids);
    if (!selected.size || fresh.directory.companies.filter(company =>
      selected.has(company.id) && !company.accessDenied && company.archived !== archived
    ).length !== selected.size) throw new Error("Состав выбранных карточек изменился. Обновите справочник.");
    const now = new Date().toISOString();
    const next = normalizeCompanyDirectory({
      schemaVersion: 3,
      companies: fresh.directory.companies.map((company) => selected.has(company.id)
        ? { ...company, archived, updatedAt: now }
        : company),
    });
    await updateContractsAndCompanyDirectoryAtomic(fresh.updates, next);
  }, [prepareMutation, editor]);

  const deleteArchivedCompanies = useCallback(async (ids: string[], _records: StoredRecord<ContractData>[]) => {
    if (!editor) throw new Error("Удалить карточки может только редактор.");
    const fresh = await prepareMutation();
    const selected = new Set(ids);
    if (!selected.size || fresh.directory.companies.filter(company =>
      selected.has(company.id) && !company.accessDenied && company.archived
    ).length !== selected.size) throw new Error("Состав архивных карточек изменился. Обновите справочник.");
    if (fresh.directory.companies.some(company => !selected.has(company.id)
      && company.affiliations.some(relation => selected.has(relation.targetCompanyId))))
      throw new Error("Нельзя удалить карточку, на которую ссылается другая компания. Уточните связи или оставьте карточку в архиве.");
    // A company referenced by an archived contract must remain recoverable too.
    // If this read fails, abort deletion rather than treating it as an empty base.
    const allRecords = [...fresh.records, ...await listRecords<ContractData>("contract-experience", true)];
    const referenced = fresh.directory.companies.filter((company) => selected.has(company.id) && allRecords.some((record) =>
      record.payload.performingLegalEntityId === company.id || record.payload.customerCompanyId === company.id
      || normalizeCompanyName(record.payload.performingLegalEntity) === normalizeCompanyName(company.name)
      || normalizeCompanyName(record.payload.customer) === normalizeCompanyName(company.name)
    ));
    if (referenced.length) throw new Error(`Нельзя удалить связанные с договорами компании: ${referenced.map((company) => company.shortName || company.name).join(", ")}. Их можно оставить в архиве.`);
    const next = normalizeCompanyDirectory({
      schemaVersion: 3,
      companies: fresh.directory.companies.filter((company) => !selected.has(company.id) || !company.archived),
    });
    await updateContractsAndCompanyDirectoryAtomic(fresh.updates, next);
  }, [prepareMutation, editor]);

  return {
    companies: directory.companies,
    freshCompanies: async () => (await prepareMutation()).directory.companies,
    loading: snapshot.loading,
    refreshing: snapshot.refreshing,
    stale: snapshot.stale,
    cacheNotice: snapshot.cacheNotice,
    error,
    editor,
    accessMessage,
    migrationRevision: 0,
    save,
    persistContractThenDirectory,
    persistContractsThenDirectory,
    persistContractUpdatesThenDirectory,
    setCompaniesArchived,
    deleteArchivedCompanies,
    reload: snapshot.reload,
  };
}

export function CompanyNameField({
  label,
  value,
  companyId,
  companies,
  role,
  required,
  disabled,
  wide,
  onChange,
}: {
  label: string;
  value: string;
  companyId: string;
  companies: CompanyCard[];
  role: "ours" | "counterparty";
  required?: boolean;
  disabled?: boolean;
  wide?: boolean;
  onChange: (name: string, id: string) => void;
}) {
  const resolution = resolveCompanyReference(companyId, value, companies);
  const available = companies.filter(c=>!c.accessDenied)
    .filter(
      (company) =>
        (!company.archived && company.scope === (role === "ours" ? "internal" : "external")) ||
        company.id === companyId ||
        (resolution.ambiguous && resolution.matches.some((match) => match.id === company.id)),
    )
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const selectedValue =
    companyId && available.some((company) => company.id === companyId)
      ? companyId
      : resolution.ambiguous ? "" : available.some((company) => company.id === resolution.company?.id) ? resolution.company!.id : "__manual";
  const [manual, setManual] = useState(selectedValue === "__manual");
  useEffect(() => {
    setManual(selectedValue === "__manual");
  }, [selectedValue]);
  return (
    <label className={wide ? "wide" : undefined}>
      {label}
      {available.length > 0 && (
        <select
          aria-label={`${label}: выбор из справочника`}
          aria-invalid={resolution.ambiguous}
          required={required || resolution.ambiguous}
          disabled={disabled}
          value={manual ? "__manual" : selectedValue}
          onChange={(event) => {
            if (event.target.value === "__manual") {
              setManual(true);
              onChange("", "");
              return;
            }
            const selected = available.find(
              (company) => company.id === event.target.value,
            );
            if (selected) {
              setManual(false);
              onChange(selected.name, selected.id);
            }
          }}
        >
          <option value="" disabled>
            {resolution.ambiguous ? "Сверьте ИНН и КПП, затем выберите карточку" : "Выберите компанию"}
          </option>
          {available.map((company) => (
            <option key={company.id} value={company.id}>
              {companyChoiceLabel(company, company.id === companyId)}
            </option>
          ))}
          <option value="__manual">+ Ввести новую компанию</option>
        </select>
      )}
      {(manual || available.length === 0) && (
        <input
          required={required}
          disabled={disabled}
          aria-label={`${label}: название`}
          value={value}
          onChange={(event) => onChange(event.target.value, "")}
          placeholder={
            role === "ours" ? "Название нашей компании" : "Название контрагента"
          }
        />
      )}
      {resolution.ambiguous && <span className="notice warning" role="alert">Для «{value}» найдено несколько юридических лиц. Сверьте ИНН и КПП. Если реквизиты совпадают, проверьте ID карточки. До выбора договор нельзя сохранить.</span>}
    </label>
  );
}

export function CompanyDirectoryDialog({
  companies,
  error,
  readOnly = false,
  accessMessage,
  onClose,
  onSave,
}: {
  companies: CompanyCard[];
  error?: string;
  readOnly?: boolean;
  accessMessage?: string;
  onClose: () => void;
  onSave: (company: CompanyCard, previous?: CompanyCard, attachmentSessionId?: string) => Promise<void>;
}) {
  const [filter, setFilter] = useState<"all" | "internal" | "external">("all");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<CompanyCard | null>(null);
  const namesById = useMemo(() => companyNamesById(companies), [companies]);
  const filtered = useMemo(
    () =>
      companies
        .filter((company) => {
          if (filter !== "all" && company.scope !== filter) return false;
          if(company.accessDenied)return false;
          const registration=visibleRegistration(company);
          return [company.name, company.shortName, registration.inn, registration.ogrn, ...companyDocumentFields(company), ...company.authorizedSigners.flatMap((person) => [person.fullName, person.position, person.powerOfAttorneyNumber])]
            .join(" ")
            .toLocaleLowerCase("ru")
            .includes(search.toLocaleLowerCase("ru"));
        })
        .sort((a, b) => a.name.localeCompare(b.name, "ru")),
    [companies, filter, search],
  );
  return (
    <>
      <Dialog
        title="Компании и контрагенты"
        description="Внутренняя группа и внешние компании хранятся раздельно. Карточки из договоров попадают в подходящий раздел автоматически."
        onClose={onClose}
        width="1100px"
      >
        <div className="dialog-body">
          {error && <div className="notice error">{error}</div>}
          {readOnly && (
            <div className="notice warning">
              <strong>Только просмотр</strong>
              <span>
                {accessMessage ||
                  "Редактирование выполняется на компьютере, который владеет доступом к общей базе."}
              </span>
            </div>
          )}
          <div className="registry-toolbar">
            <label className="search-box">
              <span>Поиск</span>
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Название, ИНН или ОГРН"
              />
            </label>
            <label>
              <span>Раздел</span>
              <select
                value={filter}
                onChange={(event) =>
                  setFilter(event.target.value as typeof filter)
                }
              >
                <option value="all">Все компании</option>
                <option value="internal">Внутренняя группа компаний</option>
                <option value="external">Внешние компании</option>
              </select>
            </label>
            {!readOnly && (
              <div className="toolbar-actions">
                <button
                  className="primary"
                  type="button"
                  onClick={() => setEditing({ ...emptyCompany(), scope: filter === "internal" ? "internal" : "external" })}
                >
                  Добавить компанию
                </button>
              </div>
            )}
          </div>
          <div className="surface table-surface">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Компания</th>
                    <th>Тип</th>
                    <th>ИНН / КПП</th>
                    <th>Связи</th>
                    <th>Право подписи</th>
                    {!readOnly && <th />}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((company) => {
                    const relationships = companyRelationshipLabel(
                      company,
                      namesById,
                    );
                    return (
                      <tr key={company.id}>
                        <td>
                          {readOnly ? (
                            <>
                              <strong>
                                {company.shortName || company.name}
                              </strong>
                              {company.shortName && (
                                <small className="company-relation">
                                  {company.name}
                                </small>
                              )}
                            </>
                          ) : (
                            <button
                              className="link-button"
                              type="button"
                              {...selectableCell(() => setEditing(company))}
                            >
                              <strong>
                                {company.shortName || company.name}
                              </strong>
                              {company.shortName && (
                                <small>{company.name}</small>
                              )}
                            </button>
                          )}
                        </td>
                        <td>
                          <span
                            className={`status ${company.scope === "internal" ? "success" : "neutral"}`}
                          >
                            {company.scope === "internal"
                              ? "Внутренняя группа"
                              : "Внешняя"}
                          </span>
                        </td>
                        <td>
                          {company.restrictedFields?.includes("inn") ? "ИНН скрыт" : company.inn || "—"}
                          {visibleRegistration(company).kpp ? ` / ${company.kpp}` : ""}
                        </td>
                        <td>
                          {relationships.length
                            ? relationships.map((label) => (
                                <small className="company-relation" key={label}>
                                  {label}
                                </small>
                              ))
                            : "—"}
                        </td>
                        <td>
                          {company.scope === "internal" && company.authorizedSigners.length
                            ? company.authorizedSigners.map((person) => (
                                <small className="company-relation" key={person.id}>
                                  {person.fullName || "ФИО не указано"}{person.powerOfAttorneyNumber ? ` · доверенность ${person.powerOfAttorneyNumber}` : ""}
                                </small>
                              ))
                            : "—"}
                        </td>
                        {!readOnly && (
                          <td>
                            <button
                              className="secondary small"
                              type="button"
                              onClick={() => setEditing(company)}
                            >
                              Редактировать
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {filtered.length === 0 && (
              <div className="empty-inline">
                Компании по текущему фильтру не найдены.
              </div>
            )}
          </div>
        </div>
        <footer className="dialog-actions">
          <span className="muted">Всего карточек: {namesById.size}</span>
          <button className="primary" type="button" onClick={onClose}>
            Закрыть
          </button>
        </footer>
      </Dialog>
      {editing && (
        createPortal(
          <CompanyEditor
            company={editing}
            companies={companies}
            readOnly={readOnly}
            onClose={() => setEditing(null)}
            onSave={async (company, attachmentSessionId, previous) => {
              await onSave(company, previous, attachmentSessionId);
              setEditing(null);
            }}
          />,
          document.body,
        )
      )}
    </>
  );
}

export function CompanyEditor({
  company,paymentLinks,
  companies,
  onClose,
  onSave,
  readOnly = false,
  unsavedSeed = false,
}: {
  company: CompanyCard;
  companies: CompanyCard[];
  onClose: () => void;
  onSave: (company: CompanyCard, attachmentSessionId?: string, previous?: CompanyCard) => Promise<void>;
  readOnly?: boolean;
  unsavedSeed?: boolean;
  paymentLinks?:{id:string;label:string;open:()=>void}[];
}) {
  const [item, setItem] = useState(() => structuredClone(company));
  const [previous] = useState(() => unsavedSeed ? undefined : companies.find(entry => entry.id === company.id));
  const relationTargets = companies.filter(target => target.id !== item.id && !target.accessDenied);
  const firstActiveTarget = relationTargets.find(target => !target.archived);
  const [viewingCard] = useState(readOnly);
  const [existingAffiliationIds] = useState(() => new Set(company.affiliations.map((relation) => relation.id)));
  const [revealInvalidBlocks, setRevealInvalidBlocks] = useState(0);
  const [savedSnapshot, setSavedSnapshot] = useState(() => unsavedSeed ? "" : JSON.stringify(item));
  const [error, setError, errorPanel] = useDrawerError();
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const [attachmentSessionId] = useState(() => crypto.randomUUID());
  const [uploading, setUploading] = useState(false);
  const staging = useRef({ active: true, busy: false, used: false });
  const innHintId = useId();
  const innValidation = validateCompanyInn(item, companies);
  const innMessage = item.restrictedFields?.includes("inn") ? "ИНН скрыт" : innValidation.error || innValidation.warning;
  useEffect(() => {
    const session = staging.current;
    session.active = true;
    return () => {
      session.active = false;
      if (session.used && !session.busy) void discardStagedAttachments("contract-experience", attachmentSessionId).catch(() => {});
    };
  }, [attachmentSessionId]);
  const { requestClose: confirmClose, confirmation: discardConfirmation } = useUnsavedChanges(!saving && !uploading && JSON.stringify(item) !== savedSnapshot, () => { if (!saveInFlight.current && !staging.current.busy) onClose(); });
  const requestClose = () => { if (!saveInFlight.current && !staging.current.busy) confirmClose(); };
  const update = <K extends keyof CompanyCard>(key: K, value: CompanyCard[K]) =>
    setItem((current) => ({ ...current, [key]: value }));
  const submit = async () => {
    if (saveInFlight.current || staging.current.busy || readOnly) return;
    const errors = validateCompany(item, companies);
    if (errors.length) {
      setError(errors.join(" "));
      setRevealInvalidBlocks((value) => value + 1);
      return;
    }
    try {
      saveInFlight.current = true; setSaving(true); setError("");
      await onSave(item, staging.current.used ? attachmentSessionId : undefined, previous);
      setSavedSnapshot(JSON.stringify(item));
    } catch (reason) {
      setError(`Карточка не сохранена. Введённые данные остались в форме. Проверьте рабочую папку и повторите сохранение. ${String(reason)}`);
    } finally { saveInFlight.current = false; setSaving(false); }
  };
  const updateAuthorizedSigner = (id: string, patch: Partial<CompanyCard["authorizedSigners"][number]>) =>
    update("authorizedSigners", item.authorizedSigners.map((person) => person.id === id ? { ...person, ...patch } : person));
  const upload = async (task: (copy: (path: string) => ReturnType<typeof copyAttachment>) => Promise<void>) => {
    const session = staging.current;
    if (readOnly || session.busy || saveInFlight.current) return;
    session.busy = true;
    setUploading(true);
    try {
      await task(async (path) => {
        if (!session.active) throw new Error("Карточка закрыта.");
        session.used = true;
        return copyAttachment(path, "contract-experience", attachmentSessionId);
      });
    } finally {
      session.busy = false;
      if (session.active) setUploading(false);
      else if (session.used) void discardStagedAttachments("contract-experience", attachmentSessionId).catch(() => {});
    }
  };
  const uploadPowerOfAttorney = (id: string) => upload(async (copy) => {
    try {
      const path = await chooseOpenPath("Выберите доверенность", ["pdf", "doc", "docx", "png", "jpg", "jpeg"]);
      if (!path) return;
      updateAuthorizedSigner(id, { document: await copy(path) });
      setError("");
    } catch (reason) {
      setError(`Не удалось прикрепить доверенность: ${String(reason)}`);
    }
  });
  const openPowerOfAttorney = async (relativePath: string) => {
    try {
      const workspace = await getWorkspaceInfo();
      const separator = workspace.root.includes("\\") ? "\\" : "/";
      await openPath(`${workspace.root}${separator}${relativePath.replace(/\//g, separator)}`);
      setError("");
    } catch (reason) {
      setError(`Не удалось открыть доверенность: ${String(reason)}`);
    }
  };
  const receipts=paymentLinks?.length ? <details className="company-payment-links"><summary>Этапы и оплаты · {paymentLinks.length}</summary>
    {paymentLinks.map(link=><button type="button" key={link.id} disabled={saving||uploading||JSON.stringify(item)!==savedSnapshot} className="link-button" onClick={link.open}>Договор {link.label}</button>)}
  </details> : null;
  if (viewingCard) return <CompanyReadCard payments={receipts} company={item} companies={companies} onClose={onClose} />;
  return (<>
    <DrawerBackdrop onClose={requestClose}>
    <aside
      className="detail-drawer company-editor-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="Карточка компании"
    >
      <header>
        <div>
          <h2>{item.name || "Новая компания"}</h2>
          <p>Реквизиты, документы, контакты и связи</p>
        </div>
        <button className="icon-button" type="button" aria-label="Закрыть карточку компании" title="Закрыть" disabled={saving || uploading} onClick={requestClose}>
          ×
        </button>
      </header>
      <fieldset className="drawer-body company-editor-fieldset" disabled={readOnly || saving || uploading}>
        {error && <div className="notice error" role="alert" ref={errorPanel} tabIndex={-1}>{error}</div>}
        {readOnly && <p className="notice warning" role="status">Редактирование недоступно. Введённые данные остались в открытой форме.</p>}
        <p className="registry-save-status" role="status">{saving ? "Сохраняем компанию…" : JSON.stringify(item) !== savedSnapshot ? "Есть несохранённые изменения" : "Карточка без несохранённых изменений"}</p>
        {receipts}
        <h3>Карточка</h3>
        <div className="form-grid">
          <label className="wide">
            Полное название *
            <input
              autoFocus
              value={item.name}
              onChange={(event) => update("name", event.target.value)}
            />
          </label>
          <label className="wide">
            Краткое название
            <input
              value={item.shortName}
              onChange={(event) => update("shortName", event.target.value)}
            />
          </label>
          <label>Тип регистрации
            <select value={item.legalType??""} onChange={event=>update("legalType",event.target.value as CompanyCard["legalType"]||undefined)}>
              <option value="">Не уточнён</option><option value="domestic">Российская организация</option>
              <option value="branch">Филиал в РФ</option><option value="individual">ИП в РФ</option>
              <option value="foreign">Иностранная организация</option>
            </select>
          </label>
          <label>
            ИНН
            <input
              aria-label="ИНН"
              aria-invalid={Boolean(innValidation.error)}
              aria-describedby={`${innHintId}${innMessage ? ` ${innHintId}-message` : ""}`}
              inputMode="numeric"
              disabled={item.restrictedFields?.includes("inn")} value={visibleRegistration(item).inn}
              onChange={(event) => update("inn", event.target.value)}
            />
            <small id={innHintId} className="help-text">{item.legalType==="foreign" ? "Российский ИНН при наличии." : item.scope==="internal" ? "Для российского участника закупки требуется ИНН. Проверьте 10 или 12 цифр." : companyInnFormatHint}</small>
            {innMessage && <small id={`${innHintId}-message`} className={innValidation.error ? "field-error" : "notice warning"} role="status">{innMessage}</small>}
          </label>
          <label>
            КПП
            <input
              inputMode="numeric"
              disabled={item.restrictedFields?.includes("kpp")} value={visibleRegistration(item).kpp}
              onChange={(event) => update("kpp", event.target.value)}
            />
          </label>
          <label>
            ОГРН
            <input
              inputMode="numeric"
              disabled={item.restrictedFields?.includes("ogrn")} value={visibleRegistration(item).ogrn}
              onChange={(event) => update("ogrn", event.target.value)}
            />
          </label>
          <label className="wide">
            Адрес
            <input
              value={item.address}
              onChange={(event) => update("address", event.target.value)}
            />
          </label>
          <label className="wide">
            Контакт
            <input
              value={item.contact}
              onChange={(event) => update("contact", event.target.value)}
            />
          </label>
        </div>
        {!!item.nameHistory?.length&&<details className="experience-panel"><summary>История реквизитов</summary>{visibleRegistration(item).nameHistory?.map((h,i)=><p key={i}>{h.name} · ИНН {h.inn||"—"} · ОГРН {h.ogrn||"—"} · до {h.to}</p>)}</details>}
        {(item.documents??[]).some(d=>d.type==="Лицензия")&&<LicenseCheck item={item}/>}
        <CompanyDocumentsEditor ownerId={item.id} documents={item.documents ?? []} onChange={(documents) => update("documents", documents)}
          upload={upload} readOnly={readOnly} revealKey={revealInvalidBlocks} />
        {item.scope === "internal" && <>
          <div className="inline-heading">
            <div>
              <h3>Право подписи по доверенности</h3>
              <p>Укажите сотрудников, которые могут подписывать документы от имени компании, и приложите доверенности.</p>
            </div>
            <button className="secondary small" type="button" onClick={() => update("authorizedSigners", [...item.authorizedSigners, { id: crypto.randomUUID(), fullName: "", position: "", powerOfAttorneyNumber: "", issuedAt: "", expiresAt: "", notes: "", document: {} }])}>
              Добавить подписанта
            </button>
          </div>
          {item.authorizedSigners.length === 0 && <div className="empty-inline">Подписанты по доверенности не указаны.</div>}
          {item.authorizedSigners.map((person) => <CollapsibleEditorBlock
            key={person.id}
            title={person.fullName?.trim() || person.position?.trim() || "Новый подписант"}
            summary={[person.position, person.powerOfAttorneyNumber ? `Доверенность № ${person.powerOfAttorneyNumber}` : "Номер доверенности не указан", person.document.fileName || "Доверенность не прикреплена"].filter(Boolean).join(" · ")}
            defaultExpanded={![person.fullName, person.position, person.powerOfAttorneyNumber, person.issuedAt, person.expiresAt, person.notes, person.document.fileName, person.document.relativePath].some((value) => value?.trim())}
            revealKey={revealInvalidBlocks}
          >
            <div className="form-grid compact">
              <label className="wide">ФИО *<input value={person.fullName} onChange={(event) => updateAuthorizedSigner(person.id, { fullName: event.target.value })} /></label>
              <label>Должность<input value={person.position} onChange={(event) => updateAuthorizedSigner(person.id, { position: event.target.value })} /></label>
              <label>Номер доверенности<input value={person.powerOfAttorneyNumber} onChange={(event) => updateAuthorizedSigner(person.id, { powerOfAttorneyNumber: event.target.value })} /></label>
              <label>Дата выдачи<input type="date" value={person.issuedAt} onChange={(event) => updateAuthorizedSigner(person.id, { issuedAt: event.target.value })} /></label>
              <label>Действует до<input type="date" value={person.expiresAt} onChange={(event) => updateAuthorizedSigner(person.id, { expiresAt: event.target.value })} /></label>
              <label className="wide">Примечание<input value={person.notes} onChange={(event) => updateAuthorizedSigner(person.id, { notes: event.target.value })} /></label>
            </div>
            <div className="document-file">
              <span>{person.document.fileName ? `▧ ${person.document.fileName}${person.document.sizeBytes ? ` · ${(person.document.sizeBytes / 1024 / 1024).toFixed(1)} МБ` : ""}` : "Доверенность не прикреплена"}</span>
              <div className="button-row">
                {person.document.relativePath?.startsWith("attachment-staging/") ? <small>Открытие после сохранения</small> : person.document.relativePath && <button className="secondary small" type="button" onClick={() => void openPowerOfAttorney(person.document.relativePath!)}>Открыть</button>}
                <button className="secondary small" type="button" onClick={() => void uploadPowerOfAttorney(person.id)}>{person.document.fileName ? "Заменить доверенность" : "Загрузить доверенность"}</button>
                <button className="secondary small danger" type="button" onClick={() => update("authorizedSigners", item.authorizedSigners.filter((entry) => entry.id !== person.id))}>Удалить подписанта</button>
              </div>
            </div>
          </CollapsibleEditorBlock>)}
        </>}
        <label>
          Раздел справочника *
          <select
            value={item.scope}
            onChange={(event) =>
              update("scope", event.target.value as CompanyCard["scope"])
            }
          >
            <option value="internal">Внутренняя группа компаний</option>
            <option value="external">Внешние компании</option>
          </select>
          <small>Компания может находиться только в одном разделе.</small>
        </label>
        <div className="inline-heading">
          <div>
            <h3>Лица, принимающие решения</h3>
            <p>Контакты руководителей и ответственных сотрудников компании.</p>
          </div>
          <button
            className="secondary small"
            type="button"
            onClick={() =>
              update("decisionMakers", [
                ...item.decisionMakers,
                {
                  id: crypto.randomUUID(),
                  fullName: "",
                  position: "",
                  department: "",
                  phone: "",
                  email: "",
                  notes: "",
                  isPrimary: item.decisionMakers.length === 0,
                },
              ])
            }
          >
            Добавить ЛПР
          </button>
        </div>
        {item.decisionMakers.length === 0 && (
          <div className="empty-inline">Лица, принимающие решения, не указаны.</div>
        )}
        {item.decisionMakers.map((person) => {
          const saved = previous?.decisionMakers.find(entry => entry.id === person.id);
          const email = validateStaffEmail(person.email, saved?.email);
          return (
          <CollapsibleEditorBlock
            key={person.id}
            title={person.fullName?.trim() || person.position?.trim() || "Новый контакт"}
            summary={[person.isPrimary ? "Основной контакт" : "", person.position, person.phone, person.email].filter(Boolean).join(" · ") || "Контактные сведения не заполнены"}
            defaultExpanded={![person.fullName, person.position, person.department, person.phone, person.email, person.notes].some((value) => value?.trim())}
            revealKey={revealInvalidBlocks}
          >
            <div className="form-grid compact">
              <label className="wide">
                ФИО
                <input value={person.fullName} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, fullName: event.target.value } : entry))} />
              </label>
              <label>
                Должность
                <input value={person.position} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, position: event.target.value } : entry))} />
              </label>
              <label>
                Подразделение
                <input value={person.department} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, department: event.target.value } : entry))} />
              </label>
              <label>
                Телефон
                <input value={person.phone} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, phone: event.target.value } : entry))} />
              </label>
              <label>
                E-mail
                <input type="email" value={person.email} aria-invalid={Boolean(email.error)} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, email: event.target.value } : entry))} />
                {(email.error || email.warning) && <small className={email.error ? "field-error" : "notice warning"} role="status">{email.error || email.warning}</small>}
              </label>
              <label className="wide">
                Примечание
                <input value={person.notes} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => entry.id === person.id ? { ...entry, notes: event.target.value } : entry))} />
              </label>
            </div>
            <div className="button-row">
              <label className="checkbox-row">
                <input type="checkbox" checked={person.isPrimary} onChange={(event) => update("decisionMakers", item.decisionMakers.map((entry) => ({ ...entry, isPrimary: entry.id === person.id ? event.target.checked : event.target.checked ? false : entry.isPrimary })))} /> Основной контакт
              </label>
              <button className="secondary small danger" type="button" onClick={() => update("decisionMakers", item.decisionMakers.filter((entry) => entry.id !== person.id))}>Удалить ЛПР</button>
            </div>
          </CollapsibleEditorBlock>
        ); })}
        <div className="inline-heading">
          <div>
            <h3>Аффилированность</h3>
            <p>Укажите роль связанной компании относительно этой карточки.</p>
          </div>
          <button
            className="secondary small"
            type="button"
            disabled={!firstActiveTarget}
            onClick={() =>
              update("affiliations", [
                ...item.affiliations,
                {
                  id: crypto.randomUUID(),
                  targetCompanyId: firstActiveTarget?.id || "",
                  type: "Головная компания",
                  note: "",
                },
              ])
            }
          >
            Добавить связь
          </button>
        </div>
        {item.affiliations.length === 0 && (
          <div className="empty-inline">Связи не указаны.</div>
        )}
        {item.affiliations.map((relation) => (
          <CollapsibleEditorBlock
            key={relation.id}
            title={relationTargets.find((target) => target.id === relation.targetCompanyId)?.name || "Карточка недоступна"}
            summary={[relation.type, relation.note].filter(Boolean).join(" · ")}
            defaultExpanded={!existingAffiliationIds.has(relation.id) || !relation.targetCompanyId}
            revealKey={revealInvalidBlocks}
          >
          <div className="company-affiliation-row">
            <select
              aria-label="Тип связи"
              value={relation.type}
              onChange={(event) =>
                update(
                  "affiliations",
                  item.affiliations.map((entry) =>
                    entry.id === relation.id
                      ? {
                          ...entry,
                          type: event.target.value as typeof relation.type,
                        }
                      : entry,
                  ),
                )
              }
            >
              {affiliationTypes.map((type) => (
                <option key={type}>{type}</option>
              ))}
            </select>
            <select
              aria-label="Связанная компания"
              value={relation.targetCompanyId}
              onChange={(event) =>
                update(
                  "affiliations",
                  item.affiliations.map((entry) =>
                    entry.id === relation.id
                      ? { ...entry, targetCompanyId: event.target.value }
                      : entry,
                  ),
                )
              }
            >
              {!relationTargets.some(target => target.id === relation.targetCompanyId) &&
                <option disabled value={relation.targetCompanyId}>Карточка недоступна</option>}
              {relationTargets
                .filter((target) => !target.archived || target.id === relation.targetCompanyId)
                .map((target) => (
                  <option key={target.id} value={target.id}>
                    {companyChoiceLabel(target, target.id === relation.targetCompanyId)}
                  </option>
                ))}
            </select>
            <input
              aria-label="Комментарий к связи"
              value={relation.note}
              onChange={(event) =>
                update(
                  "affiliations",
                  item.affiliations.map((entry) =>
                    entry.id === relation.id
                      ? { ...entry, note: event.target.value }
                      : entry,
                  ),
                )
              }
              placeholder="Доля, основание…"
            />
            <button
              className="icon-button danger"
              type="button"
              aria-label="Удалить связь"
              onClick={() =>
                update(
                  "affiliations",
                  item.affiliations.filter((entry) => entry.id !== relation.id),
                )
              }
            >
              ×
            </button>
          </div>
          </CollapsibleEditorBlock>
        ))}
        <label>
          Примечания
          <textarea
            rows={4}
            value={item.notes}
            onChange={(event) => update("notes", event.target.value)}
          />
        </label>
      </fieldset>
      <footer>
        <button className="secondary" type="button" disabled={uploading || saving} onClick={requestClose}>
          Отмена
        </button>
        <button className="primary" type="button" disabled={readOnly || saving || uploading} onClick={() => void submit()}>
          {uploading ? "Добавляем файлы…" : saving ? "Сохраняем…" : "Сохранить компанию"}
        </button>
      </footer>
    </aside>
    </DrawerBackdrop>
    {discardConfirmation}
  </>
  );
}

function LicenseCheck({item}:{item:CompanyCard}){
  const [scope,setScope]=useState(""),[date,setDate]=useState(""),[points,setPoints]=useState("");
  const ok=eligibleLicense(item,item.id,scope,points.split(",").map(x=>x.trim()).filter(Boolean),date);
  return <details className="experience-panel">
    <summary>Проверить лицензию для закупки</summary>
    <div className="form-grid">
      <label>Область действия<input value={scope} onChange={e=>setScope(e.target.value)}/></label>
      <label>Нужные пункты через запятую<input value={points} onChange={e=>setPoints(e.target.value)}/></label>
      <label>Контрольная дата<input type="date" value={date} onChange={e=>setDate(e.target.value)}/></label>
    </div>
    <p role="status">{!date||!scope.trim()?"Укажите область действия и контрольную дату.":ok?"Подходит по проверенному файлу этой компании.":"Нет совпадения. Проверьте владельца, область, пункты, срок и сверку файла."}</p>
  </details>;
}
