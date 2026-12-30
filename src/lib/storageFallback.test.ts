import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveContractWithCompanyDirectoryAtomic, updateContractsAndCompanyDirectoryAtomic, importContractsWithCompanyDirectoryAtomic, importRecordsAtomic, listRecords,
  archiveRecords, deleteRecord, deleteRecords, readContractWorkspace, saveDraft, saveRecord } from "./storage";

describe("Preview storage integrity", () => {
  const values = new Map<string,string>();
  const row = { id: "sample", title: "Тест", payload: { count: 1 } };
  const key = "sbk-tools:records:staff";
  beforeEach(() => {
    values.clear();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", {
      getItem: (id: string) => values.get(id) ?? null,
      setItem: (id: string, value: string) => values.set(id, value),
      removeItem: (id: string) => values.delete(id),
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it.each(["[", "{}", "[null]", '[{"id":""}]'])("protects the original invalid list %s", async raw => {
    values.set(key,raw);
    await expect(listRecords("staff")).rejects.toThrow("прочитать");
    await expect(saveRecord("staff",row.title,row.payload,row.id)).rejects.toThrow();
    expect(values.get(key)).toBe(raw);
  });
  it("rejects duplicate IDs in an import or a previous batch", async () => {
    await expect(importRecordsAtomic("staff",[row,row])).rejects.toThrow();
    await expect(importContractsWithCompanyDirectoryAtomic([row,row],{companies:[]})).rejects.toThrow();
    expect(values.size).toBe(0);
    await importRecordsAtomic("staff",[row]);
    await expect(importRecordsAtomic("staff",[row])).rejects.toThrow();
    expect(await listRecords("staff")).toHaveLength(1);
  });
  it("откатывает весь пакет при новом изменении второго договора после предпросмотра", async () => {
    const directory = { companies: [] };
    const rows = [row, {...row, id:"second"}];
    await importContractsWithCompanyDirectoryAtomic(rows, directory);
    const current = await listRecords("contract-experience");
    const before = new Map(values);
    const updated = rows.map((r,i) => ({...r,title:"Обновление", expectedUpdatedAt:current[i].updatedAt}));
    await expect(updateContractsAndCompanyDirectoryAtomic(
      [updated[0],{...updated[1],expectedUpdatedAt:"v1"}],directory
    )).rejects.toThrow("изменился");
    expect(values).toEqual(before);
    await expect(updateContractsAndCompanyDirectoryAtomic(updated,directory)).resolves.toBe(2);
  });
  it.each(["save","import"])("связывает прежние карточки вместе с новой записью или откатывает всё при отказе справочника (%s)", async mode => {
    const directory = { companies: [] };
    await importContractsWithCompanyDirectoryAtomic([row],directory);
    const [existing] = await listRecords("contract-experience");
    const before = new Map(values);
    const link = { ...row, expectedUpdatedAt:existing.updatedAt, payload:{count:2} };
    const next = { ...row, id:"new" };
    const apply = () => mode === "save"
      ? saveContractWithCompanyDirectoryAtomic(next.title, next.payload, directory, next.id, "", [link])
      : importContractsWithCompanyDirectoryAtomic([next],directory,[link]);
    const original = localStorage.setItem;
    let reject = true;
    const spy = vi.spyOn(localStorage, "setItem").mockImplementation((key,value) => {
      if (reject && key.endsWith(":company-directory-v1")) {
        reject = false;
        throw new Error("Сбой справочника");
      }
      original(key,value);
    });
    try {
      await expect(apply()).rejects.toThrow("Сбой справочника");
      expect(values).toEqual(before);
      await apply();
      const saved = await listRecords("contract-experience");
      expect(saved).toHaveLength(2);
      expect(saved.find(r => r.id===row.id)?.payload).toEqual({count:2});
      expect(saved.find(r => r.id===next.id)?.payload).toEqual({count:1});
    } finally { spy.mockRestore(); }
  });

  it("keeps revisions distinct at equal times or after the clock moves back", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T00:00:00Z"));
    const first = await saveRecord("staff",row.title,row.payload,row.id);
    const second = await saveRecord("staff","Следующая",row.payload,row.id,first.updatedAt);
    expect(second.updatedAt > first.updatedAt).toBe(true);
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const third = await saveRecord("staff","Последняя",row.payload,row.id,second.updatedAt);
    expect(third.updatedAt > second.updatedAt).toBe(true);
    await expect(saveRecord("staff","Старая",row.payload,row.id,first.updatedAt)).rejects.toThrow();
    expect((await listRecords("staff"))[0].title).toBe("Последняя");
  });
  it("rejects malformed replacement data before writing to either key", async () => {
    await expect(importContractsWithCompanyDirectoryAtomic([row],{companies:null})).rejects.toThrow("справочник");
    await expect(saveDraft("contract-experience",{revision:0,operations:[{id:"one"}],audit:[]},"payments-ledger-v1")).rejects.toThrow("журнал");
    expect(values.size).toBe(0);
  });
  it("keeps all contracts and proofs linked by current and earlier allocations on single or bulk purge", async () => {
    const module = "contract-experience";
    const ids = ["free", "source", "target", "proof", "prior"];
    for (const id of ids) {
      await saveRecord(module, id, { documents: [{ id: "document-" + id }] }, id);
    }
    await archiveRecords(module, ids);
    const allocation = (contractId: string) => [{ contractId, amount: 13000 }];
    const operation = { id: "op", allocations: allocation("target"), attachmentId: "document-proof",
      history: [{ allocations: allocation("source") }, { allocations: [] }] };
    const audit = [{ prior: [{ id: "op", allocations: allocation("prior") }] }];
    await saveDraft(module, { revision: 3, operations: [operation], audit }, "payments-ledger-v1");
    const before = new Map(values);
    for (const id of ids.slice(1)) {
      await expect(deleteRecord(module, id)).rejects.toThrow("журналом оплат");
      await expect(deleteRecords(module, ["free", id])).rejects.toThrow("журналом оплат");
      expect(values).toEqual(before);
    }
    await expect(deleteRecords(module, ["free"])).resolves.toBe(1);
    await expect(archiveRecords(module, ["source", "target"], false)).resolves.toBe(2);
  });
  it("refuses purge if the previous allocations cannot be verified", async () => {
    const module = "contract-experience";
    await saveRecord(module, "Договор", {}, "source");
    await archiveRecords(module, ["source"]);
    const operation = { id: "op", allocations: [], history: [{ allocations: [{}] }] };
    values.set("sbk-tools:draft:contract-experience:payments-ledger-v1",
      JSON.stringify({ value: { revision: 1, operations: [operation], audit: [] } }));
    const before = new Map(values);
    await expect(deleteRecord(module, "source")).rejects.toThrow("журнал");
    expect(values).toEqual(before);
  });
  for (const draft of ["company-directory-v1","payments-ledger-v1"]) {
    it.each(["{","", "null", '{"value":{}}'])("preserves unreadable "+draft+" %s",async raw => {
      const storageKey="sbk-tools:draft:contract-experience:"+draft;
      values.set(storageKey,raw);
      await expect(readContractWorkspace()).rejects.toThrow();
      await expect(saveDraft("contract-experience",{companies:[]},draft)).rejects.toThrow();
      expect(values.get(storageKey)).toBe(raw);
    });
  }
});
