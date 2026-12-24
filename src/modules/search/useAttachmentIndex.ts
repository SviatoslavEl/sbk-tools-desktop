import { useEffect, useMemo, useRef, useState } from "react";
import { networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { watchWorkspaceRead } from "../../lib/workspaceRefresh";
import { initialProgress, scanSources, targets, withDocumentFields, type IndexCache } from "./attachments";
import { loadSearchIndex, type SearchEntry, type SearchTool } from "./index";

export function useAttachmentIndex(
  entries: SearchEntry[], replace: (entries: SearchEntry[]) => void, reload: () => void,
  scope: SearchTool | "all", archived: boolean, enabled: boolean, revision: number,
) {
  const running = useRef<AbortController | null>(null);
  const cache = useRef<IndexCache>(new Map());
  const original = useRef<SearchEntry[] | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [progress, update] = useState(initialProgress);
  const [message, notify] = useState("");
  const count = useMemo(() => targets(entries, archived).length, [entries, archived]);

  const cancel = () => {
    running.current?.abort();
    running.current = null;
    setIndexing(false);
  };
  useEffect(() => {
    cancel();
    update(initialProgress);
    notify("");
    original.current = null;
    cache.current.clear();
    return () => { running.current?.abort(); cache.current.clear(); };
  }, [scope, enabled, revision]);

  useEffect(() => {
    if (!enabled) return;
    const invalidate = () => {
      cancel();
      cache.current.clear();
      original.current = null;
      replace([]);
      reload();
    };
    window.addEventListener("sbk-workspace-access-invalidated", invalidate);
    return () => window.removeEventListener("sbk-workspace-access-invalidated", invalidate);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !entries.length) return;
    const base = original.current ?? entries;
    let first = true;
    const stop = watchWorkspaceRead(
      async () => {
        if (first) { first = false; return base; }
        return (await loadSearchIndex(scope)).entries;
      },
      next => {
        if (next === base) return;
        // Never keep indexed fragments across a deleted, edited or restricted record.
        if (next.length !== base.length || next.some((entry, i) => entry.tool !== base[i].tool ||
          entry.id !== base[i].id || entry.updatedAt !== base[i].updatedAt || entry.archived !== base[i].archived ||
          entry.restricted !== base[i].restricted)) {
          const refreshFiles = original.current !== null;
          cancel();
          cache.current.clear();
          original.current = null;
          replace(next);
          update(initialProgress);
          if (refreshFiles) void start(next);
        }
      },
      () => { cancel(); replace([]); reload(); },
    );
    return stop;
  }, [entries, enabled, scope, archived]);

  async function start(base: SearchEntry[] = original.current ?? entries) {
    if (running.current || !enabled || networkAccessIsPaused()) return;
    const controller = new AbortController();
    running.current = controller;
    setIndexing(true);
    notify("");
    original.current = base;
    replace(base);
    const files = targets(base, archived);
    update({ ...initialProgress, total: files.length });
    try {
      const result = await scanSources(files, controller.signal, update, cache.current);
      if (result && running.current === controller) replace(withDocumentFields(base, result));
    } catch { if (running.current === controller) notify("Не удалось прочитать документы."); }
    finally { if (running.current === controller) cancel(); }
  }

  return { count, indexing, progress, message, start: () => void start(),
    stop: () => { cancel(); notify("Индексация остановлена. Доступен поиск по карточкам."); } };
}
