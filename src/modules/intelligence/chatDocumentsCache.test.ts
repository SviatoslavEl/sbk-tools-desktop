import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";
import {
  ChangedChatFile, ChatDocumentCache, readChatDocuments, referenceFor, type ChatDocument,
} from "./chatDocuments";

vi.mock("../../lib/networkDiagnostics", () => ({ invoke: vi.fn(), networkAccessIsPaused: vi.fn() }));

const scanner = vi.mocked(invoke);
const paused = vi.mocked(networkAccessIsPaused);
const active = () => true;
const original: ChatDocument = {
  inputPath: "/synthetic/ТЗ.pdf", fileName: "ТЗ.pdf", sha256: "a".repeat(64),
  extractedText: "Срок 30 дней.", warnings: ["Проверьте таблицу"], fragments: [],
};
const revised: ChatDocument = { ...original, sha256: "b".repeat(64), extractedText: "Срок 60 дней." };
const stored = referenceFor(original);
const unchanged = { unchanged: true, sha256: original.sha256 };

beforeEach(() => {
  scanner.mockReset();
  paused.mockReset().mockReturnValue(false);
});

describe("chat attachment cache and version checks", () => {
  it("does not start a worker when cancelled before or during a progress callback", async () => {
    const controller = new AbortController();
    const options = { signal: controller.signal, progress: () => controller.abort() };
    await expect(readChatDocuments([stored], active, options)).rejects.toThrow("остановлено");
    await expect(readChatDocuments([stored], active, options)).rejects.toThrow("остановлено");
    expect(scanner).not.toHaveBeenCalled();
  });

  it("extracts on first read and rechecks the digest on every hit before reusing text and warnings", async () => {
    const cache = new ChatDocumentCache();
    scanner.mockResolvedValueOnce(original).mockResolvedValueOnce(unchanged).mockResolvedValueOnce(unchanged);
    const [first] = await readChatDocuments([stored.path], active, { cache });
    expect(scanner.mock.calls[0][1]?.config).toEqual({ protocolVersion: 2, inputPath: stored.path });
    expect(cache.get(stored.path)).toEqual(original);
    const progress = vi.fn();
    const [hit] = await readChatDocuments([stored], active, { cache, progress });
    expect(hit).toEqual(first);
    expect(referenceFor(hit)).toEqual(stored);
    expect(progress).toHaveBeenCalledExactlyOnceWith(1, 1);
    await readChatDocuments([stored.path], active, { cache });
    expect(scanner).toHaveBeenCalledTimes(3);
    for (const [command, args] of scanner.mock.calls.slice(1)) {
      expect(command).toBe("scanner_run");
      expect(args).toMatchObject({
        operation: "extract", config: { inputPath: stored.path, knownSha256: stored.sha256 },
      });
    }
  });

  it("rejects replaced bytes for a pinned attachment, allows explicit reattachment and protects the older chat", async () => {
    const cache = new ChatDocumentCache();
    scanner.mockResolvedValueOnce(original).mockResolvedValueOnce(revised).mockResolvedValueOnce(revised)
      .mockResolvedValueOnce({ unchanged: true, sha256: revised.sha256 });
    await readChatDocuments([stored.path], active, { cache });
    await expect(readChatDocuments([stored], active, { cache })).rejects.toMatchObject({
      constructor: ChangedChatFile, file: stored,
    });
    const [fresh] = await readChatDocuments([stored.path], active, { cache });
    expect(fresh.extractedText).toBe(revised.extractedText);
    expect(cache.get(stored.path)).toEqual(revised);
    await expect(readChatDocuments([stored], active, { cache })).rejects.toBeInstanceOf(ChangedChatFile);
    expect(scanner.mock.calls[3][1]?.config).toMatchObject({ knownSha256: revised.sha256 });
  });

  it("never substitutes a cached copy for a missing file", async () => {
    const cache = new ChatDocumentCache();
    cache.put(original);
    scanner.mockRejectedValueOnce(new Error("Файл отсутствует"));
    await expect(readChatDocuments([stored], active, { cache })).rejects.toThrow(/ТЗ\.pdf.*Файл отсутствует/u);
    expect(scanner.mock.calls[0][1]?.config).toMatchObject({ knownSha256: stored.sha256 });
  });

  it("fails closed on an inconsistent unchanged response or a miss with the same filename elsewhere", async () => {
    const cache = new ChatDocumentCache();
    cache.put(original);
    scanner.mockResolvedValueOnce({ unchanged: true, sha256: revised.sha256 }).mockResolvedValue(unchanged);
    await expect(readChatDocuments([stored], active, { cache })).rejects.toThrow("Не удалось сверить файл");
    const other = "/synthetic/other/ТЗ.pdf";
    await expect(readChatDocuments([other], active, { cache })).rejects.toThrow("Не удалось сверить файл");
    expect(scanner.mock.calls[1][1]?.config).not.toHaveProperty("knownSha256");
    await expect(readChatDocuments([stored], active, { cache: new ChatDocumentCache() })).rejects.toThrow("Не удалось сверить файл");
  });

  it("keeps the total text limit and progress order across a cached hit and new extracts", async () => {
    const cache = new ChatDocumentCache();
    const large = { ...original, extractedText: "x".repeat(1_500_000) };
    cache.put(large);
    scanner.mockResolvedValueOnce(unchanged).mockResolvedValue(large);
    const progress = vi.fn();
    await expect(readChatDocuments([stored, "/synthetic/2.pdf", "/synthetic/3.pdf"], active, { cache, progress }))
      .rejects.toThrow("больше 4 МиБ");
    expect(progress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(cache.get("/synthetic/3.pdf")).toBeUndefined();
  });
});

describe("cancelling attachment reads", () => {
  it("does not start an already cancelled, inactive or offline batch, even on a hit", async () => {
    const cache = new ChatDocumentCache();
    cache.put(original);
    const controller = new AbortController();
    controller.abort();
    await expect(readChatDocuments([stored], active, { cache, signal: controller.signal })).rejects.toThrow();
    await expect(readChatDocuments([stored], () => false, { cache })).rejects.toThrow();
    paused.mockReturnValue(true);
    await expect(readChatDocuments([stored], active, { cache })).rejects.toThrow();
    expect(scanner).not.toHaveBeenCalled();
  });

  it("cancels the in-flight scanner job only, drops a late result and never starts the next file", async () => {
    const cache = new ChatDocumentCache();
    const controller = new AbortController();
    let finish!: (value: ChatDocument) => void;
    const pending = new Promise<ChatDocument>((resolve) => { finish = resolve; });
    scanner.mockReturnValueOnce(pending).mockResolvedValueOnce(undefined);
    const read = readChatDocuments([stored, "/synthetic/2.pdf"], active, { cache, signal: controller.signal });
    const jobId = scanner.mock.calls[0][1]?.jobId;
    expect(jobId).toBeTruthy();
    controller.abort();
    expect(scanner).toHaveBeenNthCalledWith(2, "scanner_cancel", { jobId });
    finish(original);
    await expect(read).rejects.toThrow("остановлено");
    expect(scanner).toHaveBeenCalledTimes(2);
    expect(cache.get(stored.path)).toBeUndefined();
  });

  it("removes completed cancellation listeners and discards results after losing workspace access", async () => {
    const cache = new ChatDocumentCache();
    const controller = new AbortController();
    scanner.mockResolvedValueOnce(original).mockResolvedValueOnce(unchanged);
    await readChatDocuments([stored], active, { cache, signal: controller.signal });
    controller.abort();
    expect(scanner).toHaveBeenCalledTimes(1);
    paused.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(readChatDocuments([stored], active, { cache })).rejects.toThrow("остановлено");
  });
});

describe("chat attachment cache bounds", () => {
  it("counts a replacement once, retains eight entries and evicts the oldest one", () => {
    const cache = new ChatDocumentCache();
    const paths = Array.from({ length: 9 }, (_, i) => "/synthetic/" + i + ".pdf");
    for (const inputPath of paths.slice(0, 8)) cache.put({ ...original, inputPath });
    cache.put({ ...revised, inputPath: paths[0] });
    expect(cache.get(paths[1])).toBeDefined();
    cache.put({ ...original, inputPath: paths[8] });
    expect(cache.get(paths[0])?.sha256).toBe(revised.sha256);
    expect(cache.get(paths[1])).toBeUndefined();
    for (const path of paths.slice(2)) expect(cache.get(path)).toBeDefined();
  });

  it("evicts by memory size before the count limit and does not keep an oversized replacement", () => {
    const cache = new ChatDocumentCache();
    const large = { ...original, extractedText: "x".repeat(1_500_000) };
    for (const inputPath of ["one", "two", "three"]) cache.put({ ...large, inputPath });
    expect(cache.get("one")).toBeUndefined();
    expect(cache.get("two")).toBeDefined();
    expect(cache.get("three")).toBeDefined();
    cache.put({ ...revised, inputPath: "two", extractedText: "x".repeat(2_100_000) });
    expect(cache.get("two")).toBeUndefined();
  });
});
