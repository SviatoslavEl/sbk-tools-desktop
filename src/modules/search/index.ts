import { bindSources } from "./attachments";
import { searchDictionaryVersion, compileTerms, prepareTerms, type Prepared } from "./terms";
import { isProfessionalCertificate } from "../staff/selection";
import { listRecords, readDraft, type ModuleId, type StoredRecord } from "../../lib/storage";
import { visibleRegistration, buildCompanyDirectoryMigration, emptyCompanyDirectory, normalizeCompanyName, type CompanyDirectoryData } from "../contracts/companies";
import type { ContractData } from "../contracts/types";
import { currentStaffDocuments, type StaffData } from "../staff/types";
import type { RegistryField } from "./registryQuery";

export type SearchTool = "procurement" | "calculator" | "contracts" | "staff" | "counterparties" | "proposals";
interface IndexedCertificate { text: string; issued: string; expires: string; unlimited: boolean; }
export interface SearchEntry {
  restricted?: boolean; id: string; tool: SearchTool; title: string; archived: boolean; fields: string[]; updatedAt: string;
  certificates?: IndexedCertificate[];
  contractNumber?: string;
  inn?: string;
}
export interface SearchHit extends SearchEntry {
  snippet: string; score: number; kind?: "exact"|"adjacent"; matchReason?:string; documentText?:string;
}
type IndexedFields={ version:number; all:Prepared; parts:Prepared[] };
const prepared = new WeakMap<SearchEntry,IndexedFields>();
function prepare(entry:SearchEntry) {
  let index=prepared.get(entry);
  if (index?.version !== searchDictionaryVersion) {
    // Normalize each field separately, avoiding a phrase made from unrelated fields.
    const parts=[entry.title,...entry.fields].map(prepareTerms);
    index={version:searchDictionaryVersion,all:{tokens:parts.flatMap(p=>p.tokens), clean:parts.map(p=>p.clean).join(" "),service:parts.find(p=>p.service)?.service},parts};
    prepared.set(entry,index);
  }
  return index;
}
export const searchLabels: Record<SearchTool, string> = { procurement: "Закупки", calculator: "Расчёты", contracts: "Договоры", staff: "Кадры", counterparties: "Контрагенты", proposals: "Коммерческие предложения" };
const modules: Array<[ModuleId, SearchTool]> = [["procurement", "procurement"], ["calculator", "calculator"], ["contract-experience", "contracts"], ["staff", "staff"], ["commercial-proposals", "proposals"]];
const excluded = /^(id|.*Id|.*Ids|renewalOf|sha256|.*Path|.*Password|password|.*Verifier|verifier|salt|token|.*Token|signature|dataUrl|base64|mimeType|schemaVersion|snapshot|sourceSnapshot)$/i;
export const normalizeSearch = (text: string) => text.normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/ё/g, "е").replace(/\s+/g, " ").trim();
/** Only business modules enter this index. Credentials/settings/drafts and file bytes never do. */
export function searchableFields(value: unknown, depth = 0): string[] {
  if (depth > 12 || value == null) return [];
  if (typeof value === "string") return value.trim() && !value.startsWith("data:") ? [value] : [];
  if (typeof value === "number") return Number.isFinite(value) ? [String(value)] : [];
  if (Array.isArray(value)) return value.flatMap((item) => searchableFields(item, depth + 1));
  if (typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => excluded.test(key) ? [] : searchableFields(item, depth + 1));
}
function contractRestricted(contract?: Partial<ContractData>) {
  return contract?.disclosureAllowed !== true || contract.discloseCustomer !== true || contract.discloseAmount !== true
    || contract.discloseNumber !== true || contract.discloseSubject !== true;
}

function indexCertificates(staff?: Partial<StaffData>): IndexedCertificate[] {
  if (!Array.isArray(staff?.documents)) return [];
  return staff.documents.filter((doc) => doc && isProfessionalCertificate(doc)).map((doc) => ({
    text: [...new Set([doc.name, doc.type, doc.seriesNumber, doc.issuer].filter(Boolean))].join(" · "),
    issued: doc.issuedDate || "", expires: doc.expiresDate || "", unlimited: doc.unlimited === true,
  })).filter((cert) => cert.text.trim());
}

export function recordEntry(record: StoredRecord, tool: SearchTool): SearchEntry {
  // Use one view for text, certificate filters and OCR targets. Read disclosure
  // flags from the complete history below, even if a document was replaced.
  const staff = tool === "staff" ? record.payload as Partial<StaffData> | undefined : undefined;
  const indexedStaff = staff && Array.isArray(staff.documents)
    ? { ...staff, documents: currentStaffDocuments(staff.documents.filter(Boolean)) }
    : staff;
  const source = indexedStaff ?? record.payload;
  const payload = source as { documentVersions?: Array<{
    fileName?: string; extractedText?: string; fragments?: Array<{ text: string; locator?: string; page?: number }>;
  }> } | undefined;
  const documents = tool === "procurement" && Array.isArray(payload?.documentVersions) ? payload.documentVersions : [];
  const fragments: string[] = [];
  // Index document text with its origin only. A second unlabelled copy would
  // be treated as an ordinary business field eligible for chat insertion.
  const metadata = documents.map(({ fileName, extractedText, fragments: parts, ...rest }) => {
    const name = fileName || "Документ";
    for (const fragment of parts ?? []) {
      const location = fragment.locator || (fragment.page ? `стр. ${fragment.page}` : "извлечённый текст");
      fragments.push(`[${name} · ${location}] ${fragment.text}`);
    }
    if (extractedText?.trim()) fragments.push(`[${name} · извлечённый текст] ${extractedText}`);
    return { ...rest, fileName };
  });
  const fields = searchableFields(documents.length ? { ...payload, documentVersions: metadata } : source);
  // The text shown locally may contain fields that are not cleared for
  // disclosure. Keep search available while disabling insertion in AI drafts.
  const privacy = record.payload as Partial<ContractData> | undefined;
  const restricted = tool === "staff" ? privacy?.disclosureAllowed !== true || (Array.isArray(staff?.documents) && staff.documents.some(doc => doc?.disclosureBlocked === true)) : tool === "contracts" && contractRestricted(privacy);
  return bindSources({
    restricted, id: record.id, tool, title: record.title || "Без названия", archived: record.archived,
    updatedAt: record.updatedAt, fields: [...fragments, ...fields],
    certificates: tool === "staff" ? indexCertificates(indexedStaff) : undefined,
    contractNumber: tool === "contracts" ? privacy?.number : undefined,
    inn: tool === "counterparties" ? (record.payload as { inn?: string })?.inn : undefined,
  }, source);
}

const contractKey = (text: string) => normalizeSearch(String(text).replace(/^\s*[№#]/u, "")).replace(/\s+/gu, "").replace(/[‐‑–—]/gu, "-");
const dateLabel = (iso: string) => iso.split("-").reverse().join(".");
const knownDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString().slice(0, 10) === value;

function certificateSnippet(certificates: IndexedCertificate[], terms: string[], validOnly: boolean, today: string) {
  for (const cert of certificates) {
    const expired = knownDate(cert.expires) && cert.expires < today;
    const pending = knownDate(cert.issued) && cert.issued > today;
    if (validOnly && (pending || (!!cert.issued && !knownDate(cert.issued))
      || (!cert.unlimited && (expired || !knownDate(cert.expires))))) continue;
    const text = normalizeSearch(cert.text);
    // Keep an acronym such as CISA distinct from CISAX and match all terms on one document.
    const tokens = text.split(/[^\p{L}\d]+/u);
    if (!terms.every((term) => /^[a-z\d]+$/u.test(term) ? tokens.includes(term) : text.includes(term))) continue;
    const validity = pending ? "с " + dateLabel(cert.issued) : cert.unlimited ? "бессрочно"
      : !knownDate(cert.expires) ? "срок не указан" : (expired ? "срок истёк " : "до ") + dateLabel(cert.expires);
    const parts = cert.text.split(" · ").filter(part => !/^сертификат$/iu.test(part.trim()));
    return ["Сертификат", ...parts, validity].join(" · ");
  }
}

export function searchEntries(entries: SearchEntry[], query: string, tool: SearchTool | "all" = "all", includeArchived = false,
  fieldFilter: RegistryField = "all", today = new Date().toLocaleDateString("sv-SE")): SearchHit[] {
  const normalizedQuery = normalizeSearch(query);
  const terms = normalizedQuery.split(" ").filter(Boolean);
  const certificate = fieldFilter === "certificate" || fieldFilter === "active-certificate";
  if (!terms.length && !certificate) return [];
  const inn = normalizedQuery.replace(/\s+/gu, "");
  const number = contractKey(query);
  const match=compileTerms(query);
  return entries.flatMap((entry): SearchHit[] => {
    if ((!includeArchived && entry.archived) || (tool !== "all" && entry.tool !== tool)) return [];
    if (fieldFilter !== "all") {
      let snippet: string | undefined;
      if (fieldFilter === "inn" && entry.tool === "counterparties" && /^\d{10}(?:\d{2})?$/u.test(inn)
        && String(entry.inn ?? "").replace(/\s+/gu, "") === inn) snippet = "ИНН " + inn;
      if (fieldFilter === "contract-number" && number && entry.tool === "contracts" && entry.contractNumber
        && contractKey(entry.contractNumber) === number) snippet = "Договор № " + String(entry.contractNumber).replace(/^\s*[№#]\s*/u, "");
      if (certificate && entry.tool === "staff") {
        snippet = certificateSnippet(entry.certificates || [], terms, fieldFilter === "active-certificate", today);
      }
      return snippet ? [{ ...entry, snippet, score: 100 }] : [];
    }
    const indexed=prepare(entry);
    const result=match(indexed.all);
    if(result.kind==="none")return [];
    const title = normalizeSearch(entry.title);
    const fields=[entry.title,...entry.fields];
    let best=-1, fieldIndex=0;
    for(let i=0;i<indexed.parts.length;i++){
      const part=match(indexed.parts[i]);
      const rank=part.kind===result.kind ? 100 : part.matched.length;
      if(rank>best) { fieldIndex=i;best=rank; }
      if(rank===100)break;
    }
    const field=fields[fieldIndex];
    const literal=normalizeSearch(field);
    const pos=terms.map(t=>literal.indexOf(t)).filter(p=>p>=0);
    if(!pos.length && field.length>200) {
      for(let p=0;p<field.length;p+=120)if(match(prepareTerms(field.slice(p,p+220))).kind===result.kind){pos.push(p+65); break;}
    }
    const position=pos.length?Math.min(...pos):0;
    const start = Math.max(0, position - 65);
    const source = start > 0 && field.startsWith("[") ? field.slice(0, field.indexOf("]") + 1) + " " : "";
    const end = start + Math.max(150, 230 - source.length);
    const snippet = `${source}${start ? "…" : ""}${field.slice(start, end)}${field.length > end ? "…" : ""}`;
    const score = (title === normalizedQuery ? 100 : 0) + terms.filter((term) => title.includes(term)).length * 10;
    const fromDocument=field.startsWith("[")&&field.includes("] ");
    return [{...entry,snippet,score,kind:result.kind,matchReason:result.reason,
      documentText:fromDocument?field:undefined,restricted:entry.restricted||fromDocument}];
  }).sort((a, b) => Number(a.kind==="adjacent")-Number(b.kind==="adjacent") || b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title, "ru"));
}
/** Only the visible excerpt can be copied to the draft. Never pass the complete index entry or hidden metadata. */
export function chatExcerpt(hit: SearchHit): string | undefined {
  if (hit.archived || hit.kind==="adjacent" || hit.restricted || ((hit.tool === "staff" || hit.tool === "contracts") && hit.restricted !== false)) return;
  return [searchLabels[hit.tool] + " · " + hit.title, hit.snippet === hit.title ? "" : hit.snippet].filter(Boolean).join("\n");
}

export async function loadSearchIndex(scope: SearchTool | "all" = "all"): Promise<{ entries: SearchEntry[]; errors: string[] }> {
  const withDirectory = scope === "all" || scope === "counterparties";
  const selected = modules.filter(([, tool]) => scope === "all" || tool === scope || (withDirectory && tool === "contracts"));
  const results = await Promise.allSettled(selected.map(([module]) => listRecords(module, true)));
  const entries: SearchEntry[] = [];
  const errors: string[] = [];
  results.forEach((result, index) => {
    const [, tool] = selected[index];
    if (result.status === "rejected") errors.push(searchLabels[tool] + ": " + String(result.reason));
    else if (tool === scope || scope === "all") entries.push(...result.value.filter((record) =>
      tool !== "proposals" || (record.payload as {kind?:string})?.kind !== "template").map((record) => recordEntry(record, tool)));
  });
  if (!withDirectory) return { entries, errors };
  try {
    const stored = await readDraft<CompanyDirectoryData>("contract-experience", "company-directory-v1");
    const contractResult = results[selected.findIndex(([, tool]) => tool === "contracts")];
    const contracts = contractResult.status === "fulfilled" ? contractResult.value as StoredRecord<ContractData>[] : [];
    const { directory } = buildCompanyDirectoryMigration(stored || emptyCompanyDirectory(), contracts);
    // Imported directory entries can include names and contacts copied from restricted contracts.
    const restrictedCompanies = new Set<string>();
    for (const { payload } of contracts) {
      if (!contractRestricted(payload)) continue;
      for (const key of [payload.customerCompanyId, payload.performingLegalEntityId, normalizeCompanyName(payload.customer), normalizeCompanyName(payload.performingLegalEntity)]) {
        if (key) restrictedCompanies.add(key);
      }
    }
    entries.push(...directory.companies.filter(company=>!company.accessDenied).map(c=>({...c,...visibleRegistration(c)})).map((company) => bindSources({
      id: company.id, tool: "counterparties" as const, title: company.name, inn: company.inn,
      archived: company.archived, fields: searchableFields(company), updatedAt: company.updatedAt,
      restricted: !!company.exportForbidden || !!company.restrictedFields?.length || company.source === "contracts" && (contractResult.status === "rejected"
        || restrictedCompanies.has(company.id) || restrictedCompanies.has(normalizeCompanyName(company.name))),
    },company)));
  } catch (error) { errors.push(`Контрагенты: ${String(error)}`); }
  return { entries, errors };
}
