import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { printablePdfs, printScannerPdf, ScannerPrintButton } from "./ScannerPrintButton";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Печать сохранённого PDF", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("доступна для готового PDF и только для завершённых файлов пакета", () => {
    const paths = printablePdfs([
      { status: "done", outputPath: "Z:\\Отчёты\\Итог.PDF" },
      { status: "done", outputPath: "photo.jpg" },
      { status: "planned", outputPath: "planned.pdf" },
      { status: "error", outputPath: "error.pdf" },
      { status: "working", outputPath: "working.pdf" },
    ]);
    expect(paths).toEqual(["Z:\\Отчёты\\Итог.PDF"]);
    expect(renderToStaticMarkup(<ScannerPrintButton paths={paths} />)).toContain("Печать");
    expect(renderToStaticMarkup(<ScannerPrintButton paths={["x.png", "x.pdf.exe"]} />)).toBe("");
    expect(renderToStaticMarkup(<ScannerPrintButton paths={[]} />)).toBe("");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("передаёт в окно печати только путь к выбранному результату и учитывает отмену", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    vi.mocked(invoke).mockResolvedValueOnce(false);
    const path = "Z:\\Отчёты\\Итог (1).pdf";
    expect(await printScannerPdf(path)).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("print_scanner_output", { path });
  });

  it("не печатает страницу с интерфейсом в браузере или иной тип файла", () => {
    const print = vi.fn();
    vi.stubGlobal("window", { print });
    expect(() => printScannerPdf("out.pdf")).toThrow("установленном приложении");
    expect(() => printScannerPdf("out.png")).toThrow("PDF");
    expect(invoke).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });
});
