import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "../../lib/networkDiagnostics";
import { saveRemoteFile } from "./saveRemoteFile";

vi.mock("../../lib/networkDiagnostics", () => ({ invoke: vi.fn() }));

describe("explicit local save of a received document", () => {
  beforeEach(() => { vi.mocked(invoke).mockReset(); });

  it("sends just the selected filename and bytes, and returns the assigned name", async () => {
    const data = Uint8Array.from({ length: 25_001 }, (_, i) => i % 256).subarray(3, -2);
    vi.mocked(invoke).mockResolvedValueOnce("Отчёт (2).PDF");
    await expect(saveRemoteFile("Отчёт.PDF", data)).resolves.toBe("Отчёт (2).PDF");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("remote_save_document", {
      name: "Отчёт.PDF", dataBase64: btoa(String.fromCharCode(...data)),
    });
  });

  it("rejects unsafe input before sending any bytes", async () => {
    for (const name of ["../a.txt", "a.pdf.exe", "C:\\a.csv", "NUL.jpg", ".hidden.txt", "a \u202E.txt"]) {
      await expect(saveRemoteFile(name, Uint8Array.of(1))).rejects.toThrow();
    }
    for (const size of [0, 8 * 1024 * 1024 + 1]) {
      await expect(saveRemoteFile("a.txt", new Uint8Array(size))).rejects.toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("propagates a blocked save without retrying or using a browser download", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("Приостановлено"));
    await expect(saveRemoteFile("a.txt", Uint8Array.of(1))).rejects.toThrow("Приостановлено");
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
