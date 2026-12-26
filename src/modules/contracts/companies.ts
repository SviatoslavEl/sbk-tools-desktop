import type { AttachmentInfo, StoredRecord } from "../../lib/storage";
import { validateStaffEmail } from "../staff/emailValidation";
import { contractContactSummary, type ContractData } from "./types";

export const affiliationTypes = ["Головная компания", "Дочерняя компания", "Филиал", "Компания группы", "Иная связь"] as const;

export type AffiliationType = typeof affiliationTypes[number];
export type CompanyScope = "internal" | "external";

export interface CompanyAffiliation {
  id: string;
  targetCompanyId: string;
  type: AffiliationType;
  note: string;
}

export interface DecisionMaker {
  id: string;
  fullName: string;
  position: string;
  department: string;
  phone: string;
  email: string;
  notes: string;
  isPrimary: boolean;
}

export interface PowerOfAttorneyDocument {
  relativePath?: string;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  mimeType?: string;
}

export interface AuthorizedSigner {
  id: string;
  fullName: string;
  position: string;
  powerOfAttorneyNumber: string;
  issuedAt: string;
  expiresAt: string;
  notes: string;
  document: PowerOfAttorneyDocument;
}

export const companyDocumentTypes = ["Учредительный документ", "Сертификат", "Лицензия", "Доверенность", "Прочее"] as const;
export interface CompanyDocument extends AttachmentInfo {
  ownerId?: string;
  licenseScope?: string;
  clauses?: string[];
  checkedHash?: string;
  indefinite?: boolean;
  id: string;
  type: typeof companyDocumentTypes[number];
  name: string;
  number: string;
  issuedAt: string;
  expiresAt: string;
  notes: string;
}

export function companyDocumentFields(company: CompanyCard) {
  return (company.documents ?? []).flatMap((doc) => [doc.type, doc.name, doc.number, doc.fileName, doc.notes]);
}

// Missing or colliding legacy row IDs are regenerated on read. Compare the
// actual file links and editable fields, not those transient identifiers.
function rowContent({ id: _id, ...data }: CompanyDocument | AuthorizedSigner) {
  return JSON.stringify(data);
}

export function companyAttachmentsChanged(before: CompanyCard, current: CompanyCard) {
  const changed = (rows: (CompanyDocument | AuthorizedSigner)[], saved: (CompanyDocument | AuthorizedSigner)[]) =>
    rows.length !== saved.length || rows.some((row, i) => rowContent(row) !== rowContent(saved[i]));
  return changed(before.documents ?? [], current.documents ?? [])
    || changed(before.authorizedSigners, current.authorizedSigners);
}

// Old contract-derived cards can receive a new timestamp and temporary row
// IDs on each read. Compare editable content, including access and archive state.
export function companyContentChanged(before: CompanyCard, current: CompanyCard) {
  const content = ({ createdAt: _created, updatedAt: _updated, authorizedSigners: _signers, documents: _documents, decisionMakers, ...card }: CompanyCard) =>
    JSON.stringify({ ...card, decisionMakers: decisionMakers.map(({ id: _id, ...person }) => person) });
  return content(before) !== content(current);
}

export interface CompanyCard {
  legalType?: "domestic" | "foreign" | "branch" | "individual";
  accessDenied?: boolean;
  exportForbidden?: boolean;
  restrictedFields?: string[];
  nameHistory?: Array<{ name: string; from?: string; to?: string; inn?: string; ogrn?: string }>;
  id: string;
  name: string;
  shortName: string;
  inn: string;
  kpp: string;
  ogrn: string;
  address: string;
  contact: string;
  notes: string;
  scope: CompanyScope;
  source: "contracts" | "manual";
  affiliations: CompanyAffiliation[];
  decisionMakers: DecisionMaker[];
  authorizedSigners: AuthorizedSigner[];
  // Keep the property absent on old cards so unrelated saves do not create history entries.
  documents?: CompanyDocument[];
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyDirectoryData {
  schemaVersion: 1 | 2 | 3;
  companies: CompanyCard[];
}

export const emptyCompanyDirectory = (): CompanyDirectoryData => ({ schemaVersion: 3, companies: [] });

export const normalizeCompanyName = (value: string | null | undefined) => (value || "")
  .trim()
  .toLocaleLowerCase("ru-RU")
  .replace(/ё/g, "е")
  .replace(/\u00a0/g, " ")
  .replace(/[«»„“”\"']/g, "")
  .replace(/[‐‑‒–—-]/g, " ")
  .replace(/[.,;:()[\]{}]/g, " ")
  .replace(/\s+/g, " ")
  .trim();

export const normalizeInn = (value: string) => value.replace(/\D/g, "");

export const companyInnFormatHint = "Необязательно. Укажите 10 или 12 цифр без букв и пробелов внутри номера.";
export const companyInnFormatError = "ИНН должен содержать 10 или 12 цифр без букв и пробелов внутри номера. Можно оставить поле пустым.";

/** Validate edited input before the existing directory normalization runs. */
export function validateCompanyInn(company: Pick<CompanyCard, "id" | "inn">, companies: Pick<CompanyCard, "id" | "inn">[]): { error: string; warning: string } {
  const value = company.inn.trim();
  if (!value || /^(?:[0-9]{10}|[0-9]{12})$/.test(value)) return { error: "", warning: "" };
  const previous = companies.find((item) => item.id === company.id);
  if (previous && previous.inn === company.inn) {
    return { error: "", warning: "Ранее сохранённый ИНН имеет неверный формат. Другие поля можно сохранить, оставив этот ИНН без изменений. Для нового значения укажите 10 или 12 цифр либо оставьте поле пустым." };
  }
  return { error: companyInnFormatError, warning: "" };
}

// Projection for search/list views only. Never persist masked values.
export function visibleRegistration(card:CompanyCard) {
  const hidden=(key:string)=>card.accessDenied||card.restrictedFields?.includes(key);
  return {
    inn:hidden("inn") ? "" : card.inn,
    kpp:hidden("kpp") ? "" : card.kpp,
    ogrn:hidden("ogrn") ? "" : card.ogrn,
    nameHistory:card.nameHistory?.map(h=>({...h,inn:hidden("inn")?"":h.inn,ogrn:hidden("ogrn")?"":h.ogrn})),
  };
}

// Names and INNs may both match when a legal entity has several branches.
export function companyChoiceLabel(company: CompanyCard, isCurrent = false): string {
  if (company.accessDenied) return "Карточка недоступна";
  const { inn, kpp } = visibleRegistration(company);
  const title = company.shortName || company.name;
  const archive = company.archived ? (isCurrent ? " (текущая связь в архиве)" : " (в архиве)") : "";
  const registration = inn || (company.restrictedFields?.includes("inn") ? "скрыт" : "не указан");
  return [title + archive, "ИНН " + registration, kpp && "КПП " + kpp, "ID " + company.id].filter(Boolean).join(" · ");
}

// The same projection is used for preview and restore. Older snapshots may
// predate field restrictions. Never roll back permissions or a hidden value.
export function restorableCompany(snapshot: CompanyCard, current: CompanyCard): CompanyCard {
  if (current.accessDenied || snapshot.accessDenied) return current;
  const restored = {
    ...snapshot,
    id: current.id,
    accessDenied: current.accessDenied,
    exportForbidden: current.exportForbidden,
    restrictedFields: current.restrictedFields,
    nameHistory: current.nameHistory,
  };
  const hidden = new Set([...(snapshot.restrictedFields ?? []), ...(current.restrictedFields ?? [])]);
  for (const key of ["inn", "kpp", "ogrn", "address", "name", "shortName"] as const) {
    if (hidden.has(key)) restored[key] = current[key];
  }
  if (hidden.has("contacts") || hidden.has("contact")) restored.contact = current.contact;
  if (["contacts", "makers", "email", "phone"].some((key) => hidden.has(key))) {
    restored.decisionMakers = current.decisionMakers;
  }
  return restored;
}

export const emptyCompany = (now: string = new Date().toISOString(), id: string = crypto.randomUUID()): CompanyCard => ({
  id,
  name: "",
  shortName: "",
  inn: "",
  kpp: "",
  ogrn: "",
  address: "",
  contact: "",
  notes: "",
  scope: "external",
  source: "manual",
  affiliations: [],
  decisionMakers: [],
  authorizedSigners: [],
  archived: false,
  createdAt: now,
  updatedAt: now,
});

// Do not merge on read, even when migrating the oldest format. The old
// reconciliation algorithm is only available to callers that ask for it.
export function normalizeCompanyDirectory(
  value: CompanyDirectoryData | null | undefined,
  mode: "preserve" | "merge-legacy-by-inn" = "preserve",
): CompanyDirectoryData {
  if (!value || !Array.isArray(value.companies)) return emptyCompanyDirectory();
  const now = new Date().toISOString();
  const source = value.companies
    .filter((company) => company && typeof company.name === "string" && company.name.trim())
    .map((company) => {
      const legacy = company as CompanyCard & { isOurs?: boolean; isCounterparty?: boolean };
      const { isOurs: _isOurs, isCounterparty: _isCounterparty, ...withoutLegacyRoles } = legacy;
      const scope: CompanyScope = company.scope === "internal" || company.scope === "external"
        ? company.scope
        : legacy.isOurs
          ? "internal"
          : "external";
      return {
        ...emptyCompany(company.createdAt || now, company.id || crypto.randomUUID()),
        ...withoutLegacyRoles,
        scope,
        name: company.name.trim(),
        inn: normalizeInn(company.inn || ""),
        affiliations: Array.isArray(company.affiliations) ? company.affiliations.filter((item) => item?.targetCompanyId) : [],
        decisionMakers: Array.isArray(company.decisionMakers)
          ? company.decisionMakers.map((person) => ({
              id: person.id || crypto.randomUUID(),
              fullName: person.fullName || "",
              position: person.position || "",
              department: person.department || "",
              phone: person.phone || "",
              email: person.email || "",
              notes: person.notes || "",
              isPrimary: Boolean(person.isPrimary),
            }))
          : [],
        authorizedSigners: Array.isArray(company.authorizedSigners)
          ? company.authorizedSigners.map((person) => ({
              id: person.id || crypto.randomUUID(),
              fullName: person.fullName || "",
              position: person.position || "",
              powerOfAttorneyNumber: person.powerOfAttorneyNumber || "",
              issuedAt: person.issuedAt || "",
              expiresAt: person.expiresAt || "",
              notes: person.notes || "",
              document: person.document && typeof person.document === "object"
                ? {
                    relativePath: person.document.relativePath || undefined,
                    fileName: person.document.fileName || undefined,
                    sizeBytes: person.document.sizeBytes || undefined,
                    sha256: person.document.sha256 || undefined,
                    mimeType: person.document.mimeType || undefined,
                  }
                : {},
            }))
          : [],
        archived: Boolean(company.archived),
      };
    });
  const companies: CompanyCard[] = [];
  const byInn = new Map<string, CompanyCard>();
  const remappedIds = new Map<string, string>();
  for (const company of source) {
    const inn = normalizeInn(company.inn);
    // Do not collapse persistent identities or infer consent from a matching name.
    const legacy = mode === "merge-legacy-by-inn" && value.schemaVersion === 1 && inn ? byInn.get(inn) : undefined;
    // Even in the original combined directory, a branch was a distinct counterparty.
    const existing = legacy && legacy.legalType !== "branch" && company.legalType !== "branch"
      && legacy.legalType === company.legalType && legacy.kpp === company.kpp
      && !company.accessDenied && !legacy.accessDenied
      && !company.restrictedFields?.includes("inn") && !legacy.restrictedFields?.includes("inn")
      ? legacy : undefined;
    if (!existing) {
      companies.push(company);
      if (inn) byInn.set(inn, company);
      continue;
    }
    remappedIds.set(company.id, existing.id);
    existing.shortName ||= company.shortName;
    existing.inn ||= company.inn;
    existing.kpp ||= company.kpp;
    existing.ogrn ||= company.ogrn;
    existing.address ||= company.address;
    existing.contact ||= company.contact;
    existing.notes ||= company.notes;
    if (!existing.decisionMakers.length && company.decisionMakers.length) existing.decisionMakers = company.decisionMakers;
    if (company.authorizedSigners.length) {
      const known = new Set(existing.authorizedSigners.map(rowContent));
      const ids = new Set(existing.authorizedSigners.map((signer) => signer.id));
      for (const signer of company.authorizedSigners) {
        const key = rowContent(signer);
        if (known.has(key)) continue;
        const id = ids.has(signer.id) ? crypto.randomUUID() : signer.id;
        existing.authorizedSigners.push({ ...signer, id });
        ids.add(id);
        known.add(key);
      }
    }
    if (company.documents?.length) {
      const documents = [...(existing.documents ?? [])];
      for (const document of company.documents) {
        if (documents.some((entry) => entry.relativePath === document.relativePath)) continue;
        documents.push(documents.some((entry) => entry.id === document.id)
          ? { ...document, id: crypto.randomUUID() } : document);
      }
      existing.documents = documents;
    }
    if (!company.archived) existing.archived = false;
    if (company.scope === "internal") existing.scope = "internal";
    if (company.source === "manual") existing.source = "manual";
    existing.affiliations.push(...company.affiliations);
    if (inn) byInn.set(inn, existing);
  }
  for (const company of companies) {
    const relations = new Set<string>();
    company.affiliations = company.affiliations
      .map((relation) => ({ ...relation, targetCompanyId: remappedIds.get(relation.targetCompanyId) || relation.targetCompanyId }))
      .filter((relation) => {
        const key = `${relation.targetCompanyId}|${relation.type}|${relation.note}`;
        if (relations.has(key)) return false;
        relations.add(key);
        return true;
      });
  }
  return { schemaVersion: 3, companies };
}

type ContractSource = Pick<ContractData, "performingLegalEntity" | "customer"> & Partial<Pick<ContractData, "performingLegalEntityId" | "customerCompanyId" | "contact" | "contactName" | "contactPosition" | "contactPhone" | "contactEmail">> | StoredRecord<ContractData>;

const contractPayload = (source: ContractSource) => "payload" in source ? source.payload : source;

/** A name is not an identity: never choose one of several namesakes by order. */
export function resolveCompanyReference(companyId: string, name: string, companies: readonly CompanyCard[]): { company?: CompanyCard; ambiguous: boolean; matches: CompanyCard[] } {
  const linked = companyId ? companies.find((company) => company.id === companyId) : undefined;
  if (linked) return { company: linked, ambiguous: false, matches: [linked] };
  const normalized = normalizeCompanyName(name);
  const matches = normalized ? companies.filter((company) => normalizeCompanyName(company.name) === normalized) : [];
  return { company: matches.length === 1 ? matches[0] : undefined, ambiguous: matches.length > 1, matches };
}

export function contractCompanySelectionErrors(contract: ContractSource, companies: readonly CompanyCard[]): string[] {
  const item = contractPayload(contract);
  return [
    ["Юрлицо-исполнитель", item.performingLegalEntityId || "", item.performingLegalEntity],
    ["Заказчик", item.customerCompanyId || "", item.customer],
  ].flatMap(([label, id, name]) => resolveCompanyReference(id, name, companies).ambiguous
    ? [`${label}: для «${name}» найдено несколько юридических лиц. Перед сохранением сверьте ИНН и КПП и выберите нужную карточку.`]
    : []);
}

export function companyUsedAsPerformer(
  company: Pick<CompanyCard, "id" | "name">,
  contracts: ContractSource[],
  companies?: readonly CompanyCard[],
): boolean {
  const companyName = normalizeCompanyName(company.name);
  return contracts.some((source) => {
    const contract = contractPayload(source);
    if (contract.performingLegalEntityId) return contract.performingLegalEntityId === company.id;
    if (companies) return resolveCompanyReference("", contract.performingLegalEntity, companies).company?.id === company.id;
    return normalizeCompanyName(contract.performingLegalEntity) === companyName;
  });
}

/** Adds only missing cards and roles; explicitly edited card data is never overwritten. */
export function mergeCompaniesFromContracts(
  directory: CompanyDirectoryData,
  contracts: ContractSource[],
  idFactory: (name: string) => string = () => crypto.randomUUID(),
  now = new Date().toISOString(),
): { directory: CompanyDirectoryData; changed: boolean } {
  const normalized = normalizeCompanyDirectory(directory);
  const companies = normalized.companies.map((company) => ({ ...company, affiliations: [...company.affiliations] }));
  const byName = new Map<string, CompanyCard[]>();
  for (const company of companies) {
    const key = normalizeCompanyName(company.name);
    const matches = byName.get(key) || [];
    matches.push(company);
    byName.set(key, matches);
  }
  let changed = JSON.stringify(normalized) !== JSON.stringify(directory);

  const include = (rawName: string, role: "ours" | "counterparty", contact = "", linkedId = "") => {
    const name = rawName.trim();
    if (!name) return;
    const linked = linkedId ? companies.find((company) => company.id === linkedId) : undefined;
    if (linked) {
      if (role === "ours" && linked.scope !== "internal") { linked.scope = "internal"; linked.updatedAt = now; changed = true; }
      if (role === "counterparty" && linked.source === "contracts" && !linked.contact.trim() && contact.trim()) { linked.contact = contact.trim(); linked.updatedAt = now; changed = true; }
      return;
    }
    const key = normalizeCompanyName(name);
    const matches = byName.get(key) || [];
    if (matches.length > 1) return;
    const existing = matches[0];
    if (existing) {
      if (role === "ours" && existing.scope !== "internal") { existing.scope = "internal"; existing.updatedAt = now; changed = true; }
      if (role === "counterparty" && existing.source === "contracts" && !existing.contact.trim() && contact.trim()) { existing.contact = contact.trim(); existing.updatedAt = now; changed = true; }
      return;
    }
    const company: CompanyCard = {
      ...emptyCompany(now, idFactory(name)),
      name,
      scope: role === "ours" ? "internal" : "external",
      source: "contracts",
      contact: role === "counterparty" ? contact.trim() : "",
    };
    companies.push(company);
    byName.set(key, [company]);
    changed = true;
  };

  for (const source of contracts) {
    const contract = contractPayload(source);
    include(contract.performingLegalEntity || "", "ours", "", contract.performingLegalEntityId || "");
    include(contract.customer || "", "counterparty", contractContactSummary(contract), contract.customerCompanyId || "");
  }
  return { directory: { schemaVersion: 3, companies }, changed };
}

export function linkContractToDirectory(contract: ContractData, companies: CompanyCard[]): ContractData {
  const ours = resolveCompanyReference(contract.performingLegalEntityId || "", contract.performingLegalEntity || "", companies).company;
  const customer = resolveCompanyReference(contract.customerCompanyId || "", contract.customer || "", companies).company;
  return {
    ...contract,
    performingLegalEntity: ours?.name || contract.performingLegalEntity,
    performingLegalEntityId: ours?.id || contract.performingLegalEntityId || "",
    customer: customer?.name || contract.customer,
    customerCompanyId: customer?.id || contract.customerCompanyId || "",
  };
}

export function buildCompanyDirectoryMigration(directory: CompanyDirectoryData, records: StoredRecord<ContractData>[], inferredIds?: ReadonlyMap<string, string>) {
  const usedIds = new Set(directory.companies.map((company) => company.id));
  const merged = mergeCompaniesFromContracts(directory, records, (name) => {
    const inferred = inferredIds?.get(normalizeCompanyName(name));
    const id = inferred && !usedIds.has(inferred) ? inferred : crypto.randomUUID();
    usedIds.add(id);
    return id;
  });
  const updates = records.map((record) => ({ record, payload: linkContractToDirectory(record.payload, merged.directory.companies) }))
    .filter(({ record, payload }) =>
      record.payload.performingLegalEntityId !== payload.performingLegalEntityId
      || record.payload.customerCompanyId !== payload.customerCompanyId
      || record.payload.performingLegalEntity !== payload.performingLegalEntity
      || record.payload.customer !== payload.customer
    )
    .map(({ record, payload }) => ({ id: record.id, expectedUpdatedAt: record.updatedAt, title: record.title?.trim() ? record.title : `${payload.number} — ${payload.customer}`, payload }));
  return { directory: merged.directory, directoryChanged: merged.changed, updates };
}

export function updateContractCompanyReference(contract: ContractData, previous: CompanyCard, next: CompanyCard, companies?: readonly CompanyCard[]): { contract: ContractData; changed: boolean } {
  const oldName = normalizeCompanyName(previous.name);
  const matches = (id: string, name: string) => id ? id === next.id
    : companies ? resolveCompanyReference("", name, companies).company?.id === previous.id
    : normalizeCompanyName(name) === oldName;
  const isPerformer = matches(contract.performingLegalEntityId, contract.performingLegalEntity);
  const isCustomer = matches(contract.customerCompanyId, contract.customer);
  // Editing only a company's documents must not rewrite every related contract.
  if ((!isPerformer || (contract.performingLegalEntityId === next.id && contract.performingLegalEntity === next.name))
    && (!isCustomer || (contract.customerCompanyId === next.id && contract.customer === next.name))) return { contract, changed: false };
  return {
    changed: true,
    contract: {
      ...contract,
      performingLegalEntity: isPerformer ? next.name : contract.performingLegalEntity,
      performingLegalEntityId: isPerformer ? next.id : contract.performingLegalEntityId,
      customer: isCustomer ? next.name : contract.customer,
      customerCompanyId: isCustomer ? next.id : contract.customerCompanyId,
    },
  };
}

export function companyNamesById(companies: readonly CompanyCard[]) {
  return new Map(companies.filter(item => !item.accessDenied).map(item => [item.id, item.name]));
}

export function companyRelationshipLabel(company: CompanyCard, companies: CompanyCard[] | ReadonlyMap<string, string>): string[] {
  if (!company.affiliations.length) return [];
  const byId = Array.isArray(companies) ? companyNamesById(companies) : companies;
  return company.affiliations
    .filter((item) => byId.has(item.targetCompanyId))
    .map((item) => `${item.type}: ${byId.get(item.targetCompanyId)}${item.note.trim() ? ` — ${item.note.trim()}` : ""}`);
}

export function validateCompany(company: CompanyCard, companies: CompanyCard[]): string[] {
  const errors: string[] = [];
  if (!company.name.trim()) errors.push("Укажите полное название компании.");
  if (company.scope !== "internal" && company.scope !== "external") errors.push("Укажите, относится компания к внутренней группе или к внешним.");
  const innFormat = validateCompanyInn(company, companies);
  if (innFormat.error) errors.push(innFormat.error);
  const previous = companies.find(item => item.id === company.id);
  for (const [index, person] of company.decisionMakers.entries()) {
    const saved = previous?.decisionMakers.find(item => item.id === person.id);
    const { error } = validateStaffEmail(person.email, saved?.email);
    if (error) errors.push(`ЛПР № ${index + 1}. ${error}`);
  }
  const companyInn = normalizeInn(company.inn);
  const sameRegistration = (item:CompanyCard) => !((company.legalType==="branch" || item.legalType==="branch") &&
    /^\d{9}$/.test(company.kpp) && /^\d{9}$/.test(item.kpp) && item.kpp!==company.kpp);
  const duplicate = companies.find((item) => item.id !== company.id && sameRegistration(item)
    && normalizeCompanyName(item.name) === normalizeCompanyName(company.name)
    && (!companyInn || !normalizeInn(item.inn) || companyInn === normalizeInn(item.inn)));
  if (duplicate) errors.push("Компания с таким названием уже есть в справочнике.");
  const inn = companyInn;
  if (inn && companies.some((item) => item.id !== company.id && sameRegistration(item) && normalizeInn(item.inn) === inn)) errors.push("Компания с таким ИНН уже есть в справочнике.");
  if (company.affiliations.some((item) => item.targetCompanyId === company.id)) errors.push("Компания не может быть связана сама с собой.");
  if (company.scope === "internal" && company.authorizedSigners.some((person) => !person.fullName.trim())) errors.push("Укажите ФИО каждого подписанта по доверенности.");
  if (company.scope === "internal" && company.authorizedSigners.some((person) => person.issuedAt && person.expiresAt && person.expiresAt < person.issuedAt)) errors.push("Срок доверенности не может заканчиваться раньше даты выдачи.");
  for (const document of company.documents ?? []) {
    if (!document.name.trim()) errors.push(`Укажите название для файла «${document.fileName}».`);
    if (document.issuedAt && document.expiresAt && document.expiresAt < document.issuedAt)
      errors.push(`В документе «${document.name.trim() || document.fileName}» окончание срока действия раньше даты выдачи.`);
  }
  const relations = new Set<string>();
  for (const relation of company.affiliations) {
    const key = `${relation.targetCompanyId}|${relation.type}`;
    if (relations.has(key)) errors.push("Одинаковая связь указана несколько раз.");
    relations.add(key);
  }
  const directory = companies.some((item) => item.id === company.id)
    ? companies.map((item) => item.id === company.id ? company : item)
    : [...companies, company];
  errors.push(...validateCompanyDirectory(directory));
  return [...new Set(errors)];
}

const structuralTypes = new Set<AffiliationType>(["Головная компания", "Дочерняя компания", "Филиал"]);

export function validateCompanyDirectory(companies: CompanyCard[]): string[] {
  const errors: string[] = [];
  const ids = new Set(companies.map((company) => company.id));
  const parentEdges = new Map<string, Set<string>>();
  const addParent = (child: string, parent: string) => {
    if (!parentEdges.has(child)) parentEdges.set(child, new Set());
    parentEdges.get(child)?.add(parent);
  };
  for (const company of companies) {
    const structuralTargets = new Map<string, AffiliationType>();
    for (const relation of company.affiliations) {
      if (!ids.has(relation.targetCompanyId)) errors.push(`В карточке «${company.name}» связь ведёт на отсутствующую компанию.`);
      if (!affiliationTypes.includes(relation.type as AffiliationType)) errors.push(`В карточке «${company.name}» указан неизвестный тип связи.`);
      if (relation.targetCompanyId === company.id) errors.push(`Компания «${company.name}» не может быть связана сама с собой.`);
      if (!ids.has(relation.targetCompanyId) || !structuralTypes.has(relation.type as AffiliationType)) continue;
      const previous = structuralTargets.get(relation.targetCompanyId);
      if (previous && previous !== relation.type) errors.push(`В карточке «${company.name}» противоречиво задана роль одной связанной компании.`);
      structuralTargets.set(relation.targetCompanyId, relation.type as AffiliationType);
      if (relation.type === "Головная компания") addParent(company.id, relation.targetCompanyId);
      if (relation.type === "Дочерняя компания" || relation.type === "Филиал") addParent(relation.targetCompanyId, company.id);
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const parent of parentEdges.get(id) || []) if (visit(parent)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (companies.some((company) => visit(company.id))) errors.push("Связи головных и дочерних компаний образуют цикл.");
  return [...new Set(errors)];
}
