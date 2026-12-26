import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getWorkspaceInfo, listRecords, readContractWorkspace, readDraft, saveDraft } from "../../lib/storage";
import { invoke } from "../../lib/networkDiagnostics";
import { emptyContract, emptyContractDocument } from "../contracts/types";
import { inspectQuality, storeQualityDecision } from "./qualityService";

vi.mock("../../lib/storage", () => ({
  getWorkspaceInfo: vi.fn(),
  listRecords: vi.fn(),
  readContractWorkspace: vi.fn(),
  readDraft: vi.fn(),
  saveDraft: vi.fn(),
}));
vi.mock("../../lib/networkDiagnostics", () => ({ invoke: vi.fn(), networkAccessIsPaused: () => false }));

const root = "/test";
const access = {
  root,
  editor: true,
  writable: true,
  configured: true,
  portable: false,
  accessMessage: "",
  accessControlled: false,
  schemaVersion: 3,
  freeSpaceBytes: 1234,
  editorBusy: true,
};
let abort: AbortController;
const read = () => inspectQuality(root, abort.signal, vi.fn());
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  abort = new AbortController();
  vi.mocked(getWorkspaceInfo).mockResolvedValue(access);
  vi.mocked(listRecords).mockResolvedValue([]);
  vi.mocked(readDraft).mockResolvedValue(null);
  const payload = emptyContract();
  payload.documents = Array.from({ length: 51 }, (_, index) => ({
    ...emptyContractDocument(),
    relativePath: "attachments/contract-experience/qa/" + index + ".txt",
  }));
  vi.mocked(readContractWorkspace).mockResolvedValue({
    directory: null,
    records: [{ id: "id", payload, title: "QA", archived: false, updatedAt: "2025-01-03", createdAt: "2025-01-01" }],
  });
  vi.mocked(invoke).mockImplementation(async (_command, args) => (args?.paths as string[]).map(() => 42));
});
afterEach(() => vi.unstubAllGlobals());

describe("quality review service", () => {
  it("only reads on manual inspection, batches metadata and observes cancellation between requests", async () => {
    const report = await read();
    expect(report.paths).toBe(51);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(saveDraft).not.toHaveBeenCalled();
    vi.mocked(invoke).mockImplementationOnce(async () => {
      abort.abort();
      return Array(48).fill(42);
    });
    await expect(read()).rejects.toThrow("отменена");
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it("refuses viewer writes, protects drafts on a changed source, and saves only decisions", async () => {
    const report = await read();
    const issue = report.findings[0];
    const decide = () =>
      storeQualityDecision(root, {}, issue, { kind: "rejected", reason: "Другой этап" }, abort.signal, vi.fn());
    vi.mocked(getWorkspaceInfo).mockResolvedValueOnce({ ...access, editor: false });
    await expect(decide()).rejects.toThrow("редактор");
    vi.mocked(readContractWorkspace).mockResolvedValueOnce({ records: [], directory: null });
    expect((await decide()).conflict).toBe(true);
    expect(saveDraft).not.toHaveBeenCalled();
    const result = await decide();
    expect(result.conflict).toBe(false);
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith("settings", result.report.ledger, "quality-decisions-v1");
    expect(JSON.stringify(result.report.ledger)).not.toContain("attachments/");
  });
});

it("stops a write if the editor or root changes during the final verification", async () => {
  const item = (await read()).findings[0];
  for (const finalAccess of [{ ...access, editor: false }, { ...access, root: "/different" }]) {
    vi.mocked(getWorkspaceInfo).mockResolvedValueOnce(access).mockResolvedValueOnce(access).mockResolvedValueOnce(finalAccess);
    await expect(storeQualityDecision(root, {}, item, { kind: "confirmed" }, abort.signal, vi.fn()))
      .rejects.toThrow("Доступ к редактированию изменился");
  }
  expect(saveDraft).not.toHaveBeenCalled();
});

it("checks a concurrent decision independently of field order and keeps unrelated decisions", async () => {
  const item = (await read()).findings[0];
  const baseline = { [item.id]: { kind: "rejected" as const, reason: "Акт", version: item.version, at: "2025-01-02" } };
  const approve = () => storeQualityDecision(root, baseline, item, { kind: "confirmed" }, abort.signal, vi.fn());
  vi.mocked(readDraft).mockResolvedValueOnce({ [item.id]: { ...baseline[item.id], reason: "Смета" } });
  expect((await approve()).conflict).toBe(true);
  expect(saveDraft).not.toHaveBeenCalled();
  const other = { kind: "confirmed", version: "старый", at: "2025-01-01" };
  vi.mocked(readDraft).mockResolvedValueOnce({
    other, [item.id]: { at: "2025-01-02", version: item.version, reason: "Акт", kind: "rejected" },
  });
  const result = await approve();
  expect(result.conflict).toBe(false);
  expect(result.report.ledger.other).toEqual(other);
  expect(saveDraft).toHaveBeenCalledOnce();
});

it("does not mistake broken input or missing file metadata for an empty report", async () => {
  vi.mocked(readDraft).mockResolvedValueOnce([]);
  await expect(read()).rejects.toThrow("Не удалось прочитать решения");
  vi.mocked(invoke).mockResolvedValueOnce([42]);
  await expect(read()).rejects.toThrow("неполный ответ");
  vi.mocked(getWorkspaceInfo).mockResolvedValueOnce({ ...access, root: "/other" });
  await expect(read()).rejects.toThrow("Рабочая папка изменилась");
  const report = await read();
  expect(report.paths).toBe(51);
  expect(saveDraft).not.toHaveBeenCalled();
});
