import { useEffect, useMemo, useRef, useState } from "react";
import { libraryQueue, updateChatLibrary } from "./chatStore";
import { writeDraft, type ChatDraft, type ChatLibrary, type ChatThread } from "./chatModel";

export function useChatLibrary(root: string, onOpen: (library: ChatLibrary, initial: boolean) => void) {
  const [library, setLibrary] = useState<ChatLibrary>({ threads: [], projects: [] });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [storageError, setStorageError] = useState("");
  const ref = useRef(library);
  const opened = useRef(onOpen);
  opened.current = onOpen;
  const mounted = useRef(false);
  const channel = useRef<BroadcastChannel | undefined>(undefined);
  const sequence = useRef(0);
  const failedEdit = useRef(false);

  const publish = (next: ChatLibrary) => {
    ref.current = next;
    if (mounted.current) setLibrary(next);
  };
  const writer = useMemo(() => libraryQueue(
    (change) => updateChatLibrary(root, change),
    (next) => {
      if (!mounted.current) return;
      failedEdit.current = false;
      publish(next);
      setStorageError("");
      channel.current?.postMessage("changed");
    },
    () => {
      failedEdit.current = true;
      if (mounted.current) setStorageError("Черновик не сохранился на компьютере. Скопируйте текст до закрытия.");
    },
  ), [root]);

  useEffect(() => {
    let active = true;
    let opening = true;
    mounted.current = true;
    const refresh = (initial = false) => {
      if (writer.busy() || failedEdit.current || (!initial && opening)) return;
      const ticket = ++sequence.current;
      void updateChatLibrary(root).then((next) => {
        if (!active || ticket !== sequence.current) return;
        opened.current(next, initial);
        publish(next);
        setStorageError("");
      }).catch(() => {
        if (active) setStorageError("Не удалось открыть историю чатов на этом компьютере.");
      }).finally(() => { if (active && initial) { opening = false; setLoading(false); } });
    };
    const sync = () => { if (document.visibilityState === "visible") refresh(); };
    if (typeof BroadcastChannel !== "undefined") {
      channel.current = new BroadcastChannel("sbk-chat:" + root);
      channel.current.onmessage = sync;
    }
    window.addEventListener("focus", sync);
    refresh(true);
    return () => {
      active = false;
      mounted.current = false;
      channel.current?.close();
      channel.current = undefined;
      window.removeEventListener("focus", sync);
    };
  }, [root, writer]);

  const edit = (original: ChatThread, patch: Partial<Pick<ChatDraft, "text" | "files">>) => {
    const current = ref.current.threads.find((thread) => thread.id === original.id);
    const before = current || original;
    const draft: ChatDraft = { text: "", files: [], ...before.draft, ...patch, revision: crypto.randomUUID() };
    sequence.current++;
    publish(writeDraft(ref.current, before, draft, !current));
    writer.edit(before, draft, !current);
    return draft;
  };

  const commit = async (change: (current: ChatLibrary) => ChatLibrary) => {
    sequence.current++;
    setSaving(true);
    try { return await writer.commit(change); }
    finally { if (mounted.current) setSaving(false); }
  };
  return { library, latest: ref, storageError, edit, loading, saving, commit, mounted };
}
