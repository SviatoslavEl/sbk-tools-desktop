import { useClipboardAction } from "../../hooks/useClipboardAction";
import { manualCopyHint } from "../../lib/clipboard";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ToolIcon, type ToolIconName } from "../../components/ToolIcon";
import { ConfirmDialog, Dialog } from "../../components/Dialog";
import { chooseOpenPath, chooseOpenPaths } from "../../lib/files";
import { networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { cancelIntelligenceRequest, runIntelligenceChat, type ConnectionProfile } from "./connectionApi";
import { buildChatTurns, chatDraftDestinations, chatInputLimit, chatMessageWithFiles, deleteChat, filterChats, parseChatAnswer,
  projectDefaults, updateProjectFiles, selectedDraftFiles, selectedChatFiles, canRepeatWithSources, refreshChatFiles, requestedChatDraft, sameChatFiles, chatContextPlan, chatFiles, draftMessages, fileKey, removeProject, saveProject, threadName, uniqueFiles,
  type ChatExchange, type ChatFileReference, type ChatListView, type ChatProject, type ChatThread, type ChatTool } from "./chatModel";
import { useChatLibrary } from "./useChatLibrary";
import { missingChatCitations } from "./chatCitations";
import { parseRegistryRequest } from "./chatToolBridge";
import { excerptBudget, excerptInstruction, selectChatExcerpts } from "./chatExcerpts";
import { ChatDocumentCache, ChangedChatFile, fileLimit, filePrompt, readChatDocuments, referenceFor, type ChatDocument } from "./chatDocuments";
import { ChatSources } from "./ChatSources";
import { ChatActionsDialog, ChatHistory } from "./ChatHistory";
import { ChatAnswer } from "./ChatAnswer";
import { ChatToolActions, type ChatToolActionsHandle } from "./ChatToolActions";
import type { IntelligenceDestination } from "./workbenchTypes";
import "./intelligence-chat.css";

export type { ChatDocument } from "./chatDocuments";
interface ChatProps {
  workspaceRoot: string;
  profile: ConnectionProfile;
  apiKey: string;
  tools: readonly ChatTool[];
  attachmentsAllowed: boolean;
  modelReady: boolean;
  onConfigureModel: () => void;
  onOpenTool: (id: string) => void;
  onPrepareDraft: (threadId: string, destination: IntelligenceDestination, question: string, documents: readonly ChatDocument[], messages: readonly string[]) => void;
  onAnalyzeDocuments?: (documents: readonly ChatDocument[], messages: readonly string[]) => void;
  task?: { threadId: string; content: ReactNode; onCancel?: () => void; onDismiss?: () => void };
  taskBusy?: boolean;
}

const draftActionLabel: Record<IntelligenceDestination, string> = {
  procurement: "Подготовить закупку", contracts: "Извлечь данные договоров",
  staff: "Подготовить карточки сотрудников", counterparties: "Подготовить карточки контрагентов",
  proposals: "Подготовить КП",
};
const fileTypes = ["pdf", "doc", "docx", "xlsx"];
const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e);
const viewFor = (thread: ChatThread): ChatListView => thread.archived ? "archive" : thread.projectId ? { projectId: thread.projectId } : "recent";
const genericQuestion = "Кратко опиши приложенные документы.";
const blankDraft = { text: "", files: [], revision: "" };

function Waiting({ stage, start }: { stage: string; start: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  return <p className="iw-chat-waiting"><span role="status">{stage}…</span><span>{seconds} с</span></p>;
}

function CitationNotice({ exchange }: { exchange: ChatExchange }) {
  const missing = useMemo(() => exchange.excerpts ? missingChatCitations(exchange.answer, exchange.excerpts) : [], [exchange]);
  return missing.length ? <p className="iw-chat-citation-note">
    В выборке нет указанных мест · {missing.join(", ")}. Сверьте ссылки в файлах.
  </p> : null;
}

function ExcerptList({ prompts }: { prompts: { name: string; text: string }[] }) {
  return <div className="iw-chat-excerpt-list">
    {prompts.map(item => <details key={item.name}>
      <summary>{item.name}</summary>
      <div className="iw-source-text-check" tabIndex={0}>{item.text}</div>
    </details>)}
  </div>;
}

export function IntelligenceChat({ workspaceRoot, profile, apiKey, tools, attachmentsAllowed, modelReady, onConfigureModel,
  onOpenTool, onPrepareDraft, onAnalyzeDocuments, task, taskBusy = false }: ChatProps) {
  const [view, setView] = useState<ChatListView>("recent");
  const [threadId, setThreadId] = useState<string>(() => crypto.randomUUID());
  const [search, setSearch] = useState("");
  const [projectDialog, setProjectDialog] = useState<{ id?: string; name: string }>();
  const [deleteFolder, setDeleteFolder] = useState<ChatProject>();
  const [actionsId, setActionsId] = useState<string>();
  const [confirmRemoval, setConfirmRemoval] = useState<string>();
  const [dialogError, setDialogError] = useState("");
  const [changedFiles, setChangedFiles] = useState<string[]>([]);
  const reportChangedFile = (reason: unknown) => {
    if (reason instanceof ChangedChatFile) setChangedFiles(keys => [...new Set([...keys, fileKey(reason.file)])]);
  };
  const [showSources, setShowSources] = useState(false);
  const [pending, setPending] = useState<{ question: string; files: string[]; answer: string; stage: string; start: number; excerpts?: { name: string; text: string }[] }>();
  const [verification, setVerification] = useState<{ id: string; prompts: { name: string; text: string }[] }>();
  const cache = useMemo(() => new ChatDocumentCache(), [workspaceRoot]);
  const read = (inputs: readonly (string | ChatFileReference)[], active: () => boolean) => readChatDocuments(inputs, active, { cache });
  const reader = useRef<AbortController | undefined>(undefined);
  const [ignoredDefaults, setIgnoredDefaults] = useState("");
  const request = useRef<string | null>(null);
  const branching = useRef(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [delivery, setDelivery] = useState<{ profile: ConnectionProfile; thread: ChatThread }>();
  const [unsaved, setUnsaved] = useState<ChatExchange>();
  const menuRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const menu = menuRef.current;
      if (menu?.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, []);
  const clipboard = useClipboardAction(threadId, workspaceRoot);
  const [historyOpen, setHistoryOpen] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const inlineTask = useRef<HTMLDivElement>(null);
  const chatToolsRef = useRef<ChatToolActionsHandle>(null);
  const [notice, setNotice] = useState("");
  const { library, latest, edit, commit, saving, loading, mounted, storageError } = useChatLibrary(workspaceRoot, (next, initial) => {
    const current = next.threads.find((item) => item.id === threadId);
    if (initial) {
      const first = next.threads.find((item) => !item.archived);
      if (first) { setThreadId(first.id); setView(viewFor(first)); }
    } else if (current) setView(viewFor(current));
    else if (latest.current.threads.some((item) => item.id === threadId)) {
      setThreadId(crypto.randomUUID());
      setView("recent");
      setNotice("Чат удалён в другом окне.");
    } else if (typeof view === "object" && !next.projects.some((item) => item.id === view.projectId)) setView("recent");
  });
  const selected = library.threads.find((thread) => thread.id === threadId);
  const project = typeof view === "object" ? library.projects.find((item) => item.id === view.projectId) : undefined;
  const editingProject = library.projects.find((item) => item.id === projectDialog?.id);
  const defaults = !selected && ignoredDefaults !== threadId ? projectDefaults(project) : [];
  const activeThread: ChatThread = selected || { id: threadId, exchanges: [], projectId: project?.id,
    draft: defaults.length ? { ...blankDraft, files: defaults } : undefined };
  const actionThread = library.threads.find((thread) => thread.id === actionsId);
  const taskThread = library.threads.find((thread) => thread.id === task?.threadId);
  const currentTask = task?.threadId === threadId;
  const exchanges = activeThread.exchanges;
  const draft = activeThread.draft || blankDraft;
  const busy = Boolean(pending) || reading || loading || saving;
  const archived = selected?.archived || view === "archive";
  const allFiles = chatFiles(exchanges, draft.files);
  const files = allFiles.filter((file) => !activeThread.excludedFiles?.includes(fileKey(file)));
  const plan = chatContextPlan(exchanges, draft.text.trim() || genericQuestion, files);
  const lookup = parseRegistryRequest(draft.text);
  const useExcerpts = plan.tooLarge && Boolean(draft.text.trim()) && !lookup && files.length > 0;
  const excerptPlan = useExcerpts ? chatContextPlan(exchanges, draft.text.trim() + excerptInstruction,
    [{ name: "", path: "", sha256: "", encodedBytes: excerptBudget }]) : undefined;
  const warnings = files.flatMap((f) => (f.warnings || []).map((w) => f.name + " · " + w));
  const missingFiles = exchanges.filter((e) => e.files.length > (e.fileReferences?.length || 0));
  const canRead = () => mounted.current && attachmentsAllowed && !networkAccessIsPaused();

  useEffect(() => () => {
    const id = request.current;
    request.current = null;
    if (reader.current) reader.current.abort();
    else if (id) void cancelIntelligenceRequest(id).catch(() => undefined);
  }, []);
  useEffect(() => {
    const element = conversation.current;
    if (element && (pending?.answer ? element.scrollHeight - element.scrollTop - element.clientHeight < 120 : true)) element.scrollTop = element.scrollHeight;
  }, [threadId, exchanges.length, pending]);
  useEffect(() => {
    const element = conversation.current;
    const target = inlineTask.current;
    if (currentTask && element && target) element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top;
  }, [currentTask, taskBusy]);

  const selectThread = (id: string, nextView?: ChatListView) => {
    if (nextView) { setView(nextView); setSearch(""); }
    setThreadId(id);
    setVerification(undefined);
    setError("");
    setNotice("");
    setHistoryOpen(false);
    setShowSources(false);
  };
  const openView = (nextView: ChatListView, next = library) => {
    selectThread(filterChats(next, nextView, "")[0]?.id || crypto.randomUUID(), nextView);
  };
  const newThread = () => {
    selectThread(crypto.randomUUID(), view === "archive" ? "recent" : view);
    requestAnimationFrame(() => composer.current?.focus());
  };
  const updateDraft = (changes: { text?: string; files?: ChatFileReference[] }) => {
    setError("");
    setNotice("");
    if (changes.files) setIgnoredDefaults(threadId);
    edit(activeThread, changes);
  };
  const saveFolder = async () => {
    if (!projectDialog || !projectDialog.name.trim() || saving) return;
    const folder = { id: projectDialog.id || crypto.randomUUID(), name: projectDialog.name };
    try {
      const next = await commit((current) => saveProject(current, folder, !projectDialog.id));
      setProjectDialog(undefined);
      if (!projectDialog.id) openView({ projectId: folder.id }, next);
    } catch (reason) { setDialogError(messageOf(reason)); }
  };
  const changeThread = async (thread: ChatThread, patch: Pick<ChatThread, "projectId" | "archived" | "title">) => {
    try {
      const next = await commit((current) => {
        if (patch.projectId && !current.projects.some((p) => p.id === patch.projectId)) throw new Error("Папка была удалена.");
        return { ...current, threads: current.threads.map((entry) => entry.id === thread.id ? { ...entry, ...patch } : entry) };
      });
      setActionsId(undefined);
      const updated = next.threads.find((entry) => entry.id === thread.id);
      if (!updated || patch.archived) {
        if (thread.id === threadId) openView(view, next);
      } else selectThread(updated.id, viewFor(updated));
    } catch (reason) { setDialogError(messageOf(reason)); }
  };
  const removeThread = async () => {
    if (!confirmRemoval) return;
    const next = await commit((current) => deleteChat(current, confirmRemoval));
    if (task?.threadId === confirmRemoval) task.onDismiss?.();
    setConfirmRemoval(undefined);
    if (confirmRemoval === threadId) openView(view, next);
  };

  const withFiles = async (operation: () => Promise<void>) => {
    setReading(true);
    setError("");
    setDialogError("");
    try { await operation(); }
    catch (e) {
      if (mounted.current) {
        reportChangedFile(e);
        if (projectDialog) setDialogError(messageOf(e));
        else setError(messageOf(e));
      }
    } finally { if (mounted.current) setReading(false); }
  };
  const addToDraft = async (target: ChatThread, added: readonly ChatFileReference[]) => {
    const next = uniqueFiles([...(target.draft?.files || []), ...added]);
    if (next.length > fileLimit) throw new Error("К сообщению можно приложить до пяти файлов.");
    const keys = new Set(added.map(fileKey));
    if (target.excludedFiles?.some((key) => keys.has(key))) {
      await commit((current) => ({ ...current, threads: current.threads.map((t) => t.id !== target.id ? t :
        { ...t, excludedFiles: t.excludedFiles?.filter((key) => !keys.has(key)) }) }));
    }
    edit(target, { files: next });
  };
  const changeProjectFiles = async (id: string, change: (refs: ChatFileReference[]) => ChatFileReference[]) => {
    await commit((current) => ({ ...current, projects: current.projects.map((p) => p.id !== id ? p : updateProjectFiles(p, change(p.files || []))) }));
  };
  const setProjectDefaults = async (target: ChatProject, refs: readonly ChatFileReference[]) => {
    const keys = new Set(refs.map(fileKey));
    if (keys.size > fileLimit) throw new Error("Выберите до пяти файлов для новых чатов.");
    await commit(current => ({ ...current, projects: current.projects.map(p => {
      if (p.id !== target.id) return p;
      const files = uniqueFiles([...(p.files || []), ...refs]);
      return { ...p, files, defaultFileKeys: [...keys] };
    }) }));
  };
  const attachFiles = (targetProject?: ChatProject) => withFiles(async () => {
    const paths = [...new Set(await chooseOpenPaths(targetProject ? "Материалы проекта" : "Вложения для чата", fileTypes))];
    if (!paths.length || !canRead()) return;
    if (!targetProject && paths.length > fileLimit) throw new Error("К сообщению можно приложить до пяти файлов.");
    const added = (await read(paths, canRead)).map(referenceFor);
    if (targetProject) await changeProjectFiles(targetProject.id, (refs) => uniqueFiles([...refs, ...added]));
    else await addToDraft(activeThread, added);
  });
  const toggleSource = (file: ChatFileReference, include: boolean) => withFiles(async () => {
    const key = fileKey(file);
    if (!selected && !include) {
      updateDraft({ files: draft.files.filter(item => fileKey(item) !== key) });
      return;
    }
    if (!allFiles.some((item) => fileKey(item) === key)) {
      if (include) await addToDraft(activeThread, [file]);
      return;
    }
    await commit((current) => ({ ...current, threads: current.threads.map((t) => {
      if (t.id !== threadId) return t;
      const excluded = new Set(t.excludedFiles);
      if (include) excluded.delete(key); else excluded.add(key);
      return { ...t, excludedFiles: [...excluded] };
    }) }));
  });
  const locateSource = (file: ChatFileReference) => withFiles(async () => {
    const path = await chooseOpenPath("Укажите прежний документ", fileTypes);
    if (!path) return;
    const [doc] = await read([{ ...file, path }], canRead);
    const updated = referenceFor(doc);
    setChangedFiles(keys => keys.filter(key => key !== fileKey(updated)));
    const swap = (list: ChatFileReference[]) => list.map((item) => fileKey(item) === fileKey(file) ? updated : item);
    await commit((current) => ({ ...current,
      projects: current.projects.map((p) => p.id === project?.id && p.files ? { ...p, files: swap(p.files),
        defaultFileKeys: p.defaultFileKeys?.map(k => k === fileKey(file) ? fileKey(updated) : k) } : p),
      threads: current.threads.map((t) => t.id !== threadId ? t : { ...t,
        draft: t.draft && { ...t.draft, files: swap(t.draft.files) },
        excludedFiles: t.excludedFiles?.map((key) => key === fileKey(file) ? fileKey(updated) : key),
        exchanges: t.exchanges.map((e) => e.fileReferences ? { ...e, fileReferences: swap(e.fileReferences),
          sentFileKeys: e.sentFileKeys?.map(key => key === fileKey(file) ? fileKey(updated) : key) } : e),
      }),
    }));
  });
  const restoreLegacy = (exchange: ChatExchange) => withFiles(async () => {
    const paths = await chooseOpenPaths("Выберите исходные вложения чата", fileTypes);
    if (!paths.length) return;
    const refs = (await read(paths, canRead)).map(referenceFor);
    if (!sameChatFiles(exchange.files, refs.map((f) => f.name))) throw new Error("Выберите все файлы из этого сообщения.");
    if (exchange.fileReferences?.some((f) => !refs.some((ref) => ref.name === f.name && ref.sha256 === f.sha256))) throw new Error("Один из документов изменён.");
    await commit((current) => ({ ...current, threads: current.threads.map((t) => t.id !== threadId ? t :
      { ...t, exchanges: t.exchanges.map((e) => e.id === exchange.id ? { ...e, fileReferences: refs } : e) }) }));
  });
  const returnTarget = (id: string) => {
    const current = latest.current.threads.find((t) => t.id === id);
    if (!current && id === threadId && !selected && !archived) return activeThread;
    if (!current || current.archived) throw new Error("Исходный чат удалён или в архиве.");
    return current;
  };
  const returnText = async (id: string, value: string) => {
    const target = returnTarget(id);
    const text = [target.draft?.text, value].filter(Boolean).join("\n\n");
    if (text.length > chatInputLimit) throw new Error("Сообщение слишком большое. Сократите текст в чате.");
    edit(target, { text });
    selectThread(id, viewFor(target));
    requestAnimationFrame(() => composer.current?.focus());
  };
  const returnFile = async (id: string, file: ChatFileReference) => {
    const [doc] = await read([file], canRead);
    const target = returnTarget(id);
    await addToDraft(target, [referenceFor(doc)]);
    selectThread(id, viewFor(target));
  };
  const stop = async () => {
    const id = request.current;
    if (!id) return;
    request.current = null;
    setPending(undefined);
    if (reader.current) {
      reader.current.abort();
      reader.current = undefined;
      setNotice("Чтение остановлено. Сообщение сохранено.");
      requestAnimationFrame(() => composer.current?.focus());
      return;
    }
    try { await cancelIntelligenceRequest(id); setNotice("Запрос остановлен. Сообщение сохранено."); }
    catch { setError("Не удалось остановить запрос на стороне модели. Сообщение сохранено."); }
    composer.current?.focus();
  };
  useEffect(() => {
    if (!modelReady && request.current) void stop();
  }, [modelReady]);

  // A retry can target a different service from the original question. Earlier
  // answers may also quote files that have since been unchecked in Sources.
  const deliveryCurrent = delivery && modelReady && delivery.profile === profile && !archived
    && delivery.thread.id === threadId && delivery.thread.draft?.revision === draft.revision
    && sameChatFiles(selectedChatFiles(delivery.thread).map(fileKey), files.map(fileKey))
    && sameChatFiles(delivery.thread.exchanges.map(item => item.id), exchanges.map(item => item.id));
  const deliveryOwner = useRef(delivery);
  deliveryOwner.current = deliveryCurrent ? delivery : undefined;
  const closeDelivery = () => { deliveryOwner.current = undefined; setDelivery(undefined); };
  useEffect(() => {
    if (delivery && !deliveryCurrent) setDelivery(undefined);
  }, [delivery, deliveryCurrent]);

  const send = async (thread = activeThread, approved = false) => {
    let source = thread.draft;
    const attached = selectedDraftFiles(thread);
    if (busy || archived || taskBusy || request.current || !source || (!source.text.trim() && !attached.length)) return;
    if (!modelReady) { onConfigureModel(); return; }
    const local = parseRegistryRequest(source.text);
    if (local) {
      setError("");
      setNotice("");
      chatToolsRef.current?.open("search", local);
      return;
    }
    if (!selected && thread.id === threadId && !source.revision) source = edit(thread, {});
    const revision = source.revision;
    const question = source.text.trim() || genericQuestion;
    const refs = selectedChatFiles(thread);
    const predicted = chatContextPlan(thread.exchanges, question, refs);
    if (predicted.tooLarge && (!source.text.trim() || !refs.length)) {
      setError("Текст с вложениями превышает 96 КБ. Выберите меньше источников или разберите материалы по частям.");
      return;
    }
    if (!approved && profile.scope !== "local" && (refs.length || thread.exchanges.some(entry => entry.files.length))) {
      setDelivery({ profile, thread: { ...thread, draft: source } });
      return;
    }
    const id = crypto.randomUUID();
    try {
      setError("");
      setNotice("");
      request.current = id;
      const start = performance.now();
      setPending({ question, files: attached.map(file => file.name), answer: "", stage: "Готовлю запрос", start });
      const stage = (value: string) => {
        if (request.current === id) setPending(prev => prev ? { ...prev, stage: value } : prev);
      };
      reader.current = new AbortController();
      const docs = await readChatDocuments(refs, () => canRead() && request.current === id, {
        cache, signal: reader.current.signal, progress: (n, total) => stage("Проверяю файл " + n + " из " + total),
      });
      if (request.current !== id) return;
      reader.current = undefined;
      const currentFiles = docs.map(referenceFor);
      const measured = chatContextPlan(thread.exchanges, question, currentFiles);
      if (measured.tooLarge !== predicted.tooLarge || measured.omitted > predicted.omitted) {
        await commit((current) => ({ ...current, threads: current.threads.map((item) => item.id === thread.id
          ? refreshChatFiles(item, currentFiles) : item) }));
        throw new Error("Размер источников уточнён. Проверьте объём истории и выбранные файлы.");
      }
      if (measured.tooLarge) {
        stage("Ищу фрагменты во всех выбранных документах");
        await new Promise(resolve => setTimeout(resolve, 0));
        if (request.current !== id) return;
      }
      const excerpts = measured.tooLarge ? selectChatExcerpts(question, docs) : undefined;
      const latestQuestion = chatMessageWithFiles(excerpts ? question + excerptInstruction : question, excerpts?.prompts || docs.map(filePrompt));
      const turns = buildChatTurns(thread.exchanges, latestQuestion, () => undefined);
      if (excerpts) setPending(prev => prev ? { ...prev, stage: "Модель готовит ответ по выборке", excerpts: excerpts.prompts } : prev);
      else stage("Модель готовит ответ");
      const result = await runIntelligenceChat(profile, turns, apiKey, id, (chunk) => {
        if (request.current === id) setPending((prev) => prev ? { ...prev, answer: prev.answer + chunk } : prev);
      });
      if (request.current !== id) return;
      const parsed = parseChatAnswer(result.text, tools, result.truncated);
      if (!parsed.text && !parsed.actions.length) throw new Error("Модель вернула пустой ответ. Уточните запрос.");
      const answer = parsed.text || "Можно продолжить в инструменте СБК.";
      const requestedDraft = requestedChatDraft(question);
      const actions = requestedDraft ? [...new Set(["draft-" + requestedDraft, ...parsed.actions])].slice(0, 3) : parsed.actions;
      const fileReferences = attached;
      const exchange: ChatExchange = { id, question, answer, files: fileReferences.map((f) => f.name), fileReferences, sentFileKeys: refs.map(fileKey), actions, excerpts: excerpts?.sources, excerptBytes: excerpts?.budget,
        elapsedMs: Math.round(performance.now() - start), truncated: result.truncated };
      setPending(undefined);
      const updated = await commit((current) => {
        const existing = current.threads.find((item) => item.id === thread.id);
        if (!existing || existing.archived) return current;
        const next = refreshChatFiles({ ...existing, exchanges: [...existing.exchanges, exchange] }, currentFiles);
        if (existing.draft?.revision === revision) delete next.draft;
        return { ...current, threads: [next, ...current.threads.filter((item) => item.id !== next.id)] };
      }).catch(() => undefined);
      if (!updated || !updated.threads.some((t) => t.id === thread.id && !t.archived)) {
        setUnsaved(exchange);
        if (updated) openView("recent", updated);
      }
    } catch (reason) {
      if (request.current === id) { reportChangedFile(reason); setError(messageOf(reason)); }
    } finally {
      if (request.current === id) {
        request.current = null;
        reader.current = undefined;
        setPending(undefined);
        requestAnimationFrame(() => composer.current?.focus());
      }
    }
  };

  // Editing or retrying forks at the selected message. The original, including
  // any later clarifications and the current unsent draft, stays recoverable.
  const branch = async (index: number, retry: boolean) => {
    if (branching.current || busy || taskBusy || archived || !mounted.current) return;
    const item = exchanges[index];
    const fork: ChatThread = {
      id: crypto.randomUUID(), projectId: activeThread.projectId, exchanges: exchanges.slice(0, index),
      title: (retry ? "Повтор · " : "Правка · ") + threadName(activeThread).slice(0, 88),
      excludedFiles: activeThread.excludedFiles,
      draft: { text: item.question, files: item.fileReferences || [], revision: crypto.randomUUID() },
    };
    branching.current = true;
    try {
      await commit((current) => {
        const origin = current.threads.find((t) => t.id === threadId);
        if (!origin || origin.archived) throw new Error("Чат удалён или в архиве.");
        return { ...current, threads: [{ ...fork, projectId: origin.projectId }, ...current.threads] };
      });
      selectThread(fork.id);
      if (retry && canRepeatWithSources(item, fork)) await send(fork);
      else {
        setNotice(retry ? "Проверьте состав источников перед повторной отправкой. Исходная переписка сохранена."
          : "Редактируете копию. Исходная переписка сохранена.");
        requestAnimationFrame(() => composer.current?.focus());
      }
    } catch (e) { setError(messageOf(e)); }
    finally { branching.current = false; }
  };
  const prepare = (destination?: IntelligenceDestination) => withFiles(async () => {
    if (lookup) throw new Error("Для подготовки черновика замените команду поиска описанием задачи.");
    const messages = draftMessages(exchanges, draft.text);
    if (!files.length && !messages.length) throw new Error("Опишите задачу или выберите документы.");
    const documents = await read(files, canRead);
    if (!mounted.current) return;
    setShowSources(false);
    if (!destination) onAnalyzeDocuments?.(documents, messages);
    else onPrepareDraft(threadId, destination, messages[messages.length - 1] || "", documents, messages);
  });
  const verifyExcerpts = (exchange: ChatExchange) => withFiles(async () => {
    const byKey = new Map(allFiles.map(f => [fileKey(f), f]));
    const refs = exchange.sentFileKeys?.map(k => byKey.get(k)).filter((f): f is ChatFileReference => Boolean(f));
    if (!refs?.length || refs.length !== exchange.excerpts?.length) throw new Error("Подключите прежние файлы в источниках.");
    const docs = await read(refs, canRead);
    const selection = selectChatExcerpts(exchange.question, docs, exchange.excerptBytes ?? excerptBudget);
    if (JSON.stringify(selection.sources) !== JSON.stringify(exchange.excerpts)) {
      throw new Error("Выборка изменилась. Сверьте ответ с оригиналами по указанным ссылкам.");
    }
    if (mounted.current) setVerification({ id: exchange.id, prompts: selection.prompts });
  });
  const switchTool = (id: string) => chatToolsRef.current?.open(id);
  const closeMenu = (element: HTMLElement) => element.closest("details")?.removeAttribute("open");
  const sourceSummary = [files.length ? "Выбрано " + files.length : "", files.length < allFiles.length ?
    "Исключены " + allFiles.filter((file) => !files.includes(file)).map((file) => file.name).join(", ") : ""].filter(Boolean).join(" · ");

  return <section className="iw-chat" aria-label="Чат с ИИ">
    <ChatHistory library={library} view={view} selectedId={threadId} open={historyOpen} disabled={busy}
      search={search} onSearch={setSearch} onView={openView} onNewChat={newThread}
      onNewProject={() => { setProjectDialog({name:""}); setDialogError(""); }}
      onProject={(folder) => { setProjectDialog({ id: folder.id, name: folder.name }); setDialogError(""); }}
      onThread={(thread) => selectThread(thread.id)} onActions={(thread) => { setDialogError(""); setActionsId(thread.id); }} />
    <div className="iw-chat-main">
      <div className="iw-chat-toolbar">
        <button type="button" className="secondary iw-chat-history-toggle" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>История</button>
        <span className="iw-chat-title"><ToolIcon name="intelligence" width={17} height={17} />{selected ? threadName(selected) : archived ? "Архив чатов" : project?.name || "Новый чат"}</span>
        {selected && <button type="button" className="secondary iw-chat-heading-actions" aria-label="Действия с открытым чатом"
          disabled={busy} onClick={() => { setDialogError(""); setActionsId(selected.id); }}>⋯</button>}
      </div>
      <div className="iw-chat-transcript" ref={conversation} role="log" aria-label="Переписка" tabIndex={0}>
        {!exchanges.length && !pending && !archived && <div className="iw-chat-empty">
          <span className="iw-chat-emblem"><ToolIcon name="intelligence" /></span>
          <h2>С чего начнём?</h2>
          <p>{modelReady ? "Задайте вопрос, приложите документы или выберите инструмент." : "Напишите первое сообщение. Текст сохранится при подключении модели."}</p>
          {!draft.text && modelReady && <div className="iw-chat-starters">
            <button type="button" className="secondary" disabled={busy} onClick={() => { updateDraft({ text: "Разбери материалы закупки. Назови сроки, требования и документы для подачи." }); composer.current?.focus(); }}><ToolIcon name="procurement" />Разобрать закупку</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => { updateDraft({ text: "Помоги составить коммерческое предложение. Какие данные ещё нужны?" }); composer.current?.focus(); }}><ToolIcon name="proposals" />Составить КП</button>
          </div>}
        </div>}
        {archived && !exchanges.length && <p className="iw-chat-empty">{draft.text || (selected ? "Черновик" : "Архив пуст")}</p>}
        {exchanges.map((exchange, index) => <div className="iw-chat-exchange" key={exchange.id}>
          <div className="iw-chat-question"><span className="iw-chat-author">Вы</span><div>{exchange.question}</div>
            {exchange.files.length > 0 && <><ul className="iw-chat-file-names">{exchange.files.map((file, i) => <li key={i}>{file}</li>)}</ul>
              {missingFiles.includes(exchange) && !archived && modelReady && <button type="button" className="secondary iw-chat-restore-files" disabled={busy || !attachmentsAllowed} onClick={() => void restoreLegacy(exchange)}>Подключить исходники</button>}</>}
            {!archived && <div className="iw-chat-utilities"><button type="button" disabled={busy || taskBusy} title="Изменить в копии чата" onClick={() => void branch(index, false)}>Изменить</button></div>}
          </div>
          <div className="iw-chat-answer"><span className="iw-chat-author"><ToolIcon name="intelligence" width={16} height={16} />Помощник СБК</span><ChatAnswer text={exchange.answer} />
            {exchange.excerpts && <CitationNotice exchange={exchange} />}
            {exchange.excerpts && <details className="iw-chat-excerpts">
              <summary>Фрагменты из файлов · {exchange.excerpts.length}</summary>
              {verification?.id === exchange.id ? <ExcerptList prompts={verification.prompts} /> : <>
                {exchange.excerpts.map(item => <p key={item.name}><strong>{item.name}</strong><br/>{item.locators.join(" · ")}</p>)}
                {attachmentsAllowed && !archived && <button type="button" className="secondary" disabled={busy || taskBusy}
                  onClick={() => void verifyExcerpts(exchange)}>Сверить фрагменты с файлами</button>}
              </>}
            </details>}
            {exchange.truncated && <p className="help-text">Ответ достиг предела модели. Попросите продолжить.</p>}
            <div className="iw-chat-utilities">
              {exchange.elapsedMs !== undefined && <span>{(exchange.elapsedMs / 1000).toLocaleString("ru", { maximumFractionDigits: 1 })} с</span>}
              <button type="button" disabled={clipboard.pending} onClick={() => void clipboard.copy(exchange.answer, { id: exchange.id })}>{clipboard.copied && clipboard.id === exchange.id ? "Скопировано" : "Копировать"}</button>
              {modelReady && !archived && <button type="button" disabled={busy || taskBusy} title="Повторить запрос в копии чата" onClick={() => void branch(index, true)}>Повторить</button>}
            </div>
            {modelReady && !archived && exchange.actions.length > 0 && <div className="iw-chat-actions">
              {exchange.actions.map((action) => {
                const tool = action === "search" ? {id: "search", label: "Поиск по реестрам"} : tools.find(({ id }) => id === action);
                const destination = chatDraftDestinations.find((candidate) => "draft-" + candidate === action);
                if (!tool && !destination) return null;
                return <button type="button" className="secondary" key={action} disabled={busy || taskBusy || Boolean(destination && lookup)}
                  onClick={() => tool ? switchTool(tool.id) : void prepare(destination)}>
                  {destination ? draftActionLabel[destination] : "Открыть «" + tool?.label + "»"} <ToolIcon name="arrow-right" />
                </button>;
              })}
            </div>}
          </div>
        </div>)}
        {modelReady && currentTask && !archived && <div ref={inlineTask}>{task?.content}</div>}
        {pending && <div className="iw-chat-exchange">
          <div className="iw-chat-question"><span className="iw-chat-author">Вы</span><div>{pending.question}</div>
            {pending.files.length > 0 && <ul className="iw-chat-file-names">{pending.files.map((file, i) => <li key={i}>{file}</li>)}</ul>}
          </div>
          <div className="iw-chat-answer"><span className="iw-chat-author"><ToolIcon name="intelligence" width={16} height={16} />Помощник СБК</span>
            {pending.answer ? <div className="iw-chat-answer-text">{pending.answer.replace(/\[\[СБК:[^\n]*$/gimu,"")}</div>
              : <Waiting start={pending.start} stage={pending.stage} />}
            {pending.excerpts && <details className="iw-chat-excerpts">
              <summary>Посмотреть фрагменты · {pending.excerpts.length}</summary>
              <ExcerptList prompts={pending.excerpts} />
            </details>}
          </div>
        </div>}
      </div>
      {archived ? <footer className="iw-chat-archived">{selected && <><span>Чат в архиве</span><button type="button" className="secondary" disabled={busy} onClick={() => void changeThread(selected, { archived: false })}>Вернуть из архива</button></>}</footer> : <form className="iw-chat-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <div className="iw-chat-alerts">
          {storageError && <p className="iw-chat-error" role="alert">{storageError}</p>}
          {clipboard.failed && !showSources && exchanges.some(item => item.id === clipboard.id) && <p className="iw-chat-error" role="alert">{manualCopyHint}</p>}
          {error && !showSources && <p className="iw-chat-error" role="alert">{error}</p>}
          {notice && <p className="iw-chat-scope" role="status">{notice}</p>}
          {taskBusy && task && !currentTask && <div className="iw-chat-actions">
            <span>Идёт разбор в другом чате.</span>
            {taskThread && <button className="secondary" type="button" onClick={() => selectThread(taskThread.id, viewFor(taskThread))}>Вернуться к разбору</button>}
            {task.onCancel && <button className="secondary" type="button" onClick={task.onCancel}>Остановить разбор</button>}
          </div>}
          {modelReady && lookup && <p className="iw-chat-scope">Поиск по рабочей папке. Текст и вложения останутся на компьютере.</p>}
          {!pending && modelReady && !lookup && (allFiles.length > 0 || Boolean(project?.files?.length)) && <div className="iw-chat-context">
            <button type="button" className="secondary" disabled={busy} onClick={() => { setError(""); setShowSources(true); }}>Источники{files.length ? " · " + files.length : ""}</button>
            {allFiles.length > files.length && <span>{sourceSummary}</span>}
            {!allFiles.length && <span>В проекте файлов — {project?.files?.length}. Выберите нужные.</span>}
          </div>}
          {missingFiles.length > 0 && <p className="iw-chat-error">Не подключены исходники из старой переписки — {missingFiles.flatMap((e) => e.files).join(", ")}.</p>}
          {!pending && !lookup && warnings.length > 0 && <details className="iw-chat-scope"><summary>Особенности распознавания · {warnings.length}</summary>{warnings.map((warning, index) => <div key={index}>{warning}</div>)}</details>}
          {!pending && modelReady && !lookup && plan.tooLarge && <div className="iw-chat-scope" role="status">
            {useExcerpts ? "Ищу по всем выбранным файлам. Модель получит только подходящие фрагменты."
              : "Вложения занимают " + Math.ceil(plan.bytes / 1000) + " КБ при лимите 96 КБ. Задайте вопрос для поиска по файлам."}{" "}
            {onAnalyzeDocuments && <button type="button" className="secondary" disabled={busy || taskBusy} onClick={() => void prepare()}>Разобрать по частям</button>}
          </div>}
          {!pending && modelReady && !lookup && (!plan.tooLarge || useExcerpts) && (excerptPlan || plan).omitted > 0 &&
            <p className="iw-chat-scope" role="status">Из начала переписки могут не войти пары сообщений · {(excerptPlan || plan).omitted}.</p>}
        </div>
        {!pending && draft.files.length > 0 && <ul className="iw-chat-attachments" aria-label="Вложения">
          {draft.files.map((file) => <li key={fileKey(file)}><span title={file.name}>{file.name}{files.includes(file) ? "" : " · исключён"}</span>
            <button type="button" disabled={busy} aria-label={"Убрать " + file.name} onClick={() => updateDraft({ files: draft.files.filter((f) => fileKey(f) !== fileKey(file)) })}>×</button></li>)}
        </ul>}
        {!pending && <textarea ref={composer} value={draft.text} readOnly={busy} maxLength={chatInputLimit} rows={2}
          aria-label="Сообщение для ИИ" placeholder="Напишите сообщение…" onChange={(event) => updateDraft({ text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
          }} />}
        <div className="iw-chat-composer-actions">
          {pending ? <span className="iw-chat-scope">При остановке вопрос и файлы останутся в черновике.</span> : modelReady ? <>
            <button type="button" className="secondary" disabled={busy || !attachmentsAllowed || draft.files.length >= fileLimit}
              title={attachmentsAllowed ? "PDF, DOC, DOCX, XLSX" : "Связь с общей папкой приостановлена"} onClick={() => void attachFiles()}>{reading ? "Читаю файлы…" : <><ToolIcon name="plus" width={15} height={15} />Файлы</>}</button>
            <details ref={menuRef} className="iw-chat-menu iw-chat-tools" onKeyDown={(e) => {
              if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); }
            }}>
              <summary><ToolIcon name="dashboard" /> Инструменты</summary>
              <div className="iw-chat-menu-body">
                <strong>Подготовить черновик</strong>
                <div className="iw-chat-menu-grid">
                  {chatDraftDestinations.map((destination) => <button key={destination} type="button" className="secondary"
                    disabled={busy || taskBusy || Boolean(lookup)} onClick={(event) => { closeMenu(event.currentTarget); void prepare(destination); }}>{draftActionLabel[destination]}</button>)}
                </div>
                <strong>Открыть инструмент</strong>
                <div className="iw-chat-menu-grid">
                  <button type="button" className="secondary" disabled={busy || taskBusy} onClick={(event) => { closeMenu(event.currentTarget); switchTool("search"); }}>Поиск по реестрам</button>
                  {tools.map((tool) => <button key={tool.id} type="button" className="secondary" disabled={busy || taskBusy}
                    onClick={(event) => { closeMenu(event.currentTarget); switchTool(tool.id); }}>
                    <ToolIcon name={tool.id as ToolIconName} />{tool.label}
                  </button>)}
                </div>
              </div>
            </details>
          </> : <p id="iw-chat-model-required" className="iw-chat-scope">Для отправки подключите модель.</p>}
          {pending
            ? <button key="stop" type="button" className="secondary iw-chat-send" onClick={(event) => { event.preventDefault(); void stop(); }}>Остановить</button>
            : <button key="send" type="submit" className="primary iw-chat-send" disabled={busy || taskBusy || (modelReady && !lookup && plan.tooLarge && !useExcerpts) || (!draft.text.trim() && !selectedDraftFiles(activeThread).length)}
              aria-describedby={modelReady ? undefined : "iw-chat-model-required"}>{modelReady && lookup ? "Найти в базе" : "Отправить"} <ToolIcon name="arrow-right" /></button>}
        </div>
        {!pending && modelReady && !lookup && profile.scope !== "local" && <p className="iw-chat-scope">Получатель переписки и выбранных файлов · {profile.endpoint}</p>}
      </form>}
    </div>
    {modelReady && <ChatToolActions ref={chatToolsRef} threadId={threadId} exchanges={exchanges} text={draft.text}
      files={uniqueFiles([...files, ...project?.files || []])} disabled={busy || taskBusy || Boolean(archived)} onOpenTool={onOpenTool}
      onReturn={returnText} onReturnFile={returnFile} />}
    {deliveryCurrent && <ConfirmDialog title="Отправить материалы модели?"
      message={`Сервис ${profile.endpoint} получит сообщение${exchanges.length ? " и предыдущую переписку, где могут остаться цитаты из файлов" : ""}.`
        + (files.length ? " Выбранные файлы или их фрагменты: " + files.map(file => file.name).join(", ") + "." : "")}
      confirmLabel="Отправить" onClose={closeDelivery}
      onConfirm={() => {
        if (!mounted.current || deliveryOwner.current !== delivery) return;
        closeDelivery();
        void send(activeThread, true);
      }} />}
    {unsaved && <Dialog title="Ответ не сохранился в истории" width="600px" onClose={() => setUnsaved(undefined)}>
      <div className="dialog-body">
        <p>Проверьте доступ к истории и состояние чата. До закрытия окна можно скопировать ответ.</p>
        <ChatAnswer text={unsaved.answer} />
      </div>
      <footer className="dialog-actions">
        <button type="button" className="secondary" onClick={() => setUnsaved(undefined)}>Закрыть</button>
        {clipboard.failed && clipboard.id === unsaved.id && <p className="iw-chat-error" role="alert">{manualCopyHint}</p>}
        <button type="button" className="primary" disabled={clipboard.pending} onClick={() => void clipboard.copy(unsaved.answer, { id: unsaved.id })}>{clipboard.copied && clipboard.id === unsaved.id ? "Скопировано" : "Скопировать ответ"}</button>
      </footer>
    </Dialog>}
    {showSources && <ChatSources key={threadId} changedFiles={changedFiles} files={allFiles} selected={files} projectFiles={project?.files || []} error={error} disabled={busy}
      onRead={attachmentsAllowed ? (file, display) => withFiles(async () => {
        const [doc] = await read([file], canRead);
        setChangedFiles(keys => keys.filter(key => key !== fileKey(file)));
        display(filePrompt(doc).text);
      }) : undefined}
      onShare={project && files.length && files.length <= fileLimit ? () => withFiles(async () => {
        await setProjectDefaults(project, files);
        setShowSources(false);
        setNotice("Эти файлы будут выбраны в новых чатах проекта «" + project.name + "».");
      }) : undefined}
      onClose={() => setShowSources(false)} onLocate={attachmentsAllowed ? locateSource : undefined} onToggle={toggleSource}
      onAnalyze={onAnalyzeDocuments && !taskBusy ? () => void prepare() : undefined} />}
    {projectDialog && <Dialog title={editingProject ? "Настройки проекта" : "Новый проект"} width="480px" onClose={() => setProjectDialog(undefined)} closeDisabled={saving || reading}>
      <form onSubmit={(event) => { event.preventDefault(); void saveFolder(); }}>
        <div className="dialog-body iw-chat-sources">
          <label>Название проекта<input autoFocus maxLength={100} value={projectDialog.name} onChange={(event) => setProjectDialog({ ...projectDialog, name: event.target.value })} required /></label>
          {editingProject && <>
            <h3>Материалы проекта</h3>
            <p className="help-text">Отметьте до пяти файлов для новых чатов. Они будут выбраны при отправке сообщения. В каждом чате выбор можно изменить в «Источниках». Изменения списка сохраняются сразу.</p>
            {editingProject.files?.map((file) => <div className="iw-chat-project-file" key={fileKey(file)}>
              <label title={file.path}>
                <input type="checkbox" checked={editingProject.defaultFileKeys?.includes(fileKey(file)) ?? false}
                  disabled={busy} onChange={(event) => {
                    const defaults = projectDefaults(editingProject);
                    const next = event.target.checked ? [...defaults, file] : defaults.filter(f => fileKey(f) !== fileKey(file));
                    setDialogError("");
                    void setProjectDefaults(editingProject, next).catch(reason => setDialogError(messageOf(reason)));
                  }} />
                <span>{file.name}</span>
              </label>
              <button type="button" className="secondary" disabled={busy} onClick={() => void changeProjectFiles(editingProject.id, (refs) =>
                refs.filter((item) => fileKey(item) !== fileKey(file))).catch((e) => setDialogError(messageOf(e)))}>Убрать из проекта</button>
            </div>)}
            {modelReady && <button type="button" className="secondary" disabled={busy || !attachmentsAllowed} onClick={() => void attachFiles(editingProject)}>Добавить материалы</button>}
            <button type="button" className="secondary iw-project-delete" disabled={busy} onClick={() => { setProjectDialog(undefined); setDeleteFolder(editingProject); }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7" />
              </svg>
              Удалить проект…
            </button>
          </>}
          {dialogError && <p role="alert">{dialogError}</p>}
        </div>
        <footer className="dialog-actions"><button type="button" className="secondary" disabled={busy} onClick={() => setProjectDialog(undefined)}>Закрыть</button>
          <button type="submit" className="primary" disabled={busy || !projectDialog.name.trim()}>{editingProject ? "Сохранить название" : "Создать проект"}</button></footer>
      </form>
    </Dialog>}
    {deleteFolder && <ConfirmDialog title="Удалить проект?" message={"Переписки и черновики из «" + deleteFolder.name + "» перейдут в «Чаты». Архивные останутся в архиве. Список материалов проекта исчезнет, сами файлы останутся на диске."}
      confirmLabel="Удалить проект" onClose={() => setDeleteFolder(undefined)} onConfirm={async () => {
        await commit((current) => removeProject(current, deleteFolder.id));
        if (project?.id === deleteFolder.id) setView("recent");
        setDeleteFolder(undefined);
      }} />}
    {actionThread && <ChatActionsDialog thread={actionThread} library={library} saving={saving} onClose={() => setActionsId(undefined)}
      error={dialogError} locked={Boolean(taskBusy && task?.threadId === actionThread.id)}
      onRename={(title) => void changeThread(actionThread, { title })} onMove={(projectId) => void changeThread(actionThread, { projectId })}
      onArchive={() => void changeThread(actionThread, { archived: !actionThread.archived })}
      onDelete={() => { setConfirmRemoval(actionThread.id); setActionsId(undefined); }} />}
    {confirmRemoval && <ConfirmDialog title="Удалить чат?" message="Переписка и черновик исчезнут из истории на этом компьютере. Восстановить их будет нельзя."
      confirmLabel="Удалить чат" onConfirm={removeThread} onClose={() => setConfirmRemoval(undefined)} />}
  </section>;
}
