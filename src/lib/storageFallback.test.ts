import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importContractsWithCompanyDirectoryAtomic, importRecordsAtomic, listRecords,
  readContractWorkspace, saveDraft, saveRecord } from "./storage";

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
