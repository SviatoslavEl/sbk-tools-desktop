import { beforeEach, expect, it, vi } from "vitest";
import { ingestPath } from "./documentIngest";
const { run, copy } = vi.hoisted(() => ({ run: vi.fn(), copy: vi.fn() }));
vi.mock("../../lib/networkDiagnostics", () => ({ invoke: run }));
vi.mock("../../lib/storage", () => ({ copyAttachment: copy }));
const sha256 = "d".repeat(64),
  other = "0".repeat(64);
const known = new Set([sha256]);
function load(signal?: AbortSignal) {
  return ingestPath(
    "sample.pdf",
    "id",
    "От заказчика",
    undefined,
    undefined,
    crypto.randomUUID(),
    known,
    signal,
  );
}
beforeEach(() => {
  vi.clearAllMocks();
});
it("не копирует дубли из архива или письма даже после обычного извлечения", async () => {
  run
    .mockResolvedValueOnce({ sha256, unchanged: true })
    .mockResolvedValueOnce({ sha256 });
  expect(await load()).toBeNull();
  expect(await load()).toBeNull();
  expect(run.mock.calls[0][1].config.skipBidHashes).toEqual([sha256]);
  expect(copy).not.toHaveBeenCalled();
});
it("проверяет ответ обработчика и остановку до копирования", async () => {
  run.mockResolvedValueOnce({ sha256: other, unchanged: true });
  await expect(load()).rejects.toThrow("подтвердить версию");
  const ctrl = new AbortController();
  run.mockImplementationOnce(async () => {
    ctrl.abort();
    return { sha256: other };
  });
  await expect(load(ctrl.signal)).rejects.toThrow("отменена");
  expect(copy).not.toHaveBeenCalled();
});
it("изменённый документ копирует со сверкой, даже если его имя совпало", async () => {
  run.mockResolvedValue({
    sha256: other,
    warnings: [],
    fileName: "sample.pdf",
    fragments: [],
  });
  copy
    .mockResolvedValueOnce({
      sha256: other,
      relativePath: "attachments/procurement/id/sample.pdf",
    })
    .mockResolvedValueOnce({ sha256 });
  expect(await load()).toMatchObject({
    sha256: other,
    processingStatus: "Обработан",
  });
  await expect(load()).rejects.toThrow("изменился");
});
