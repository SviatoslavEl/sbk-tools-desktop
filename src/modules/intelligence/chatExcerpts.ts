import { filePrompt, type ChatDocument } from "./chatDocuments";

const encoder = new TextEncoder();
const cost = (s: string) => encoder.encode(JSON.stringify(s)).length;
export const excerptBudget = 16_000;
export const excerptInstruction = "\n\nНиже — выборка по вопросу из всех выбранных файлов. Для каждого факта укажи короткую ссылку вида [1, абзац 8]. Не повторяй имена файлов. На просьбу о кратком ответе дай одну строку на каждый пункт. Если подтверждения нет, пиши «в выборке не найдено». Не делай выводов об отсутствии во всём документе.";
const normalize = (s: string) => s.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ");
const topics: [RegExp, RegExp][] = [
  [/номер|извещен|закупк|аукцион/u, /№\s*\d{2,}\s*[-–]?\s*эа|(?:закупки|извещени[яе]|аукцион[а]?)\s*№\s*\d/u],
  [/нмц|сумм|цен[ауыое]|стоимост|бюджет/u, /итого.*\d|нмцк?\W.{0,30}\d|начальн.{1,24}цен.{1,30}\d/u],
  [/заказчик|организатор|закупк/u, /заказчик.{0,25}(?:фгбу|ооо|ао |гбу |именуем|[«"])|(?:фгбу|ооо|ао |гбу ).{0,55}заказчик|^\((?:фгбу|ооо|ао )/u],
  [/предмет|объект|закупк/u, /^(?:на )?(?:выполнени|оказани|поставк)|предмет[а ]|наименование объекта/u],
  [/срок|дн[ея]|когда|период/u, /срок (?:выполнения|оказания|поставки|исполнения).{0,60}\d|(?:работ|поставки) составляет \d/u],
  [/срок|подат|подач|заявк|когда/u, /(?:окончани|до |дата).{0,30}подач.{0,35}\d/u],
  [/оплат|платеж|аванс|(?:условия|порядок) расчет/u, /оплат.{0,120}(?:дн|дней|срок|процент)|авансир/u],
  [/обеспеч|гаранти/u, /обеспечени.{0,30}(?:заявк|исполнени).{0,80}(?:%|процент|руб)/u],
  [/участник|ограничен|субъект|смп|сонко|требован/u, /только для|исключительно.{0,40}малого|являться субъект/u],
  [/требован|участник|документ|заявк|ограничен/u, /субъект.{0,16}малого|требовани.{0,32}участник|заявка.{0,30}должна содержать/u],
  [/лиценз|сертификат|допуск|требован/u, /лицензи[ияю]|сертификат[ау ы]|выписк.{1,8}реестр/u],
];

function tokens(question: string) {
  const words = question.match(/[\p{L}\d]{3,}/gu) || [];
  return [...new Set(words.filter(w => !/^(?:это|как|дай|для|что|есть|какие|документах|файлах|материалы|найди|покажи|назови|укажи)$/u.test(w))
    .map(w => w.length >= 7 && /^[а-я]+$/u.test(w) ? w.slice(0, -2) : w))].slice(0, 32);
}

// Overlapping windows keep a value next to its label even in long paragraphs.
function* windows(text: string) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 610, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > start + 350) end = space;
      if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    }
    const value = text.slice(start, end).trim();
    if (value) yield (start ? "…" : "") + value + (end < text.length ? "…" : "");
    if (end === text.length) break;
    start = end - 80;
    if (/[\uDC00-\uDFFF]/u.test(text[start])) start++;
  }
}

function passages(doc: ChatDocument, question: string) {
  const terms = tokens(question);
  const wanted = topics.filter(([intent]) => intent.test(question));
  const fragments = doc.fragments?.length ? doc.fragments : [{ locator: "Текст", text: filePrompt(doc).text }];
  const ranked = [];
  const seen = new Set<string>();
  for (const [index, fragment] of fragments.entries()) {
    if (fragment.sheetState && fragment.sheetState !== "visible" && !fragment.includedByUser) continue;
    if (fragment.pdfGrid) continue;
    // Word headings are sometimes split into consecutive short paragraphs.
    // Preserve a closing line (e.g. the second eligible category in a list).
    const next = fragments[index + 1];
    const join = next && !fragment.sheetState && !next.sheetState && !next.pdfGrid
      && /^Абзац /u.test(fragment.locator) && /^Абзац /u.test(next.locator)
      && fragment.text.length + next.text.length <= 420
      && /\([^)]*$/u.test(fragment.text) && /^[^()]*\)/u.test(next.text);
    const locator = join ? fragment.locator + ", " + next.locator : fragment.locator;
    for (const value of windows(join ? fragment.text + " " + next.text : fragment.text)) {
      const norm = normalize(value);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const hits = wanted.flatMap(([, pattern], i) => pattern.test(norm) ? [i] : []);
      const score: number = terms.reduce((n, term) => n + (norm.includes(term) ? (/\d/u.test(term) ? 10 : 3) : 0), 0)
        + hits.length * 8 + (ranked.length < 6 ? 1 : 0) + (join && hits.length ? 6 : 0);
      ranked.push({ index: ranked.length, value, locator: locator.slice(0, 130).replace(/[\uD800-\uDBFF]$/u, ""), score, hits });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  // Reserve space for distinct requested facts before repeating the same topic.
  const covered = new Set<number>();
  const first = new Set<number>();
  for (const row of ranked) {
    if (row.hits.some(hit => !covered.has(hit))) {
      row.hits.forEach(hit => covered.add(hit));
      first.add(row.index);
    }
  }
  return ranked.sort((a, b) => Number(first.has(b.index)) - Number(first.has(a.index)));
}

export function selectChatExcerpts(question: string, docs: readonly ChatDocument[], savedBudget?: number): {
  prompts: { name: string; text: string }[]; sources: { name: string; locators: string[] }[]; budget: number;
} {
  const query = normalize(question);
  // A single, explicitly focused fact rarely needs the full brief. Keep a
  // minimum allocation per document, including names and escaped strings.
  const focused = /(?:только|одной строкой|одним числом)/u.test(query)
    && topics.filter(([pattern]) => pattern.test(query)).length === 1;
  const budget = Math.min(excerptBudget, savedBudget ?? (focused ? Math.max(5_000, docs.length * 1_800) : excerptBudget));
  const shares = docs.map((doc, i) => {
    const name = "[" + (i + 1) + "] " + doc.fileName;
    const rows = passages(doc, query);
    return { name, rows, selected: [] as typeof rows, used: cost(name) + 32, cursor: 0 };
  });
  const share = Math.floor(budget / Math.max(1, shares.length));
  let available = budget - shares.reduce((n, s) => n + s.used, 0);
  // Fair first pass. The second pass redistributes space from short documents.
  for (const limit of [share, budget]) {
    for (const s of shares) {
      while (s.cursor < s.rows.length && s.selected.length < 32) {
        const row = s.rows[s.cursor];
        const size = cost(row.locator + " — " + row.value) + 2;
        if (s.used + size > limit && limit !== budget) break;
        s.cursor++;
        if (size > available) continue;
        s.selected.push(row);
        s.used += size;
        available -= size;
      }
    }
    if (shares.some(s => !s.selected.length) && budget < excerptBudget) return selectChatExcerpts(question, docs, excerptBudget);
    if (shares.some(s => !s.selected.length)) throw new Error("Не удалось включить все файлы в выборку. Выберите меньше источников или разберите их по частям.");
  }
  const sources = shares.map(({name, selected}) => {
    selected.sort((a,b) => a.index - b.index);
    return { name, locators: [...new Set(selected.map(r => r.locator))] };
  });
  const prompts = shares.map(({name, selected}) => ({
    name, text: selected.map(r => r.locator + " — " + r.value).join("\n"),
  }));
  return { prompts, sources, budget };
}
