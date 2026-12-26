import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { historyChanges } from "../../lib/historyDiff";
import { searchableFields } from "../search";
import { CompanyEditor } from "./CompanyDirectory";
import { CompanyReadCard } from "./RegistryReadCard";
import {
  companyAttachmentsChanged, companyDocumentFields, companyDocumentTypes, emptyCompany, mergeCompaniesFromContracts,
  normalizeCompanyDirectory, updateContractCompanyReference, validateCompany, companyRelationshipLabel, restorableCompany,
  type CompanyCard, type CompanyDocument,
} from "./companies";
import { emptyContract } from "./types";

const file: CompanyDocument = {
  id: "doc1", type: "Лицензия", name: "Лицензия на работы", number: "Л-008", issuedAt: "2026-03-05", expiresAt: "", notes: "Сведения о лицензии",
  relativePath: "attachments/contract-experience/test/1-license.pdf", fileName: "license.pdf", sha256: "key", mimeType: "application/pdf", sizeBytes: 123,
};
const company: CompanyCard = { ...emptyCompany("2026", "id1"), name: "Компания", documents: [file] };

describe("company attachments", () => {
  it("does not offer or expose an inaccessible affiliation in either mode", () => {
    const hidden = { ...emptyCompany(), name: "Скрытый контрагент", accessDenied: true };
    const source: CompanyCard = { ...company, affiliations: [{ id: "link", type: "Филиал", targetCompanyId: hidden.id, note: "" }] };
    const props = { company: source, companies: [source, hidden], onClose: vi.fn() };
    expect(companyRelationshipLabel(source, props.companies)).toEqual([]);
    for (const readOnly of [true, false]) {
      const html = renderToStaticMarkup(<CompanyEditor {...props} readOnly={readOnly} onSave={vi.fn()} />);
      expect(html).not.toContain(hidden.name);
      expect(html).toContain("Карточка недоступна");
      if (!readOnly) expect(html).toMatch(/<button[^>]*disabled[^>]*>Добавить связь/);
    }
  });

  it("excludes hidden identifiers, including older names, from history comparisons and keeps permitted edits", () => {
    const previous = { ...company, inn: "0123456789", notes: "Старая заметка", nameHistory: [{ name: "Первое", inn: "9999999999" }] };
    const current = { ...company, inn: "1234567890", notes: "Заметка", restrictedFields: ["inn"] };
    const changes = historyChanges(restorableCompany(previous, current), current);
    expect(changes).toEqual([{ field: "Примечание", before: previous.notes, after: current.notes }]);
    expect(historyChanges(restorableCompany({ ...previous, accessDenied: true }, current), current)).toEqual([]);
    expect(previous.inn).toBe("0123456789");
  });
  it.each(["external", "internal"] as const)("offers all file types in the %s editor, keeps documents collapsed and accessible in viewing mode", (scope) => {
    const current = { ...company, scope };
    const props = { company: current, companies: [current], onClose: vi.fn() };
    const html = renderToStaticMarkup(<CompanyEditor {...props} onSave={vi.fn()} />);
    for (const type of companyDocumentTypes) expect(html).toContain(`<option>${type}</option>`);
    expect(html).toContain("Добавить файлы");
    expect(html).toContain("Раскрыть: Лицензия на работы");
    expect(html).toContain("Заменить файл");
    const hidden = {...current,inn:"0000000012",restrictedFields:["inn"]};
    expect(renderToStaticMarkup(<CompanyReadCard {...props} company={hidden} />)).not.toContain("0000000012");
    const viewer = renderToStaticMarkup(<CompanyReadCard {...props} />);
    for (const value of [file.name, file.type, file.number, file.notes, "Открыть license.pdf"]) expect(viewer).toContain(value);
    expect(viewer).not.toMatch(/Добавить файлы|Заменить файл|Убрать из карточки|<input/);
  });
  it("preserves old cards, signer files and all documents while merging duplicates", () => {
    const legacy = { ...emptyCompany("2026", "legacy"), name: "Контакт" };
    const signer = { id: "s", fullName: "Мария", position: "", powerOfAttorneyNumber: "123", issuedAt: "", expiresAt: "", notes: "", document: { ...file, relativePath: "attachments/contract-experience/company-directory-v1/power.pdf" } };
    const other = { ...company, id: "other", authorizedSigners: [signer], documents: [file, { ...file, relativePath: "attachments/contract-experience/test/second.pdf" }] };
    const normalized = normalizeCompanyDirectory({ schemaVersion: 1, companies: [legacy, {...company,inn:"0000000012"}, {...other,inn:"0000000012"}] }, "merge-legacy-by-inn");
    expect(normalized.companies[0]).not.toHaveProperty("documents");
    const merged = normalized.companies[1];
    expect(merged.documents?.map((row) => row.relativePath)).toEqual([file.relativePath, other.documents[1].relativePath]);
    expect(new Set(merged.documents?.map((row) => row.id)).size).toBe(2);
    expect(merged.authorizedSigners[0].document.relativePath).toBe(signer.document.relativePath);
    expect(company.documents).toHaveLength(1);
    expect(mergeCompaniesFromContracts(normalized, [])).toEqual({ changed: false, directory: normalized });
  });
  it("does not rewrite unrelated contract history and indexes visible document metadata only", () => {
    const contract = { ...emptyContract(), customerCompanyId: company.id, customer: company.name };
    const before = { ...company, documents: [] };
    expect(updateContractCompanyReference(contract, before, company)).toEqual({ contract, changed: false });
    expect(historyChanges(before, company)).toContainEqual({ field: "Документы / № 1 / Вид", before: "—", after: "Лицензия" });
    for (const fields of [companyDocumentFields(company), searchableFields(company)]) {
      expect(fields).toEqual(expect.arrayContaining([file.name, file.type, file.number, file.fileName, file.notes]));
      expect(fields).not.toContain(file.relativePath);
      expect(fields).not.toContain(file.sha256);
    }
  });
  it("merges both signer lists and file links even when legacy row IDs collide", () => {
    const signer = { id: "s", fullName: "Ольга", position: "", powerOfAttorneyNumber: "1", issuedAt: "", expiresAt: "", notes: "", document: { relativePath: "attachments/old.pdf" } };
    const first = { ...company, authorizedSigners: [signer] };
    const second = { ...company, id: "second", authorizedSigners: [signer, { ...signer, document: { relativePath: "attachments/new.pdf" } }], documents: [{ ...file, relativePath: "attachments/new-law.pdf" }] };
    const normalize = () => normalizeCompanyDirectory({ schemaVersion: 1, companies: [{...first,inn:"0000000012"}, {...second,inn:"0000000012"}] }, "merge-legacy-by-inn").companies[0];
    const merged = normalize();
    expect(merged.authorizedSigners.map((item) => item.document.relativePath)).toEqual(["attachments/old.pdf", "attachments/new.pdf"]);
    expect(new Set(merged.authorizedSigners.map((item) => item.id)).size).toBe(2);
    expect(companyAttachmentsChanged(merged, normalize())).toBe(false);
    expect(first.authorizedSigners).toHaveLength(1);
  });
  it("validates names and date order while allowing documents with no expiry", () => {
    expect(validateCompany(company, [company])).toEqual([]);
    const broken = { ...company, documents: [{ ...file, name: "  ", expiresAt: "2026-03-04" }] };
    const errors = validateCompany(broken, [company]);
    expect(errors).toHaveLength(2);
    expect(errors.every((error) => error.includes(file.fileName))).toBe(true);
  });
});
