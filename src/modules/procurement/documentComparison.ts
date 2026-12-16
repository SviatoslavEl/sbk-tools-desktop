import type { ProcurementData, ProcurementDocumentVersion, SentProcurementPackage } from "./types";
import type { ProcurementSection } from "./workflow";

const topics = {
  payment: { title: "Оплата и финансирование", match: /оплат|плат[её]ж|отсрочк|предоплат|аванс|финансирован|денежн.{0,10}средств/iu },
  acceptance: { title: "Приёмка и отчётность", match: /при[её]мк|сдат|сдач|подписан.{0,12}акт|акт[а-я]*.{0,28}работ|акт[а-я]*.{0,20}услуг|отч[её]тност/iu },
  scope: { title: "Объём работ", match: /ретест|повторн.{0,20}(провер|тест)|гарантийн.{0,18}(сопровожд|поддерж)|результат[а-я]*.{0,15}работ|объ[её]м|количеств|перечень.{0,10}(работ|услуг)|выполн[а-я]+.{0,30}(проверк|тест)|техническ[а-я]*.{0,10}поддерж/iu },
  resources: { title: "Команда и подтверждения", match: /специалист|сертификат|лицензи|квалификац|субподряд|допуск|штат|соисполнител/iu },
  liability: { title: "Ответственность и гарантии", match: /неустойк|штраф|ответственност|банковск.{0,18}гаранти|обеспеч.{0,16}(заявк|договор|контракт)|пен[ияи]|возмещен/iu },
  deadlines: { title: "Сроки", match: /срок|дедлайн|заверши|заверш[ае]|календарн.{0,12}дн|рабоч.{0,8}дн|этап|до\s+\d{1,2}[./]\d{1,2}[./]/iu },
  price: { title: "Цена", match: /цен[аыеу]|стоимост|себестоимост|ндс|тариф|\d\s*₽/iu },
};
export type ComparisonTopic = keyof typeof topics | "other";
export const comparisonTopicTitle = (topic: ComparisonTopic) => topic === "other" ? "Прочие формулировки" : topics[topic].title;
export type ComparisonMode = "revision" | "contract";
export interface DocumentQuote { versionId: string; fileName: string; locator: string; text: string; }
export interface DocumentChange {
  kind: "modified" | "added" | "removed";
  topic: ComparisonTopic;
  before?: DocumentQuote;
  after?: DocumentQuote;
}
interface Passage extends DocumentQuote { key: string; tokens: Set<string>; topic: ComparisonTopic }
export interface ComparisonReport { changes: DocumentChange[]; total: number; coverageNotes: string[]; compared: number; }
export interface ComparisonAction { title: string; detail: string; section: ProcurementSection; }

const topicsInOrder = Object.keys(topics) as (keyof typeof topics)[];
const stopWords = new Set("работ работы работам услуги услуг услуга при или для что как при над после также настоящее настоящего согласно условиях условия заказчик исполнитель участник подрядчик поставщик заказчика исполнителя договор договора настоящему быть далее необходимо должен должна только всеми всеми производится".split(" "));
const specificTerms = new Set(["ретес", "отсро", "предо", "неуст", "лицен", "серти", "прием"]);
const maxPassages = 4_000;
const maxResults = 200;

function keyFor(text: string) {
  return text.toLocaleLowerCase("ru-RU").normalize("NFKC").replace(/ё/gu, "е")
    .replace(/^\s*(?:п(?:ункт)?\.\s*\d+(?:\.\d+)*[.)]?|\d{1,3}(?:\.\d{1,3})+[.)]?|\d{1,3}[.)])\s+(?=[а-яa-z])/iu, "")
    .replace(/(\d)[ \u00a0\u202f](?=\d{3}\b)/gu, "$1").replace(/(\d),(?=\d)/gu, "$1.")
    .replace(/[^\p{L}\p{N}%.₽/-]+/gu, " ").replace(/\bг\.(?= |$)/gu, "г")
    .replace(/\.(?= |$)/gu, "").trim();
}

function passageTokens(key: string) {
  return new Set((key.match(/[\p{L}]{3,}/gu) ?? [])
    .filter((word) => !stopWords.has(word))
    .map((word) => word.length > 5 ? word.slice(0, 5) : word));
}

function collect(documents: readonly ProcurementDocumentVersion[], notes: string[]) {
  const passages = new Map<string, Passage>();
  for (const document of documents) {
    let count = 0;
    let limited = false;
    for (const fragment of document.fragments) {
      if (fragment.pdfGrid) continue; // Primary page fragments already include the same text.
      for (const line of fragment.text.split(/\n[ \t]*\n|\n(?=\s*(?:\d+(?:\.\d+)*[.)]|[•●▪]))/u)) {
        for (const sentence of line.split(/(?<=[.!?;])\s+(?=[А-ЯЁA-Z])/u)) {
          const text = sentence.trim().replace(/\s+/gu, " ");
          if (text.length < 12) continue;
          const key = keyFor(text);
          if (!key || passages.has(key)) continue;
          if (count >= maxPassages) { limited = true; break; }
          count++;
          const topic = topicsInOrder.find((name) => topics[name].match.test(key)) ?? "other";
          passages.set(key, { key, topic, tokens: passageTokens(key), versionId: document.versionId,
            fileName: document.fileName, locator: fragment.locator, text });
        }
        if (limited) break;
      }
      if (limited) break;
    }
    if (!document.fragments.some((fragment) => !fragment.pdfGrid && fragment.text.trim().length >= 12)) {
      notes.push(`«${document.fileName}» — извлечённого текста мало для сравнения. Для сканов сначала выполните OCR.`);
    } else if (document.processingStatus !== "Обработан" || document.warnings.length) {
      notes.push(`«${document.fileName}» — извлечение с предупреждениями. Проверьте полноту текста в файле.`);
    }
    if (limited) notes.push(`«${document.fileName}» — просмотрены первые ${maxPassages} фрагментов.`);
  }
  return [...passages.values()];
}

function quote(passage: Passage): DocumentQuote {
  const { versionId, fileName, locator, text } = passage;
  return { versionId, fileName, locator, text };
}

function withoutValues(key: string) {
  return key.replace(/\d[\d./-]*/gu, "#").replace(/(?<![\p{L}])[а-я]+(?=\s+(?:дн[еяй]|ретест|провер[оек]+|процент))/gu, (word) =>
    /^(?:один|одна|одно|дв[ае]|три|четыре|пять|шесть|семь|восемь|девять|десять)$/u.test(word) ? "#" : word);
}

function affinity(previous: Passage, current: Passage) {
  if (withoutValues(previous.key) === withoutValues(current.key)) return 1;
  const common = [...current.tokens].filter((term) => previous.tokens.has(term));
  const specific = previous.topic === current.topic && common.some((term) => specificTerms.has(term));
  if (!specific && (common.length < 2 || (previous.topic !== current.topic && previous.topic !== "other" && current.topic !== "other" && common.length < 4))) return 0;
  return Math.max(specific ? 0.64 : 0, 2 * common.length / (previous.tokens.size + current.tokens.size));
}

export function compareProcurementDocuments(
  before: readonly ProcurementDocumentVersion[], after: ProcurementDocumentVersion, mode: ComparisonMode,
): ComparisonReport {
  const coverageNotes: string[] = [];
  const oldPassages = collect(before, coverageNotes);
  const newPassages = collect([after], coverageNotes);
  if (!oldPassages.length || !newPassages.length) return { changes: [], total: 0, coverageNotes, compared: 0 };

  const oldKeys = new Set(oldPassages.map(({ key }) => key));
  const newKeys = new Set(newPassages.map(({ key }) => key));
  const oldOnly = oldPassages.filter(({ key }) => !newKeys.has(key));
  const newOnly = newPassages.filter(({ key, topic }) => !oldKeys.has(key) && (mode === "revision" || topic !== "other"));
  const index = new Map<string, Passage[]>();
  for (const passage of oldOnly) {
    for (const term of passage.tokens) {
      if (!index.has(term)) index.set(term, []);
      index.get(term)!.push(passage);
    }
  }

  const matches = newOnly.flatMap((passage) => {
    const candidates = new Set<Passage>();
    const lists = [...passage.tokens].map((term) => index.get(term) ?? []).filter((list) => list.length).sort((a, b) => a.length - b.length);
    for (const list of lists) {
      for (const candidate of list.slice(0, 150)) {
        if (candidates.size >= 400) break;
        candidates.add(candidate);
      }
      if (candidates.size >= 400) break;
    }
    const ranked = [...candidates].map((candidate) => ({ candidate, score: affinity(candidate, passage) }))
      .filter(({ score }) => score >= 0.62).sort((a, b) => b.score - a.score);
    if (!ranked.length || (ranked.length > 1 && ranked[0].score - ranked[1].score < 0.05)) return [];
    return [{ old: ranked[0].candidate, next: passage, score: ranked[0].score }];
  }).sort((a, b) => b.score - a.score);

  const usedOld = new Set<string>();
  const usedNew = new Set<string>();
  const modified: DocumentChange[] = [];
  for (const match of matches) {
    if (usedOld.has(match.old.key) || usedNew.has(match.next.key)) continue;
    usedOld.add(match.old.key); usedNew.add(match.next.key);
    modified.push({ kind: "modified", topic: match.next.topic === "other" ? match.old.topic : match.next.topic, before: quote(match.old), after: quote(match.next) });
  }
  const added: DocumentChange[] = newOnly.filter(({ key }) => !usedNew.has(key))
    .map((passage) => ({ kind: "added", topic: passage.topic, after: quote(passage) }));
  const removed: DocumentChange[] = mode === "revision" ? oldOnly.filter(({ key }) => !usedOld.has(key))
    .map((passage) => ({ kind: "removed", topic: passage.topic, before: quote(passage) })) : [];
  const changes = [...modified, ...added, ...removed].sort((a, b) => Number(a.topic === "other") - Number(b.topic === "other"));
  return { changes: changes.slice(0, maxResults), total: changes.length, coverageNotes, compared: oldPassages.length + newPassages.length };
}

export function affectedProcurementWork(item: ProcurementData, report: ComparisonReport, previousVersionIds: readonly string[]): ComparisonAction[] {
  if (!report.compared) return [];
  const found = new Set(report.changes.map(({ topic }) => topic));
  const actions: ComparisonAction[] = [];
  const linked = item.requirements.filter((requirement) => requirement.evidenceLinks.some(({ versionId }) => versionId && previousVersionIds.includes(versionId)));
  if (linked.length) actions.push({ title: "Перепроверить подтверждения требований", detail: linked.map(({ text }) => text).filter(Boolean).join("; "), section: "s2:requirements" });
  if (found.has("payment") || found.has("price") || found.has("liability")) {
    const counts = [item.calculations.length ? `снимков расчёта: ${item.calculations.length}` : "",
      item.cashFlow.length ? `платежей: ${item.cashFlow.length}` : "", item.priceHistory.length ? `раундов цены: ${item.priceHistory.length}` : ""].filter(Boolean);
    actions.push({ title: "Сверить финансирование и нижнюю цену", detail: counts.join(" · "), section: "s2:finance" });
  }
  if (found.has("scope") || found.has("deadlines") || found.has("resources") || found.has("acceptance")) {
    actions.push({ title: "Сверить сроки, состав работ и ресурсы", detail: item.resourcePlan.length ? `Назначений в плане: ${item.resourcePlan.length}` : "", section: "s2:resources" });
  }
  if (report.changes.some(({ topic }) => topic !== "other")) {
    const packages = item.sentPackages ?? [];
    actions.push({ title: "Сверить КП, ТП и приложения к заявке", detail: `Отправленных комплектов: ${packages.length} · пунктов чек-листа: ${item.checklist.length}`, section: "s2:application" });
    if (item.goNoGoDecision.confirmed !== "Решение не принято") {
      actions.push({ title: "Пересмотреть решение об участии", detail: item.goNoGoDecision.confirmed, section: "s2:decision" });
    }
  }
  return actions;
}

export function isValidSentDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function recordSentPackage(
  item: ProcurementData, proposalId: string, technicalId: string, sentDate: string,
): SentProcurementPackage {
  const proposal = item.documentVersions.find(({ versionId }) => versionId === proposalId);
  const technical = item.documentVersions.find(({ versionId }) => versionId === technicalId);
  if (!proposal || !proposal.relativePath || (technicalId && (!technical || !technical.relativePath || technicalId === proposalId))) {
    throw new Error("Выберите сохранённые версии КП и ТП. Для КП и ТП укажите разные файлы.");
  }
  if (!isValidSentDate(sentDate)) throw new Error("Укажите дату отправки.");
  if (item.sentPackages?.some((entry) => entry.sentDate === sentDate && entry.proposalVersionId === proposalId && (entry.technicalVersionId ?? "") === technicalId)) {
    throw new Error("Комплект с этой датой и файлами уже зафиксирован.");
  }
  return { id: crypto.randomUUID(), sentDate, recordedAt: new Date().toISOString(), proposalVersionId: proposalId, technicalVersionId: technicalId || undefined };
}
