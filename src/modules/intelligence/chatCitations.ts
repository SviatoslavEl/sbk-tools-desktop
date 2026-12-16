import type { ChatExchange } from "./chatModel";

type Sources = NonNullable<ChatExchange["excerpts"]>;
const normalize = (text: string) => text.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ").trim();

function hasLocation(locator: string, type: string, number: number, sheet?: string) {
  const value = normalize(locator);
  if (sheet && !value.startsWith("лист " + sheet + ",") && !value.startsWith("лист " + sheet + " ,")) return false;
  const word = type === "стр." ? "страница" : type;
  if (new RegExp("(?:^|[, ·])" + word + " +" + number + "(?![0-9])", "u").test(value)) return true;
  if (word !== "строка" || !value.startsWith("лист ")) return false;
  const cells = /,\s*[a-z]+(\d+)(?::[a-z]+(\d+))?$/u.exec(value);
  return !!cells && Number(cells[1]) <= number && number <= Number(cells[2] || cells[1]);
}

// Check only explicit, unambiguous locators. A matching address alone does
// not establish that the generated claim is true.
export function missingChatCitations(answer: string, sources: Sources) {
  const missing = new Set<string>();
  const references = /\[(\d{1,3})\s*[,·:]\s*(?:лист\s+([^,\]\n]{1,64}),\s*)?(?:таблица,\s*)?(абзац|строка|страница|стр\.)\s*№?\s*(\d{1,8})\]/giu;
  for (const match of answer.matchAll(references)) {
    const [, source, sheet, type, number] = match;
    const locators = sources[Number(source) - 1]?.locators || [];
    if (!locators.some(locator => hasLocation(locator, normalize(type), Number(number), sheet && normalize(sheet)))) {
      missing.add(match[0]);
    }
    if (missing.size >= 5) break;
  }
  return [...missing];
}
