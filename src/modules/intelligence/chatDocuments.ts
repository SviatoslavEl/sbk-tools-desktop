import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";
import type { ChatFileReference } from "./chatModel";
import type { IntelligenceSource } from "./workbenchTypes";

export interface ChatDocument {
  fileName: string;
  inputPath: string;
  extractedText: string;
  sha256: string;
  fragments: IntelligenceSource["fragments"];
  warnings: string[];
  coverage?: IntelligenceSource["coverage"];
  sheets?: { id: string; name: string; state: "visible" | "hidden" | "veryHidden"; included: boolean }[];
}

const encoder = new TextEncoder();
export const fileLimit = 5;
const sizeLimit = 4 * 1024 * 1024;
// OCR places words from the same sentence on separate lines. Repair soft
// wraps for chat only. Leave source fragments, quotations and tables intact.
export function filePrompt(document: ChatDocument) {
  let text = document.extractedText;
  if (/\.pdf$/iu.test(document.fileName) && !document.fragments?.some(f => f.pdfGrid || f.structure)) {
    text = text.replace(/\r\n?/gu, "\n")
      .replace(/([\p{L}\d,–—])[^\S\n]*\n[^\S\n]*(?=[\p{Ll}])/gu, "$1 ")
      .replace(/([\p{L}])[^\S\n]*\n[^\S\n]*(?=\d+(?:[.,]\d+)?[ \t]+\p{Ll})/gu, "$1 ");
  }
  return { name: document.fileName, text };
}

export function referenceFor(document: ChatDocument): ChatFileReference {
  const { coverage } = document;
  const warnings = new Set(document.warnings || []);
  if (coverage?.pagesWithoutText?.length) warnings.add("Нет текста на страницах " + coverage.pagesWithoutText.join(", "));
  else if (!warnings.size && (coverage?.requiresOcr || coverage?.complete === false)) warnings.add("Полнота распознавания не подтверждена. Сверьте текст с оригиналом.");
  const skipped = document.sheets?.filter((s) => !s.included && ![...warnings].some(w =>
    w.startsWith("Лист «" + s.name + "» скрыт") && w.includes("исключён"))).map((s) => s.name);
  if (skipped?.length) warnings.add("Пропущены листы " + skipped.join(", "));
  return {
    path: document.inputPath, name: document.fileName, sha256: document.sha256,
    encodedBytes: encoder.encode(JSON.stringify(filePrompt(document))).length, warnings: [...warnings],
  };
}

export class ChangedChatFile extends Error {
  constructor(readonly file: ChatFileReference) {
    super("Содержимое «" + file.name + "» изменилось. Исключите прежнюю версию в источниках и добавьте новую.");
  }
}

export function checkDocument(document: ChatDocument, expected?: ChatFileReference) {
  if (expected?.sha256 && document.sha256 !== expected.sha256) {
    throw new ChangedChatFile(expected);
  }
  if (!document.extractedText.trim()) throw new Error("В «" + document.fileName + "» нет текста. Распознайте документ в сканере.");
  if (encoder.encode(document.extractedText).length > sizeLimit / 2) throw new Error("В «" + document.fileName + "» больше 2 МиБ текста. Добавьте отдельные фрагменты в разбор документов.");
}

// Scoped to one mounted workspace. Always verify the bytes on disk, even on a hit.
export class ChatDocumentCache {
  private entries = new Map<string, { doc: ChatDocument; size: number }>();
  get(path: string) { return this.entries.get(path)?.doc; }
  put(doc: ChatDocument) {
    this.entries.delete(doc.inputPath);
    const size = JSON.stringify(doc).length * 2;
    if (size > sizeLimit) return;
    this.entries.set(doc.inputPath, { doc, size });
    let total = 0, count = 0;
    for (const [path, entry] of [...this.entries].reverse()) {
      total += entry.size;
      if (total > sizeLimit * 2 || ++count > 8) this.entries.delete(path);
    }
  }
}

interface ReadOptions {
  cache?: ChatDocumentCache;
  signal?: AbortSignal;
  progress?: (current: number, total: number) => void;
}

export async function readChatDocuments(inputs: readonly (string | ChatFileReference)[], active: () => boolean,
  { cache, signal, progress }: ReadOptions = {}) {
  const result: ChatDocument[] = [];
  let size = 0;
  for (const input of inputs) {
    const inputPath = typeof input === "string" ? input : input.path;
    if (signal?.aborted) throw new Error("Чтение файлов остановлено.");
    if (!active() || networkAccessIsPaused()) throw new Error("Нет связи с рабочей папкой.");
    progress?.(result.length + 1, inputs.length);
    if (signal?.aborted) throw new Error("Чтение файлов остановлено.");
    const cached = cache?.get(inputPath);
    const jobId = crypto.randomUUID();
    const cancel = () => { void invoke("scanner_cancel", { jobId }).catch(() => undefined); };
    signal?.addEventListener("abort", cancel, { once: true });
    const doc = await invoke<Omit<ChatDocument, "inputPath"> & { unchanged?: boolean }>("scanner_run", {
      jobId, operation: "extract", config: { protocolVersion: 2, inputPath, ...(cached ? { knownSha256: cached.sha256 } : {}) },
    }).catch((reason) => { throw new Error("Не удалось прочитать «" + (typeof input === "string" ? input.split(/[\\/]/u).pop() : input.name) + "». " + (reason instanceof Error ? reason.message : String(reason)).slice(0, 400)); }).finally(() => signal?.removeEventListener("abort", cancel));
    if (!active() || signal?.aborted || networkAccessIsPaused()) throw new Error("Чтение файлов остановлено.");
    if (doc.unchanged && (!cached || cached.sha256 !== doc.sha256)) throw new Error("Не удалось сверить файл. Выберите его заново.");
    const document = doc.unchanged && cached ? cached : { ...doc, inputPath };
    checkDocument(document, typeof input === "string" ? undefined : input);
    size += encoder.encode(document.extractedText).length;
    if (size > sizeLimit) throw new Error("В выбранных файлах больше 4 МиБ текста. Выберите меньше источников.");
    if (document !== cached) cache?.put(document);
    result.push(document);
  }
  return result;
}
