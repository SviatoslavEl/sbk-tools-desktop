import { useEffect, useRef, useState } from "react";
import { confirmAction } from "../../lib/confirmAction";
import { recordHistory, restoreHistoryVersion, type HistoryEntry, type StoredRecord } from "../../lib/storage";
import { getUiListSnapshot } from "../../lib/uiListCache";

type Registry = "contract-experience" | "staff";

// useRecords.reload resolves even when the cache retains the previous list after a read error.
export async function refreshRestoredRegistry(module: Registry, reload: () => Promise<void>) {
  await reload();
  const snapshot = getUiListSnapshot(module);
  if (snapshot.error || snapshot.stale)
    throw new Error(snapshot.error || "Доступен только прежний список.");
}

export function useRegistryHistory<T>({
  module, id, editor, busy, attaching, question, apply, onRestored, setError,
}: {
  module: Registry;
  id?: string;
  editor: boolean;
  busy: { current: boolean };
  attaching?: { current: boolean };
  question: string;
  apply: (record: StoredRecord<T>) => StoredRecord<T>;
  onRestored?: (record: StoredRecord<T>) => Promise<void>;
  setError: (message: string, reveal?: boolean) => void;
}) {
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [progress, setProgress] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const committed = useRef<{
    record: StoredRecord<T>;
    applied?: StoredRecord<T>;
    listed?: boolean;
  } | null>(null);
  const canEdit = useRef(editor);
  canEdit.current = editor;
  useEffect(() => {
    if (!id) return;
    let active = true;
    void recordHistory(module, id).then(entries => {
      if (active) setHistory(entries);
    }).catch(reason => {
      if (active) setError("Не удалось загрузить историю. " + String(reason), false);
    });
    return () => { active = false; };
  }, [module, id]);

  // The write and the following reads have different retry rules. Hold the same
  // lock as Save and Close from the first click, including the native prompt.
  const restore = async (version?: number) => {
    if (!id || busy.current || attaching?.current) return;
    if (version === undefined ? !committed.current : !!committed.current || !canEdit.current) return;
    busy.current = true;
    let updating = "карточку";
    try {
      if (version !== undefined) {
        setProgress("Ожидаем подтверждения…");
        if (!(await confirmAction(question))) return;
        if (!canEdit.current) {
          setError("Режим редактора завершён. Версия не восстановлена.");
          return;
        }
        setError("");
        setProgress("Восстанавливаем версию…");
        const record = await restoreHistoryVersion<T>(module, id, version);
        committed.current = { record };
        setHistory([]);
      }
      const readback = committed.current;
      if (!readback) return;
      setProgress("Обновляем список и историю…");
      readback.applied ??= apply(readback.record);
      updating = "список";
      if (!readback.listed) {
        await onRestored?.(readback.applied);
        readback.listed = true;
      }
      updating = "историю";
      setHistory(await recordHistory(module, id));
      committed.current = null;
      setNeedsRefresh(false);
      setError("");
    } catch (reason) {
      if (committed.current) {
        setNeedsRefresh(true);
        setError("Версия восстановлена. Не удалось обновить " + updating +
          ". Нажмите «Обновить список и историю». Повторно восстанавливать версию не нужно. " + String(reason));
      } else {
        setError("Не удалось восстановить версию. Введённые данные остались в форме. " + String(reason));
      }
    } finally {
      busy.current = false;
      setProgress("");
    }
  };
  return { history, progress, needsRefresh, restore };
}
