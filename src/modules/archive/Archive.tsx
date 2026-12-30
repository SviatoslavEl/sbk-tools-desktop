import { ToolIcon, type ToolIconName } from "../../components/ToolIcon";
import { useCallback, useEffect, useRef, useState } from "react";
import { orderedToolKeys } from "../../lib/toolNavigation";
import { ConfirmDialog } from "../../components/Dialog";
import { archiveRecord, archiveRecords, deleteRecord, deleteRecords, listRecords, type ModuleId, type StoredRecord } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import { isScheduledWorkspaceRefresh } from "../../lib/workspaceRefresh";
import "./archive.css";

const archiveTools = {
  procurement: { module: "procurement", title: "Закупки" },
  calculator: { module: "calculator", title: "Расчёты" },
  proposals: { module: "commercial-proposals", title: "Коммерческие предложения" },
  staff: { module: "staff", title: "Кадры" },
  contracts: { module: "contract-experience", title: "Договоры" },
} as const;
const sections: Array<{ module: ModuleId; title: string; icon: ToolIconName }> = [
  ...orderedToolKeys(archiveTools).map((id) => ({...archiveTools[id], icon:id})),
  { module: "tender-calendar", title: "Календарь тендеров", icon: "procurement" },
];

type ArchiveData = Partial<Record<ModuleId, StoredRecord[]>>;
type PendingArchiveAction = { module: ModuleId; action: "restore" | "delete"; records: StoredRecord[] } | null;

const errorText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export function Archive() {
  const workspaceAccess = useWorkspaceAccess();
  const [data, setData] = useState<ArchiveData>({});
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const operation = useRef(false);
  const readGeneration = useRef(0);
  const reading = useRef(false);
  const [selected, setSelected] = useState<Record<string, Set<string>>>({});
  const [pending, setPending] = useState<PendingArchiveAction>(null);

  const currentPending = useRef(pending);
  currentPending.current = pending;
  const generation = readGeneration.current;
  const disabled = busy || loading || stale;
  const canAct = () => workspaceAccess.editor && !disabled && !operation.current && generation === readGeneration.current;

  const reload = useCallback(async () => {
    const generation = ++readGeneration.current;
    reading.current = true;
    setLoading(true);
    try {
      const rows = await Promise.all(sections.map(async ({ module }) => [module, (await listRecords(module, true)).filter((record) => record.archived)] as const));
      if (generation !== readGeneration.current) return;
      const nextData = Object.fromEntries(rows) as ArchiveData;
      setData(nextData);
      setSelected((current) => Object.fromEntries(sections.map(({ module }) => {
        const available = new Set((nextData[module] || []).map((record) => record.id));
        return [module, new Set([...(current[module] || [])].filter((id) => available.has(id)))];
      })));
      setStale(false);
      setError("");
    } catch (reason) {
      if (generation === readGeneration.current) {
        setStale(true);
        setError(errorText(reason));
      }
    } finally {
      if (generation === readGeneration.current) {
        reading.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const refresh = (event?: Event) => {
      // Only the viewer has another editor to poll. An explicit workspace
      // refresh always invalidates previous selections and confirmations.
      if (isScheduledWorkspaceRefresh(event) && (workspaceAccess.editor || reading.current)) return;
      setPending(null);
      setSelected({});
      void reload();
    };
    refresh();
    window.addEventListener("sbk-workspace-refresh", refresh);
    return () => {
      readGeneration.current += 1;
      window.removeEventListener("sbk-workspace-refresh", refresh);
    };
  }, [reload, workspaceAccess.editor]);

  const committed = async (module: ModuleId, ids: string[]) => {
    const completed = new Set(ids);
    setData((current) => ({ ...current, [module]: current[module]?.filter((row) => !completed.has(row.id)) }));
    setPending(null);
    await reload();
  };

  const restore = async (module: ModuleId, record: StoredRecord) => {
    if (!canAct()) return;
    operation.current = true;
    setBusy(true);
    try {
      await archiveRecord(module, record.id, false);
      await committed(module, [record.id]);
    } catch (reason) { setError(errorText(reason)); }
    finally { operation.current = false; setBusy(false); }
  };

  const request = (module: ModuleId, action: "restore" | "delete", single?: StoredRecord) => {
    if (!canAct()) return;
    const records = single ? [single] : (data[module] || []).filter((row) => selected[module]?.has(row.id));
    if (records.length) setPending({ module, action, records });
  };

  const processSelected = async () => {
    if (operation.current) return;
    if (!canAct() || !pending || currentPending.current !== pending) {
      throw new Error("Проверьте режим редактора и заново выберите записи.");
    }
    operation.current = true;
    const { module, action, records } = pending;
    const ids = records.map((row) => row.id);
    setBusy(true);
    try {
      if (action === "delete") {
        if (records.length === 1) await deleteRecord(module, ids[0], records[0].updatedAt);
        else await deleteRecords(module, ids, records.map((row) => row.updatedAt));
      } else {
        await archiveRecords(module, ids, false);
      }
      await committed(module, ids);
    } catch (reason) {
      // SQLite committed before file cleanup. Retrying deletion is unsafe.
      const message = errorText(reason);
      if (action === "delete" && message.startsWith("Записи удалены.")) {
        setWarning(message);
        await committed(module, ids);
      } else {
        setError(message);
        throw reason;
      }
    } finally { operation.current = false; setBusy(false); }
  };

  const toggleSelected = (module: ModuleId, id: string, checked: boolean) => setSelected((current) => {
    const next = new Set(current[module] || []);
    if (checked) next.add(id); else next.delete(id);
    return { ...current, [module]: next };
  });
  const total = sections.reduce((sum, { module }) => sum + (data[module]?.length || 0), 0);

  return <div className="archive-grid">
    {!workspaceAccess.editor && <div className="notice warning"><strong>Режим просмотра</strong><span>{workspaceAccess.message}</span></div>}
    {loading && <p role="status">Загружаем архив…</p>}
    {warning && <div className="notice warning" role="alert">{warning}</div>}
    {error && !pending && <div className="notice error" role="alert">{stale ? "Не удалось обновить архив. До обновления изменения недоступны." : "Не удалось выполнить действие."} {error}<button type="button" disabled={busy || loading} onClick={() => void reload()}>Повторить загрузку</button></div>}
    {!loading && !error && total === 0 && <section className="surface archive-empty"><ToolIcon name="archive" /><h2>В архиве нет записей</h2><p>Перенесённые в архив записи появятся здесь. Их можно будет выбрать и восстановить.</p></section>}
    {total > 0 && <p className="archive-summary">Записей в архиве: <strong>{total}</strong></p>}
    {total > 0 && sections.map(({ module, title, icon }) => <details className="surface archive-section" key={module} open={Boolean(data[module]?.length)}>
      <summary>
        <ToolIcon name={icon} className={"archive-section-icon "+icon} />
        <span>{title}</span>
        <span className="archive-section-count">{data[module]?.length || 0}</span>
        <ToolIcon name="chevron-right" width={16} height={16} />
      </summary>
      {workspaceAccess.editor && Boolean(data[module]?.length) && <div className="archive-section-actions button-row">
        <label className="archive-select-all">
          <input type="checkbox" disabled={disabled}
            checked={(selected[module]?.size || 0) === (data[module]?.length || 0)}
            onChange={(event) => {
              const ids = event.target.checked ? (data[module] || []).map((record) => record.id) : [];
              setSelected((current) => ({ ...current, [module]: new Set(ids) }));
            }} /> Выбрать все
        </label>
        {Boolean(selected[module]?.size) && <>
          <button className="secondary small" type="button" disabled={disabled} onClick={() => request(module, "restore")}>Восстановить выбранные ({selected[module].size})</button>
          <button className="secondary small danger" type="button" disabled={disabled} onClick={() => request(module, "delete")}>Удалить выбранные</button>
        </>}
      </div>}
      <div className="surface-body archive-list">
        {!loading && !error && !data[module]?.length && <p className="help-text">В этом разделе записей нет.</p>}
        {data[module]?.map((record) => <div className="archive-row" key={record.id}>
          {workspaceAccess.editor && <input className="archive-row-checkbox" type="checkbox" disabled={disabled} aria-label={`Выбрать ${record.title}`} checked={selected[module]?.has(record.id) || false} onChange={(event) => toggleSelected(module, record.id, event.target.checked)} />}
          <div><strong>{record.title}</strong><span>Архивировано или изменено: {new Date(record.updatedAt).toLocaleString("ru-RU")}</span></div>
          {workspaceAccess.editor && <button className="secondary small" disabled={disabled} type="button" onClick={() => void restore(module, record)}>Восстановить</button>}
          {workspaceAccess.editor && <button className="secondary small danger" disabled={disabled} type="button" onClick={() => request(module, "delete", record)}>Удалить навсегда</button>}
        </div>)}
      </div>
    </details>)}
    {workspaceAccess.editor && pending && <ConfirmDialog
      title={pending.action === "delete" ? "Удалить выбранные записи навсегда?" : "Восстановить выбранные записи?"}
      message={pending.action === "delete"
        ? `${pending.records.length === 1 ? `Будет удалена запись «${pending.records[0].title}».` : `Будет удалено записей: ${pending.records.length}.`} История будет удалена навсегда. Файлы сохранятся, если они используются в других записях, черновиках или истории.`
        : `Будет восстановлено записей: ${pending.records.length}.`}
      confirmLabel={pending.action === "delete" ? "Удалить" : "Восстановить"}
      onClose={() => { if (!operation.current) setPending(null); }}
      onConfirm={processSelected}
    />}
  </div>;
}
