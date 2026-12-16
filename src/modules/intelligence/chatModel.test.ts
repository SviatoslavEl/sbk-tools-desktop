import { describe, expect, it } from "vitest";
import { buildChatTurns, chatMessageWithFiles, parseChatAnswer, filterChats, deleteChat, readLegacyChatThreads, requestedChatDraft, type ChatExchange } from "./chatModel";

const tools = [{ id: "scanner", label: "Сканирование документов" }];
const exchange = (id: string, question: string): ChatExchange => ({
  id, question, answer: "Ответ", truncated: false, actions: [], files: [],
});

describe("assistant chat", () => {
  it("only exposes allowlisted standalone trailing actions, without duplicates", () => {
    const text = "В цитате [[СБК:scanner]] остаётся текст.\n\n[[СБК:unknown]]\n[[СБК:scanner]]\n[[СБК:scanner]]\n[[СБК:draft-staff]]";
    expect(parseChatAnswer(text, tools, false)).toEqual({
      text: "В цитате [[СБК:scanner]] остаётся текст.",
      actions: ["scanner", "draft-staff"],
    });
  });
  it("keeps a length-limited response without exposing unfinished actions", () => {
    const text = "Начало ответа\n[[СБК:scanner]]\n[[СБК:draft-";
    expect(parseChatAnswer(text, tools, true)).toEqual({ text: "Начало ответа", actions: [] });
  });
  it("includes attachments in their own conversation turn and keeps roles alternating", () => {
    const previous = exchange("1", "Изучи ТЗ");
    const content = chatMessageWithFiles(previous.question, [{ name: "test.docx", text: "Срок 25 декабря" }]);
    expect(buildChatTurns([previous], "Какой срок?", () => content)).toEqual([
      { role: "user", content }, { role: "assistant", content: "Ответ" }, { role: "user", content: "Какой срок?" },
    ]);
  });
  it("limits UTF-8 bytes and uses a continuous suffix of completed exchanges", () => {
    const history = [exchange("1", "старый"), exchange("2", "я".repeat(50_000)), exchange("3", "новый")];
    expect(buildChatTurns(history, "ещё", () => undefined).map(({ content }) => content)).toEqual(["новый", "Ответ", "ещё"]);
    expect(() => buildChatTurns([], "я".repeat(50_000), () => undefined)).toThrow("Слишком много текста");

  });
  it("recognizes concrete requests for drafts without treating unrelated tasks as draft actions", () => {
    expect(requestedChatDraft("Предложи действие «Подготовить закупку», чтобы сделать карточку.")).toBe("procurement");
    expect(requestedChatDraft("Создай КП по документу")).toBe("proposals");
    expect(requestedChatDraft("Не создавай КП, только кратко объясни условия")).toBeUndefined();
    expect(requestedChatDraft("Как открыть закупки?")).toBeUndefined();
  });
  it("keeps all stored exchanges and separates recent chats, projects and archive", () => {
    const exchanges = Array.from({ length: 14 }, (_, index) => exchange(String(index), `тест ${index}`));
    const [regular] = readLegacyChatThreads(JSON.stringify([{ id:"one", exchanges }]));
    expect(regular.exchanges).toHaveLength(14);
    const projectThread = { id:"two", projectId:"p1", exchanges };
    const archived = { id:"three", projectId:"p1", archived:true, exchanges };
    const library = { projects:[{ id:"p1", name:"Проект" }], threads:[regular, projectThread, archived] };
    expect(filterChats(library, "recent", "").map(({ id }) => id)).toEqual(["one"]);
    expect(filterChats(library, { projectId:"p1" }, "").map(({ id }) => id)).toEqual(["two"]);
    expect(filterChats(library, "archive", "тест 13").map(({ id }) => id)).toEqual(["three"]);
    const afterDelete = deleteChat(library, archived.id);
    expect(filterChats(afterDelete, "archive", "")).toEqual([]);
    expect(afterDelete.threads).toEqual([regular, projectThread]);
    expect(afterDelete.projects).toEqual(library.projects);
    expect(library.threads).toHaveLength(3);
  });
});
