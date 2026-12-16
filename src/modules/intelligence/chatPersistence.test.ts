import { describe, expect, it } from "vitest";
import { libraryQueue } from "./chatStore";
import { projectDefaults, updateProjectFiles, canRepeatWithSources, refreshChatFiles, fileKey, selectedDraftFiles, chatContextPlan, chatFiles, chatMessageWithFiles, draftMessages, filterChats, removeProject, saveProject, writeDraft,
  type ChatDraft, type ChatExchange, type ChatLibrary, type ChatThread } from "./chatModel";
import { checkDocument, filePrompt, referenceFor } from "./chatDocuments";

const paper = { fileName: "Документ.pdf", inputPath: "/tmp/Документ.pdf", sha256: "1".repeat(64), extractedText: "10 кабелей", fragments: [], warnings: [] };
const file = referenceFor(paper);
const thread: ChatThread = { id: "one", exchanges: [], projectId: "p" };
const empty: ChatLibrary = { threads: [], projects: [{ id: "p", name: "Поставка", files: [file] }] };
const draft: ChatDraft = { text:"Черновик 492", revision:"v1", files:[file] };
const exchange: ChatExchange = { id:"x1", question:"нужно 20 штук", answer:"Ответ не является источником.", files:[file.name], fileReferences:[file], actions:[], truncated:false };

describe("chat organization and draft persistence", () => {
  it("shares only explicitly chosen project versions, without silently attaching later additions or replacements", () => {
    const project = empty.projects[0];
    const newer = { ...file, sha256: "f".repeat(64) };
    expect(projectDefaults(project)).toEqual([]);
    const shared = updateProjectFiles({ ...project, defaultFileKeys: [fileKey(file)] }, [file, newer]);
    expect(projectDefaults(shared)).toEqual([file]);
    const created = writeDraft({ ...empty, projects: [shared] }, thread, { ...draft, files: projectDefaults(shared) }, true);
    expect(projectDefaults(updateProjectFiles(shared, [newer]))).toEqual([]);
    expect(projectDefaults(updateProjectFiles(updateProjectFiles(shared, []), [file]))).toEqual([]);
    expect(removeProject(created, project.id).threads[0].draft?.files).toEqual([file]);
  });

  it("finds the unsent draft and its file after saving and reopening a project, without persisting the document text", () => {
    const next = writeDraft(empty, thread, draft, true);
    expect(JSON.stringify(next)).not.toContain(paper.extractedText);
    const reloaded = JSON.parse(JSON.stringify(next));
    for (const query of ["492", "Документ"]) expect(filterChats(reloaded, {projectId:"p"}, query)[0].draft).toEqual(draft);
    expect(filterChats(reloaded, "recent", "")).toEqual([]);
    const ungrouped = removeProject(reloaded, "p");
    expect(filterChats(ungrouped, "recent", "492")[0].draft).toEqual(draft);
    expect(ungrouped.projects).toEqual([]);
  });
  it("renames a project without changing its materials, rejects duplicates, retains archive and custom titles", () => {
    const project = {id:"p",name:"Тест"};
    const updated = saveProject({ ...empty, threads:[{...thread, title:"Новая смета", archived:true}] }, project, false);
    expect(updated.projects[0].files).toEqual([file]);
    expect(() => saveProject(updated, {id:"b",name:" тест "}, true)).toThrow();
    expect(filterChats(removeProject(updated,"p"), "archive", "смета")).toHaveLength(1);
  });
  it("does not revive a deleted message or overwrite edits from a second window", () => {
    const initial = writeDraft(empty, thread, draft, true);
    const concurrent = writeDraft(initial, initial.threads[0], {...draft, text:"Другой текст", revision:"v2"}, false);
    const both = writeDraft(concurrent, initial.threads[0], {...draft, text:"Уточнение", revision:"v3"}, false);
    expect(both.threads.map((item) => item.draft?.text)).toEqual(["Уточнение","Другой текст"]);
    expect(() => writeDraft(empty,initial.threads[0],draft,false)).toThrow(/удалён/);
  });
  it("orders rapid editing and a navigation command, coalescing changes without producing false conflicts", async () => {
    let store = empty;
    const queue = libraryQueue(async (change) => (store = change(store)), () => {}, () => { throw new Error("storage"); });
    let last = thread;
    for (let i=0; i<20; i++) {
      const current = {...draft,revision:String(i),text:"a".repeat(i+1)};
      queue.edit(last, current, !i);
      last = {...thread, draft:current};
    }
    const result = await queue.commit((state) => removeProject(state,"p"));
    expect(result.threads).toEqual([{...last,projectId:undefined}]);
  });
  it("uses every distinct selected file once, including older uploads, and preserves corrections without assistant replies", () => {
    const messages = [exchange, {...exchange, question:"Теперь 30 штук", id:"x2"}];
    expect(chatFiles(messages,[file])).toEqual([file]);
    expect(draftMessages(messages,"Подготовь КП")).toEqual(["нужно 20 штук","Теперь 30 штук","Подготовь КП"]);
  });
  it("keeps excluded uploads available without sending a file-only message", () => {
    const before = {...thread, draft:{...draft, text:""}, excludedFiles:[fileKey(file)]};
    expect(selectedDraftFiles(before)).toEqual([]);
    expect(before.draft.files).toEqual([file]);
    expect(selectedDraftFiles({...before,excludedFiles:[]})).toEqual([file]);
  });
  it("checks the original selection before a retry and refreshes the measured size after reading older files", () => {
    const fork = { ...thread, exchanges:[exchange], draft };
    expect(canRepeatWithSources({...exchange, sentFileKeys:[]}, fork)).toBe(false);
    expect(canRepeatWithSources({...exchange, sentFileKeys:[fileKey(file)]}, fork)).toBe(true);
    expect(canRepeatWithSources(exchange, fork)).toBe(false);
    const measured = {...file, encodedBytes:115_000};
    const updated = refreshChatFiles(fork, [measured]);
    expect(updated.draft?.files[0].encodedBytes).toBe(115_000);
    expect(updated.exchanges[0].fileReferences?.[0].encodedBytes).toBe(115_000);
    expect(fork.draft.files[0].encodedBytes).not.toBe(115_000);
  });
  it("measures exact wire bytes and warns before an oversized attachment or omission of previous turns", () => {
    for (const n of [1, 47000, 50000]) {
      const document = { ...paper, extractedText:"Я".repeat(n) + "\n\"📦" };
      const refs = [referenceFor(document),file];
      const plan = chatContextPlan([], "Проверь", refs);
      expect(plan.bytes).toBe(new TextEncoder().encode(chatMessageWithFiles("Проверь", [filePrompt(document),filePrompt(paper)])).length);
      expect(plan.tooLarge).toBe(n===50000);
      expect(chatContextPlan([{...exchange,answer:"Б".repeat(1000)}], "Срок?", refs).omitted).toBe(n===1?0:1);
    }
  });
  it("joins PDF sentence wraps for the model without changing the evidence or merging tabular amounts", () => {
    const extractedText = "Требуется \r\n20 \r\nкабелей по 200 рублей за штуку \r\nс доставкой за 5 дней.\r\n25\r\n92";
    const text = filePrompt({...paper, extractedText}).text;
    expect(text).toBe("Требуется 20 кабелей по 200 рублей за штуку с доставкой за 5 дней.\n25\n92");
    expect(filePrompt({...paper, fileName:"Смета.xlsx", extractedText}).text).toBe(extractedText);
    const warning = "Полнота текста на изображении не подтверждена";
    expect(referenceFor({...paper, warnings:[warning], coverage:{complete:false,requiresOcr:true}}).warnings).toEqual([warning]);
  });
  it("flags changed documents, incomplete OCR and excluded sheets", () => {
    expect(() => checkDocument({...paper,sha256:"changed"}, file)).toThrow(/изменилось/);
    const partial = referenceFor({...paper,coverage:{complete:false,requiresOcr:true,pagesWithoutText:[3]},sheets:[{name:"Расчёт",id:"a",included:false,state:"hidden"}]});
    expect(partial.warnings?.join(" ")).toMatch(/3.*Расчёт/);
    const warning = "Лист «Скрытый» скрыт (hidden) и исключён из извлечения по умолчанию.";
    expect(referenceFor({ ...paper, sheets: [{ name:"Скрытый", id:"a", included:false, state:"hidden" }], warnings: [warning] }).warnings).toEqual([warning]);
  });
});
