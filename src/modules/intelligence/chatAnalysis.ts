import { chatContextBytes } from "./chatModel";
import type { ChatDocument } from "./chatDocuments";
import type { IntelligenceDestination, IntelligenceFragment, IntelligenceSource } from "./workbenchTypes";

export interface WorkbenchSource extends IntelligenceSource {
  selected: boolean;
  warnings: string[];
  filePath?: string;
  sheets?: ChatDocument["sheets"];
  fromChat?: boolean;
}

/** Never send paths, sheet menus or local ownership flags to a provider. */
export function selectedAnalysisSources(entries: readonly WorkbenchSource[]): IntelligenceSource[] {
  return entries.filter(entry => entry.selected && entry.text.trim())
    .map(({ selected: _selected, filePath: _path, sheets: _sheets, fromChat: _fromChat, ...source }) => source);
}

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;
const partBytes = Math.floor(chatContextBytes * 0.9);

// Keep unicode codepoints and line boundaries intact when possible, including
// delimiters. This path is only for a plain text source or oversize paragraph.
function textPieces(text: string): string[] {
  const data = encoder.encode(text);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const result: string[] = [];
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + partBytes, data.length);
    if (end < data.length) {
      const newline = data.lastIndexOf(10, end - 1);
      if (newline > start + partBytes / 2) end = newline + 1;
      else while ((data[end] & 0xc0) === 0x80) end--;
    }
    result.push(decoder.decode(data.subarray(start, end)));
    start = end;
  }
  return result;
}

function fragmentGroups(fragments: readonly IntelligenceFragment[]) {
  const groups: IntelligenceFragment[][] = [];
  let group: IntelligenceFragment[] = [];
  let currentSize = 0;
  for (const [index, original] of fragments.entries()) {
    // A structured row has geometry/cell metadata tied to its exact text.
    // Never invent new coordinates or silently split those rows in half.
    const pieces = byteLength(original.text) > partBytes && !original.structure && !original.pdfGrid && !original.sheetId
      ? textPieces(original.text).map((text, i) => ({
          ...original, text, id: `part-${index + 1}-${i + 1}`, locator: `${original.locator} · фрагмент ${i + 1}`,
        })) : [original];
    for (const piece of pieces) {
      const size = byteLength(JSON.stringify(piece));
      if (currentSize + size > partBytes && group.length && group.some(row => row.text.trim())) {
        groups.push(group);
        group = [];
        currentSize = 0;
      }
      group.push(piece);
      currentSize += size;
    }
  }
  if (group.length && groups.length && !group.some(row => row.text.trim())) groups[groups.length - 1].push(...group);
  else if (group.length) groups.push(group);
  return groups;
}

function documentSources(document: ChatDocument, manual: boolean): WorkbenchSource[] {
  const source: WorkbenchSource = {
    id: crypto.randomUUID(), name: document.fileName, text: document.extractedText, sha256: document.sha256,
    fragments: document.fragments, filePath: document.inputPath, sheets: document.sheets,
    coverage: document.coverage, warnings: document.warnings || [], selected: true, fromChat: true,
  };
  if (!manual || byteLength(document.extractedText) < partBytes) return [source];
  const parts = document.fragments?.length
    ? fragmentGroups(document.fragments).map(fragments => {
        const selected = fragments.filter(f => (f.sheetState !== "hidden" && f.sheetState !== "veryHidden") || f.includedByUser);
        // PDF table grids supplement the reading-order text. A group made up
        // of grids alone still needs visible text in the source inspector.
        const text = selected.filter(f => !f.pdfGrid && f.text.trim()).map(f => f.text).join("\n")
          || selected.map(f => f.text).join("\n");
        return { fragments, text };
      })
    : textPieces(document.extractedText).map(text => ({ text, fragments: undefined }));
  if (parts.length < 2) return [source];
  return parts.map((part, index) => ({
    ...source, ...part, id: crypto.randomUUID(), selected: index === 0, sheets: undefined,
    name: `${source.name} · часть ${index + 1} из ${parts.length}`,
    coverage: { requiresOcr: false, ...source.coverage, complete: false },
    warnings: [...source.warnings, "Это часть документа. Для полного результата проверьте остальные части."],
  }));
}

// Labelled procurement fields in one chat paragraph are separate pieces of
// evidence. A delivery or date must not copy the command and every other field
// into the requirements. Leave all punctuation and the full message intact.
function messageFragments(text: string, index: number) {
  const purchase = /(?:закупк[а-я]*\s*№|нмцк?\s*[:—–\d]|карточк[а-я]* закупк)/iu.test(text);
  const fields = purchase ? text.split(/(?<=[.!?])\s+(?=(?:заказчик|предмет(?: закупки)?|нмцк?|площадка|срок (?:подачи|выполнения|поставки)|дата (?:публикации|подачи)|требования к участникам)(?:\s|:))/iu) : [text];
  return fields.map((value, part) => ({
    id: 'message-' + (index + 1) + (part ? '-' + (part + 1) : ''),
    locator: 'Ваше сообщение №' + (index + 1) + (fields.length > 1 ? ' · часть ' + (part + 1) : ''),
    text: value,
  }));
}

/** Documents and actual human messages are distinct, independently citable
 * inputs. Assistant replies are never promoted to evidence by this route. */
export function chatAnalysisSources(previous: readonly WorkbenchSource[], documents: readonly ChatDocument[], messages: readonly string[], manual: boolean) {
  const imported = documents.flatMap(document => documentSources(document, manual));
  const split = imported.length > documents.length;
  const nonempty = messages.filter(message => message.trim());
  const fragments = nonempty.flatMap(messageFragments);
  const conversation = fragments.length ? {
    id: crypto.randomUUID(), name: "Ваши сообщения", selected: true, fromChat: true, warnings: [],
    text: nonempty.join("\n\n"), fragments,
  } : undefined;
  if (conversation) imported.push(conversation);
  // A new chat replaces only the previous chat import. Manually entered
  // material stays in the workbench, unselected, even between different chats.
  const entries = [...previous.filter(source => !source.fromChat).map(source => ({ ...source, selected: false })), ...imported];
  return { entries, conversation, split };
}

export function chatAnalysisInstruction(conversation: IntelligenceSource | undefined, goals: readonly IntelligenceDestination[]): string {
  if (!conversation) return "";
  return [
    `Источник ${conversation.id} содержит сообщения пользователя в хронологическом порядке. Учитывай исходные условия и все последующие уточнения.`,
    "Явная правка пользователя для той же позиции имеет приоритет над прежним значением. Используй новое значение и цитату с его fragmentId. Не объединяй старое и новое количество.",
    "Если одновременно расходятся данные пользователя и документа, укажи расхождение в заметке для проверки. Не меняй цитаты документа. Не включай просьбы пользователя о подготовке карточки в её содержание.",
    ...(goals.includes("procurement") ? [
      "Для закупки отделяй номер, предмет, заказчика и сроки. В name помести только явно названное наименование или «Закупка № …» с точным номером. Не присоединяй к нему предмет, если он дан отдельно. Не дублируй предмет и НМЦК в требованиях и примечаниях. При наличии времени подачи сохрани полную исходную фразу с часовым поясом в notes. Приводи цитату для каждого поля из соответствующей части сообщения.",
    ] : []),
    ...(goals.includes("proposals") ? [
      "В текст для заказчика включай только действующие условия. Предыдущие значения, пояснения о правках, согласованиях и ходе переписки оставь только во внутренней заметке.",
      "Для КП сохрани в fields.internalNote явно названные пользователем актуальные количества, единицы и цены по каждой позиции для ручной проверки, со ссылками evidence на сообщения. Различай цену за единицу и общую сумму. Не рассчитывай недостающие значения и не подставляй их в positions.",
    ] : []),
  ].join(" ");
}
