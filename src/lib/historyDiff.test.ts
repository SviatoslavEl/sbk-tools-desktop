import { describe, expect, it } from "vitest";
import { historyChanges, historyDisplayValue } from "./historyDiff";
describe("history field comparison", () => {
  it("compares scalar fields without treating metadata as business changes", () => {
    expect(historyChanges({ id: "a", name: "До", updatedAt: "yesterday" }, { id: "a", name: "После", updatedAt: "now" })).toEqual([{ field: "Название", before: "До", after: "После" }]);
  });
  it("shows document changes, booleans and deleted values", () => {
    const changes = historyChanges({ documents: [{ fileName: "старый.pdf" }], archived: false, inn: "123" }, { documents: [{ fileName: "новый.pdf" }], archived: true });
    expect(changes).toContainEqual({ field: "Документы / № 1 / Имя файла", before: "старый.pdf", after: "новый.pdf" });
    expect(changes).toContainEqual({ field: "Архив", before: "Нет", after: "Да" });
    expect(changes).toContainEqual({ field: "ИНН", before: "123", after: "—" });
  });
  it("does not invent changes for equal payloads", () => expect(historyChanges({ name: "A" }, { name: "A" })).toEqual([]));
  it("distinguishes a same-name replacement without showing a storage path", () => {
    const snapshot = (id: string) => ({ documents: [{ fileName: "Устав.pdf", relativePath: `attachments/company/${id}-Устав.pdf` }] });
    const changes = historyChanges(snapshot(crypto.randomUUID()), snapshot(crypto.randomUUID()));
    expect(changes).toHaveLength(1);
    expect(historyDisplayValue(changes[0], "before")).toBe("Устав.pdf · прежнее вложение");
    expect(historyDisplayValue(changes[0], "after")).toBe("Устав.pdf · текущее вложение");
  });
  it("reports a changed file name only once", () => {
    const snapshot = (fileName: string) => ({ documents: [{ fileName, relativePath: `attachments/company/${crypto.randomUUID()}-${fileName}` }] });
    expect(historyChanges(snapshot("Устав.pdf"), snapshot("Устав с изменениями.pdf"))).toEqual([
      { field: "Документы / № 1 / Имя файла", before: "Устав.pdf", after: "Устав с изменениями.pdf" },
    ]);
  });
});
