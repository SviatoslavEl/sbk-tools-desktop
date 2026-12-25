import { assertNetworkAccess, invoke } from "./networkDiagnostics";

export type ChartPdfRow = { label: string; values: Record<string, number | null>; detail?: string; color?: string };
export interface ChartPdfPanel {
  title: string;
  subtitle?: string;
  heading?: string;
  kind: "column" | "bar" | "area" | "line" | "ring" | "table";
  keys: { key: string; label: string; color: string; total?: number | null }[];
  rows: ChartPdfRow[];
  format: (value: number | null) => string;
  unit?: "money" | "count" | "rates";
  cards?: { label: string; value: string; color: string }[];
}
export interface ChartPdfReport {
  title: string;
  subtitle?: string;
  filters?: string[];
  panels: ChartPdfPanel[];
}

// Keep the renderer, Cyrillic fonts and PDF dependencies off the startup path.
export async function buildChartPdf(report: ChartPdfReport): Promise<Uint8Array> {
  const { renderChartPdf } = await import("./chartPdfRenderer");
  return renderChartPdf(report);
}
export type PaymentRevision = { revision: number; versions: { id: string; updatedAt: string }[] };

export async function saveChartPdf(
  report: ChartPdfReport,
  filename: string,
  check?: PaymentRevision,
): Promise<string | null> {
  assertNetworkAccess();
  const data = await buildChartPdf(report);
  const name = /\.pdf$/i.test(filename) ? filename : filename + ".pdf";
  if ("__TAURI_INTERNALS__" in window) {
    let binary = "";
    for (let i = 0; i < data.length; i += 32768) binary += String.fromCharCode(...data.subarray(i, i + 32768));
    return invoke<string | null>("write_chart_pdf", { name, encoded: btoa(binary), check: check ?? null });
  }
  const link = document.createElement("a");
  link.download = name;
  link.href = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: "application/pdf" }));
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }
  return name;
}
