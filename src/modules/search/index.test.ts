import { targets } from "./attachments";
import { describe, expect, it, vi } from "vitest";
import { chatExcerpt, recordEntry, searchableFields, searchEntries, type SearchEntry } from "./index";
vi.mock("../../lib/storage", () => ({ listRecords: vi.fn(), readDraft: vi.fn() }));
const entry = (patch: Partial<SearchEntry> = {}): SearchEntry => ({ id: "1", title: "Договор №25", tool: "contracts", fields: ["ООО Ёлка", "ИНН 7712345678", "Сертификат Иванов"], archived: false, updatedAt: "2026-09-01", ...patch });
describe("local global search", () => {
  it("matches multiple words across business fields and normalizes ё", () => {
    expect(searchEntries([entry()], "елка ИВАНОВ")).toHaveLength(1);
    expect(searchEntries([entry()], "77123456")[0].snippet).toContain("7712345678");
    expect(searchEntries([entry()], "елка Сидоров")).toHaveLength(0);
  });
  it("filters archives and sections, ranks exact title first", () => {
    const all = [entry({ id: "archived", archived: true }), entry({ id: "staff", tool: "staff", title: "Иванов" }), entry()];
    expect(searchEntries(all, "Иванов").map((hit) => hit.id)).toEqual(["staff", "1"]);
    expect(searchEntries(all, "Иванов", "contracts", true)).toHaveLength(2);
    expect(searchEntries(all, " ")).toEqual([]);
  });
  it("does not index secrets, filesystem paths or attachment bytes", () => {
    const fields = searchableFields({ name: "КП", ownerPassword: "SECRET", verifier: "notKnown", relativePath: "C:/private/file.pdf", base64: "BYTES", dataUrl: "data:some", sourceSnapshot: {password: "SECRET2"}, documents: [{fileName:"certificate.pdf", sha256:"HASH"}] });
    expect(fields).toContain("certificate.pdf");
    for (const forbidden of ["SECRET", "C:/private/file.pdf", "BYTES", "data:some", "SECRET2", "HASH"]) expect(fields).not.toContain(forbidden);
  });
  it("makes excerpts from extracted document text rather than path", () => {
    const record = { id:"r", title:"Тендер", archived:false, createdAt:"", updatedAt:"", payload:{ documentVersions:[{fileName:"ТЗ.docx", extractedText:"a".repeat(500) + " уникальное требование заказчика " + "z".repeat(500)}] } };
    const hit = searchEntries([recordEntry(record, "procurement")], "требование")[0];
    expect(hit.snippet).toContain("требование заказчика"); expect(hit.snippet.length).toBeLessThan(240);
  });
});

describe("global search in chat", () => {
  it("searches restricted records locally but disallows insertion into a message", () => {
    const base = { id:"r", title:"Секрет", archived:false, createdAt:"", updatedAt:"" };
    const allowed = { disclosureAllowed: true, discloseCustomer: true, discloseAmount: true, discloseNumber: true, discloseSubject: true };
    expect(recordEntry({ ...base, payload: allowed }, "contracts").restricted).toBe(false);
    expect(recordEntry({ ...base, payload: { disclosureAllowed: true } }, "staff").restricted).toBe(false);
    const hidden = recordEntry({ ...base, payload: { ...allowed, discloseNumber: false } }, "contracts");
    expect(searchEntries([hidden], "Секрет")[0]).toMatchObject({ title: "Секрет", restricted: true });
    expect(recordEntry({ ...base, payload: {} }, "staff").restricted).toBe(true);
  });
});

describe("document and archive disclosure boundaries", () => {
  it.each([[null], [{ text: "Другое поле", page: 1 }]])("labels stored extracted text and keeps it local (%j)", (fragment) => {
    const record = recordEntry({ id: "p", title: "Тендер", archived: false, createdAt: "", updatedAt: "",
      payload: { documentVersions: [{ fileName: "ТЗ.pdf", extractedText: "Смета", fragments: fragment ? [fragment] : [] }] } }, "procurement");
    const [hit] = searchEntries([record], "Смета");
    expect(hit.documentText).toContain("ТЗ.pdf");
    expect(chatExcerpt(hit)).toBeUndefined();
  });

  it("does not offer archived records to chat", () => {
    const [hit] = searchEntries([entry({ archived: true, restricted: false })], "Ёлка", "all", true);
    expect(chatExcerpt(hit)).toBeUndefined();
  });
});

describe("staff certificate renewals", () => {
  const versions = [
    { id: "old", name: "OSCP", category: "certificate", seriesNumber: "Прежний", expiresDate: "2029-01-03", fileName: "old.pdf", disclosureBlocked: true },
    { id: "new", renewalOf: "old", name: "OSCP", category: "certificate", seriesNumber: "Нынешний", expiresDate: "2026-03-04", fileName: "new.pdf" },
  ];
  const staff = recordEntry({ id: "s", title: "Тест", archived: false, createdAt: "", updatedAt: "",
    payload: { documents: versions, disclosureAllowed: true } }, "staff");
  it("uses only the latest expiry even when the previous term was longer", () => {
    const find = (day: string) => searchEntries([staff], "OSCP", "staff", false, "active-certificate", day);
    expect(find("2026-03-04")[0].snippet).toContain("04.03.2026");
    expect(find("2026-03-05")).toEqual([]);
    expect(searchEntries([staff], "Прежний", "staff", false, "certificate")).toEqual([]);
  });
  it("omits superseded text and files while retaining disclosure restrictions and history", () => {
    expect(searchEntries([staff], "Прежний")).toEqual([]);
    expect(searchEntries([staff], "2029-01-03")).toEqual([]);
    expect(staff.fields).not.toContain("old");
    expect(searchEntries([staff], "Нынешний")).toHaveLength(1);
    expect(targets([staff], false).map(item => item.ref.fileName)).toEqual(["new.pdf"]);
    expect(staff.restricted).toBe(true);
    expect(versions).toHaveLength(2);
  });
});
