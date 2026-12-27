import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/Dialog";
import { ChatActionsDialog, ChatHistory } from "./ChatHistory";
import { ChatSources } from "./ChatSources";
import { ChatToolActions } from "./ChatToolActions";
import { IntelligenceChat } from "./IntelligenceChat";
import { missingChatCitations } from "./chatCitations";
import type { ChatLibrary } from "./chatModel";
import type { ConnectionProfile } from "./connectionApi";

// Exercise the actual composer, history hook, ordered writes and file reader.
// Only persistence, native file dialogs and the model boundary are simulated.
const io = vi.hoisted(() => ({
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>, cursor: 0, changed: false,
  chat: vi.fn(), stop: vi.fn(), read: vi.fn(), choose: vi.fn(), prepare: vi.fn(), configure: vi.fn(),
  library: { threads: [], projects: [] } as ChatLibrary,
}));
vi.mock("react", async original => {
  const slot = () => io.slots[io.cursor++] ??= {};
  const memo = (create: () => unknown, deps: readonly unknown[]) => {
    const current = slot();
    if (!current.deps || current.deps.length !== deps.length || deps.some((v, i) => !Object.is(v, current.deps![i]))) {
      current.deps = deps;
      current.value = create();
    }
    return current.value;
  };
  return {
    ...await original<typeof import("react")>(),
    useState(initial: unknown) {
      const current = slot();
      if (!("value" in current)) current.value = typeof initial === "function" ? initial() : initial;
      return [current.value, (update: unknown) => {
        const next = typeof update === "function" ? update(current.value) : update;
        if (!Object.is(next, current.value)) { current.value = next; io.changed = true; }
      }];
    },
    useMemo: memo, useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const ref = memo(() => {
        io.effects.push(() => { ref.cleanup?.(); ref.cleanup = effect() || undefined; });
        return io.slots[io.cursor - 1];
      }, deps) as typeof io.slots[number];
    },
  };
});
vi.mock("./chatStore", async original => ({
  ...await original<typeof import("./chatStore")>(),
  async updateChatLibrary(_: string, change?: (state: ChatLibrary) => ChatLibrary) {
    if (change) io.library = structuredClone(change(structuredClone(io.library)));
    return structuredClone(io.library);
  },
}));
vi.mock("../../lib/networkDiagnostics", () => ({ networkAccessIsPaused: () => false, invoke: io.read }));
vi.mock("../../lib/files", () => ({ chooseOpenPaths: io.choose, chooseOpenPath: vi.fn() }));
vi.mock("./connectionApi", async original => ({
  ...await original<typeof import("./connectionApi")>(), runIntelligenceChat: io.chat, cancelIntelligenceRequest: io.stop,
}));

const local: ConnectionProfile = {
  id: "local", name: "Локальная модель", scope: "local", protocol: "ollama",
  endpoint: "http://127.0.0.1:11434", model: "qwen3:4b", timeoutSeconds: 30,
};
const remote: ConnectionProfile = { ...local, scope: "external", endpoint: "https://qa.example.test/v1" };
const file = { fileName: "Смета.pdf", extractedText: "Смета QA 900", sha256: "a".repeat(64), fragments: [], warnings: [] };
let props: Parameters<typeof IntelligenceChat>[0];
let tree: ReactNode;
type NodeProps = {
  className?: string; disabled?: boolean; children?: ReactNode; value?: string;
  onKeyDown?: (event: {key: string; shiftKey: boolean; nativeEvent: {isComposing: boolean}; preventDefault: () => void}) => void;
  onClick?: (event: unknown) => void; onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault(): void }) => void;
};
function nodes(root: ReactNode = tree): ReactElement<NodeProps>[] {
  if (Array.isArray(root)) return root.flatMap(item => nodes(item ?? null));
  if (!isValidElement<NodeProps>(root)) return [];
  return [root, ...nodes(root.props.children ?? null)];
}
function text(root: ReactNode = tree): string {
  if (Array.isArray(root)) return root.map(item => text(item ?? null)).join("");
  if (isValidElement<NodeProps>(root)) return text(root.props.children ?? null);
  return typeof root === "string" ? root : "";
}
function child<T>(component: (props: T) => ReactNode): T {
  return nodes().find(node => node.type === component)!.props as T;
}
function button(label: string) { return nodes().find(node => node.type === "button" && text(node) === label)!.props; }
function message() { return nodes().find(node => node.type === "textarea")!.props; }
async function flush() {
  for (let n = 0; n < 32; n++) {
    await Promise.resolve();
    if (io.changed) {
      io.cursor = 0; io.changed = false; tree = IntelligenceChat(props);
      for (const effect of io.effects.splice(0)) effect();
    }
  }
}
async function render(patch: Partial<typeof props> = {}) {
  props = { ...props, ...patch }; io.changed = true; await flush();
}
async function input(value: string) { message().onChange!({ target: { value } }); await flush(); }
async function click(label: string) { button(label).onClick!({ preventDefault() {}, currentTarget: { closest: () => null } }); await flush(); }
async function submit() {
  nodes().find(node => node.props.className === "iw-chat-composer")!.props.onSubmit!({ preventDefault() {} });
  await flush();
}
function unmount() {
  for (const slot of io.slots) slot.cleanup?.();
  io.effects = []; io.slots = [];
}
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => fn());
  io.library = { threads: [], projects: [] };
  io.choose.mockResolvedValue(["/synthetic/Смета.pdf"]);
  io.read.mockResolvedValue(file);
  io.stop.mockResolvedValue(undefined);
  io.chat.mockResolvedValue({ text: "Сумма из сметы 900.\n[[СБК:draft-proposals]]", truncated: false });
  props = { workspaceRoot: "/synthetic", profile: local, apiKey: "", tools: [], attachmentsAllowed: true,
    modelReady: true, onConfigureModel: io.configure, onOpenTool: vi.fn(), onPrepareDraft: io.prepare };
  await render();
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

describe("assistant chat handlers", () => {
  it.each([true, false])("discards obsolete clipboard responses after switching chats (success %s)", async ok => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve, reject) => { finish = () => ok ? resolve() : reject("unavailable"); });
    const writeText = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await input("Какая сумма?"); await submit();
    await input("Сколько позиций?"); await submit();
    const previous = io.library.threads[0];
    const copies = nodes().filter(node => node.type === "button" && text(node) === "Копировать");
    expect(copies).toHaveLength(2);
    for (const node of copies) node.props.onClick!({});
    await flush();
    expect(writeText).toHaveBeenCalledOnce();
    expect(button("Копировать").disabled).toBe(true);
    child(ChatHistory).onNewChat(); await flush();
    finish(); await flush();
    expect(text()).not.toContain("скопируйте вручную");
    child(ChatHistory).onThread(previous); await flush();
    expect(text()).not.toContain("скопируйте вручную");
    expect(text()).not.toContain("Скопировано");
    await click("Копировать");
    expect(text()).toContain("Скопировано");
    child(ChatHistory).onNewChat(); await flush();
    child(ChatHistory).onThread(previous); await flush();
    expect(text()).not.toContain("Скопировано");
  });

  it("clears prior clipboard success when a later copy fails and allows retry", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce("QA_PRIVATE_PATH").mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await input("Какая сумма?"); await submit();
    await click("Копировать");
    expect(text()).toContain("Скопировано");
    await click("Скопировано");
    expect(text()).not.toContain("Скопировано");
    expect(text()).toContain("скопируйте вручную");
    expect(text()).not.toContain("QA_PRIVATE_PATH");
    await click("Копировать");
    expect(text()).not.toContain("скопируйте вручную");
    expect(writeText).toHaveBeenCalledTimes(3);
    expect(io.chat).toHaveBeenCalledOnce();
  });

  it("keeps registry commands and their attachments out of inference, including both draft entry points", async () => {
    await render({ profile: remote });
    await click("Файлы");
    await input("Найди договор №12345");
    expect(text()).toContain("останутся на компьютере");
    const open = vi.fn();
    const ref = nodes().find(node => node.type === ChatToolActions)!.props as unknown as { ref: { current: unknown } };
    ref.ref.current = { open };
    io.read.mockClear();
    await submit();
    expect(open).toHaveBeenCalledWith("search", expect.objectContaining({ query: "12345" }));
    for (const action of ["Подготовить закупку", "Подготовить КП"]) {
      await click(action);
      expect(button(action).disabled).toBe(true);
    }
    expect(io.chat).not.toHaveBeenCalled();
    expect(io.read).not.toHaveBeenCalled();
    expect(io.prepare).not.toHaveBeenCalled();
  });

  it("requires disclosure before a remote file send or retry and preserves the local original", async () => {
    await input("Какая сумма?");
    await click("Файлы");
    await submit();
    expect(io.chat).toHaveBeenCalledOnce();
    expect(io.chat.mock.calls[0][1][0].content).toContain(file.extractedText);
    expect(JSON.stringify(io.chat.mock.calls[0][1])).not.toContain("/synthetic/");
    expect(io.library.threads[0].exchanges[0].answer).toBe("Сумма из сметы 900.");
    await render({ profile: remote });
    await click("Повторить");
    expect(io.chat).toHaveBeenCalledOnce();
    const confirmation = child(ConfirmDialog);
    expect(confirmation.message).toContain(remote.endpoint);
    expect(confirmation.message).toContain(file.fileName);
    confirmation.onClose(); await flush();
    confirmation.onConfirm(); await flush();
    expect(io.chat).toHaveBeenCalledOnce();
    expect(message().value).toBe("Какая сумма?");
    await submit();
    child(ConfirmDialog).onConfirm(); await flush();
    expect(io.chat).toHaveBeenCalledTimes(2);
    expect(io.chat.mock.calls[1][0]).toEqual(remote);
    expect(io.library.threads.map(t => t.exchanges.length)).toEqual([1, 1]);
  });

  it("keeps previously quoted material behind confirmation after the original file is deselected", async () => {
    await click("Файлы"); await submit();
    await click("Источники · 1");
    const sources = child(ChatSources);
    sources.onToggle(sources.selected[0], false);
    await flush(); child(ChatSources).onClose(); await flush();
    await render({ profile: remote });
    await input("Уточни срок");
    await submit();
    expect(io.chat).toHaveBeenCalledOnce();
    expect(child(ConfirmDialog).message).toContain("переписк");
    await render({ modelReady: false });
    expect(nodes().some(node => node.type === ConfirmDialog)).toBe(false);
    await render({ modelReady: true, profile: local });
    await submit();
    expect(JSON.stringify(io.chat.mock.calls[1][1])).not.toContain(file.extractedText);
  });

  it("rejects empty or interrupted replies without losing the draft, and ignores a late answer", async () => {
    await input("  "); await submit();
    expect(io.chat).not.toHaveBeenCalled();
    await render({ modelReady: false }); await input("Срок?"); await submit();
    expect(io.configure).toHaveBeenCalledOnce(); expect(io.chat).not.toHaveBeenCalled();
    await render({ modelReady: true });
    io.chat.mockResolvedValueOnce({ text: "  ", truncated: false });
    await submit(); expect(text()).toContain("пустой ответ"); expect(message().value).toBe("Срок?");
    let finish!: (value: unknown) => void;
    io.chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await submit(); await click("Остановить");
    expect(io.stop).toHaveBeenCalledWith(io.chat.mock.calls[1][3]);
    finish({ text: "Лишний ответ", truncated: false }); await flush();
    expect(message().value).toBe("Срок?"); expect(io.library.threads[0].exchanges).toHaveLength(0);
    await submit(); expect(io.library.threads[0].exchanges).toHaveLength(1);
  });

  it("distinguishes line breaks and composition from send, and coalesces double submission and retry", async () => {
    await input("Что входит в комплект?\n«Кабели» + 3% & НДС");
    const onKey = message().onKeyDown!, preventDefault = vi.fn();
    for (const [shiftKey, isComposing] of [[true, false], [false, true], [false, false], [false, false]]) {
      onKey({ key: "Enter", shiftKey, nativeEvent: { isComposing }, preventDefault });
    }
    await flush();
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(io.chat).toHaveBeenCalledOnce();
    expect(io.library.threads[0].exchanges[0].question).toContain("«Кабели» + 3% & НДС");
    const retry = button("Повторить").onClick!;
    retry({}); retry({}); await flush();
    expect(io.library.threads).toHaveLength(2);
    expect(io.library.threads.every(t => t.exchanges.length === 1)).toBe(true);
    expect(io.chat).toHaveBeenCalledTimes(2);
  });

  it("checks page references against excerpts and stops if the document has changed", async () => {
    const extractedText = "Срок поставки 30 дней. " + "Материалы закупки. ".repeat(4500);
    const large = { ...file, extractedText, fragments: [{ id: "p1", locator: "Страница 7", text: extractedText }] };
    io.read.mockResolvedValue(large);
    io.chat.mockResolvedValue({text: "30 дней [1, стр. 7] [1, стр. 77]", truncated: false});
    await click("Файлы");
    await input("Какой срок поставки?");
    await submit();
    await new Promise(resolve => setTimeout(resolve, 5)); await flush();
    const exchange = io.library.threads[0].exchanges[0];
    expect(exchange.excerpts?.[0].locators).toEqual(["Страница 7"]);
    expect(missingChatCitations(exchange.answer, exchange.excerpts!)).toEqual(["[1, стр. 77]"]);
    await click("Сверить фрагменты с файлами");
    expect(nodes().some(node => "prompts" in node.props)).toBe(true);
    io.read.mockResolvedValue({...large, sha256: "b".repeat(64)});
    await input("Ещё раз"); await submit();
    expect(text()).toContain("изменилось");
    expect(io.chat).toHaveBeenCalledOnce(); expect(message().value).toBe("Ещё раз");
  });

  it("recovers from cancelled, oversized and unreadable selections, including a scan without text", async () => {
    await input("Проверь комплект");
    io.choose.mockResolvedValueOnce([]).mockResolvedValueOnce(Array.from({ length: 6 }, (_, index) => "/qa/" + index + ".pdf"));
    await click("Файлы"); await click("Файлы");
    expect(io.read).not.toHaveBeenCalled();
    expect(text()).toContain("до пяти файлов");
    const longPath = "/qa/" + "Техническое задание/".repeat(20) + "Смета.pdf";
    io.choose.mockResolvedValue([longPath, longPath]);
    io.read.mockRejectedValueOnce(new Error("Нет доступа")).mockResolvedValueOnce({ ...file, extractedText: " " });
    await click("Файлы"); expect(text()).toContain("Нет доступа");
    await click("Файлы"); expect(text()).toContain("Распознайте документ");
    expect(io.chat).not.toHaveBeenCalled();
    await click("Файлы"); await click("Файлы");
    expect(message().value).toBe("Проверь комплект");
    expect(io.library.threads[0].draft?.files.map(i => i.path)).toEqual([longPath]);
    await submit();
    expect(io.chat).toHaveBeenCalledOnce();
    expect(JSON.stringify(io.chat.mock.calls[0][1])).not.toContain("/qa/");
  });

  it("moves a draft to a project, restores its archive after remount and deletes only the selected chat", async () => {
    await input("Закупка ламп");
    child(ChatHistory).onNewProject(); await flush();
    nodes().find(node => node.type === "input")!.props.onChange!({ target: { value: "Поставка" } }); await flush();
    nodes().find(node => node.type === "form" && !node.props.className)!.props.onSubmit!({ preventDefault() {} }); await flush();
    const project = io.library.projects[0], draft = io.library.threads[0];
    child(ChatHistory).onView("recent"); await flush();
    child(ChatHistory).onActions(draft); await flush();
    child(ChatActionsDialog).onMove(project.id); await flush();
    expect(message().value).toBe("Закупка ламп");
    child(ChatHistory).onActions(io.library.threads[0]); await flush();
    child(ChatActionsDialog).onArchive(); await flush();
    unmount(); await render();
    child(ChatHistory).onView("archive"); await flush();
    expect(text()).toContain("Закупка ламп");
    await click("Вернуть из архива");
    expect(child(ChatHistory).view).toEqual({ projectId: project.id });
    child(ChatHistory).onActions(io.library.threads[0]); await flush();
    child(ChatActionsDialog).onDelete(); await flush();
    await child(ConfirmDialog).onConfirm(); await flush();
    expect(io.library.threads).toHaveLength(0);
    expect(io.library.projects).toEqual([project]);
  });
});
