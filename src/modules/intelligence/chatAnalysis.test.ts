import { describe, expect, it } from "vitest";
import type { ChatDocument } from "./chatDocuments";
import { chatAnalysisInstruction, chatAnalysisSources, selectedAnalysisSources, type WorkbenchSource } from "./chatAnalysis";
import { assertResponsePreparationSources } from "./responsePreparationBounds";
import { runResponsePreparation } from "./responsePreparationWorker";
import { buildAnalysisPlan } from "./analysisPlan";

const file = (extractedText: string): ChatDocument => ({
  fileName: "Техническое задание.pdf", inputPath: "/private/Техническое задание.pdf", sha256: "a".repeat(64),
  extractedText, warnings: ["Проверьте OCR на странице 3"], fragments: undefined,
  coverage: { complete: false, requiresOcr: true, pagesWithoutText: [3] },
});
const manual: WorkbenchSource = { id: "original", name: "Личная заметка", text: "НЕ ВКЛЮЧАТЬ", selected: true, warnings: [] };
describe("chat sources for structured analysis", () => {
  it("keeps a labelled chat request out of the requirements and preserves the deadline with its time zone once", () => {
    const deadline = "Срок подачи заявок до 25.12.2026 10:00 МСК";
    const message = "Подготовь карточку закупки № 862. Заказчик ООО «Тест СБК». Предмет — поставка 12 стульев. НМЦК 48 000 рублей. " + deadline + ".";
    const sources = selectedAnalysisSources(chatAnalysisSources([], [], [message], false).entries);
    expect(sources[0].text).toBe(message);
    expect(sources[0].fragments?.map(f => f.text).join(" ")).toBe(message);
    expect(sources[0].fragments?.[4].text).toBe(deadline + ".");
    assertResponsePreparationSources(sources);
    const raw = JSON.stringify({ items: [{ destination: "procurement", title: "Закупка № 862", fields: {
      name: "Закупка № 862", customer: "ООО «Тест СБК»", subject: "поставка 12 стульев", nmc: 48000,
      submissionDeadline: "2026-12-25", requirements: [deadline], notes: deadline,
    }, sourceIds: [sources[0].id] }] });
    const result = runResponsePreparation({ revision: 1, raw, sources, destinations: ["procurement"] });
    expect(result.prepared?.items[0].fields).toMatchObject({
      requirements: [deadline], notes: deadline, submissionDeadline: "2026-12-25", nmc: 48000,
    });
  });
  it("does not append a second deadline after a punctuation change, and preserves a conflicting time", () => {
    const source = "Срок подачи заявок до 25.12.2026 10:00 МСК.";
    const text = "Закупка № 862. Предмет — поставка 12 стульев. " + source;
    const sources = selectedAnalysisSources(chatAnalysisSources([], [], [text], false).entries);
    const prepare = (notes: string) => {
      const raw = JSON.stringify({ items: [{ destination: "procurement", title: "Закупка № 862", fields: {
        name: "Закупка № 862: поставка 12 стульев", subject: "Поставка 12 стульев",
        requirements: ["Поставка 12 стульев"], notes,
      }, sourceIds: [sources[0].id] }] });
      return runResponsePreparation({ revision: 1, raw, sources, destinations: ["procurement"] }).prepared?.items[0].fields;
    };
    const notes = "Срок подачи заявок: до 25.12.2026 10:00 МСК. НМЦК составляет 48 000 рублей.";
    expect(prepare(notes)).toMatchObject({ requirements: ["Поставка 12 стульев"], notes });
    expect(prepare(notes.replace("10:00", "12:00"))?.notes).toContain(source);
  });
  it("uses only the selected chat, keeps messages in order and never sends local paths", () => {
    const old = chatAnalysisSources([manual], [], ["Ранее открытый чат"], false);
    const messages = ["Выбери 20 кабелей.", "Количество изменилось, нужно 30 кабелей.", "Подготовь карточку закупки."];
    const current = chatAnalysisSources(old.entries, [file("Кабель витая пара")], messages, false);
    expect(current.entries[0]).toEqual({ ...manual, selected: false });
    expect(current.conversation?.fragments.map(fragment => fragment.text)).toEqual(messages);
    const snapshot = selectedAnalysisSources(current.entries);
    expect(snapshot).toHaveLength(2);
    expect(snapshot[0].warnings).toEqual(["Проверьте OCR на странице 3"]);
    assertResponsePreparationSources(snapshot);
    const [request] = buildAnalysisPlan(chatAnalysisInstruction(current.conversation, ["procurement"]), snapshot, ["procurement"]);
    for (const phrase of [...messages, "Кабель витая пара", "имеет приоритет"]) expect(request.prompt).toContain(phrase);
    expect(request.prompt).not.toMatch(/НЕ ВКЛЮЧАТЬ|Ранее открытый чат|\/private\/|fromChat/);
  });
  it("treats a text-only conversation as a citable source for a commercial proposal", () => {
    const question = "Составь КП для ООО Тест на 20 кабелей по 200 рублей, доставка 5 дней.";
    const imported = chatAnalysisSources([], [], [question], false);
    const [request] = buildAnalysisPlan(chatAnalysisInstruction(imported.conversation, ["proposals"]), selectedAnalysisSources(imported.entries), ["proposals"]);
    expect(request.prompt).toContain(question);
    expect(request.prompt).toContain("fields.internalNote");
    expect(request.prompt).toContain("цену за единицу");
    expect(request.prompt).toContain("message-1");
    expect(request.prompt).toContain(imported.conversation!.id);
  });
  it("splits large docs only on a manual handoff and preserves fragment references, order and warnings", () => {
    const fragments = [1, 2, 3].map(i => ({ id: `page-${i}`, locator: `Страница ${i}`, text: "Текст".repeat(5500) + i }));
    const doc = { ...file(fragments.map(f => f.text).join("\n")), fragments };
    expect(chatAnalysisSources([], [doc], [], false).entries).toHaveLength(1);
    const imported = chatAnalysisSources([], [doc], ["Подготовь материалы"], true);
    expect(imported.split).toBe(true);
    const docs = imported.entries.filter(entry => entry.filePath);
    expect(docs.map(entry => entry.selected)).toEqual([true, false, false]);
    expect(docs.flatMap(entry => entry.fragments)).toEqual(fragments);
    expect(docs.every(entry => entry.coverage?.complete === false && entry.coverage?.requiresOcr && entry.warnings[0] === doc.warnings[0])).toBe(true);
    expect(selectedAnalysisSources(imported.entries)).toHaveLength(2);
    assertResponsePreparationSources(selectedAnalysisSources(imported.entries));
  });
  it("preserves unicode and all text even in an unusually long single fragment", () => {
    const text = "поставка 🖨".repeat(14500);
    for (const fragments of [undefined, [{ id: "page-1", locator: "Страница 1", text }]]) {
      const imported = chatAnalysisSources([], [{ ...file(text), fragments }], [], true);
      expect(imported.split).toBe(true);
      expect(imported.entries.map(x => x.text).join("")).toBe(text);
      expect(imported.entries.every(x => !x.text.includes("�"))).toBe(true);
    }
  });
});
