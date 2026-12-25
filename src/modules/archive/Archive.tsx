import { ToolIcon, type ToolIconName } from "../../components/ToolIcon";
import { useCallback, useEffect, useRef, useState } from "react";
import { orderedToolKeys } from "../../lib/toolNavigation";
import { ConfirmDialog } from "../../components/Dialog";
import { archiveRecord, archiveRecords, deleteRecord, deleteRecords, listRecords, type ModuleId, type StoredRecord } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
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
type PendingArchiveAction = { module: ModuleId; action: "restore" | "delete"; ids: string[] } | null;

export function Archive() {
  const workspaceAccess = useWorkspaceAccess();
  const [data, setData] = useState<ArchiveData>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [loading, setLoading] = useState(true);
  const operation = useRef(false);
  const readGeneration = useRef(0);
  const [selected, setSelected] = useState<Record<string, Set<string>>>({});
  const [pending, setPending] = useState<PendingArchiveAction>(null);

  const reload = useCallback(async () => {
    const generation = ++readGeneration.current;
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
      setError("");
    } catch (reason) { if (generation === readGeneration.current) setError(String(reason)); }
    finally { if (generation === readGeneration.current) setLoading(false); }
  }, []);

  useEffect(() => { void reload(); return () => { readGeneration.current += 1; }; }, [reload]);

  const restore = async (module: ModuleId, record: StoredRecord) => {
    if (operation.current || !workspaceAccess.editor) return;
    operation.current = true;
    setBusy(record.id);
    try { await archiveRecord(module, record.id, false); await reload(); }
    catch (reason) { setError(String(reason)); }
    finally { operation.current = false; setBusy(""); }
  };

  const remove = async (module: ModuleId, record: StoredRecord) => {
    if (operation.current || !workspaceAccess.editor) return;
    if (!window.confirm(`Окончательно удалить «${record.title}»? Запись, её история и связанные файлы будут удалены без возможности восстановления.`)) return;
    operation.current = true;
    setBusy(record.id);
    try { await deleteRecord(module, record.id); await reload(); }
    catch (reason) { setError(String(reason)); }
    finally { operation.current = false; setBusy(""); }
  };

  const processSelected = async () => {
    if (operation.current) return;
    if (!workspaceAccess.editor) throw new Error("Для изменения архива требуется режим редактора.");
    if (!pending?.ids.length) return;
    operation.current = true;
    const { module, action, ids } = pending;
    setBusy(`${module}-all`);
    try {
      if (action === "delete") await deleteRecords(module, ids);
      else await archiveRecords(module, ids, false);
      await reload();
      setPending(null);
    } catch (reason) { setError(String(reason)); throw reason; }
    finally { operation.current = false; setBusy(""); }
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
    {error && <div className="notice error" role="alert">Не удалось выполнить действие или обновить архив. {error}<button type="button" disabled={Boolean(busy) || loading} onClick={() => void reload()}>Повторить загрузку</button></div>}
    {!loading && !error && total === 0 && <section className="surface archive-empty"><ToolIcon name="archive" /><h2>В архиве нет записей</h2><p>Перенесённые в архив записи появятся здесь. Их можно будет выбрать и восстановить.</p></section>}
    {total > 0 && <p className="archive-summary">Записей в архиве: <strong>{total}</strong></p>}
    {total > 0 && sections.map(({ module, title, icon }) => <details className="surface archive-section" key={module} open={Boolean(data[module]?.length)}>
      <summary>
        <ToolIcon name={icon} className={"archive-section-icon "+icon} />
        <span>{title}</span>
        <span className="archive-section-count">{data[module]?.length || 0}</span>
        <ToolIcon name="chevron-right" width={16} height={16} />
      </summary>
      {workspaceAccess.editor && Boolean(data[module]?.length) && <div className="archive-section-actions button-row"><label className="archive-select-all"><input type="checkbox" disabled={Boolean(busy) || loading} checked={(selected[module]?.size || 0) === (data[module]?.length || 0)} onChange={(event) => setSelected((current) => ({ ...current, [module]: event.target.checked ? new Set((data[module] || []).map((record) => record.id)) : new Set() }))} /> Выбрать все</label>{Boolean(selected[module]?.size) && <><button className="secondary small" type="button" disabled={Boolean(busy) || loading} onClick={() => setPending({ module, action: "restore", ids: [...selected[module]] })}>Восстановить выбранные ({selected[module].size})</button><button className="secondary small danger" type="button" disabled={Boolean(busy) || loading} onClick={() => setPending({ module, action: "delete", ids: [...selected[module]] })}>Удалить выбранные</button></>}</div>}
      <div className="surface-body archive-list">
        {!loading && !error && !data[module]?.length && <p className="help-text">В этом разделе записей нет.</p>}
        {data[module]?.map((record) => <div className="archive-row" key={record.id}>
          {workspaceAccess.editor && <input className="archive-row-checkbox" type="checkbox" disabled={Boolean(busy) || loading} aria-label={`Выбрать ${record.title}`} checked={selected[module]?.has(record.id) || false} onChange={(event) => toggleSelected(module, record.id, event.target.checked)} />}
          <div><strong>{record.title}</strong><span>Архивировано или изменено: {new Date(record.updatedAt).toLocaleString("ru-RU")}</span></div>
          {workspaceAccess.editor && <button className="secondary small" disabled={Boolean(busy) || loading} type="button" onClick={() => void restore(module, record)}>Восстановить</button>}
          {workspaceAccess.editor && <button className="secondary small danger" disabled={Boolean(busy) || loading} type="button" onClick={() => void remove(module, record)}>Удалить навсегда</button>}
        </div>)}
      </div>
    </details>)}
    {pending && <ConfirmDialog title={pending.action === "delete" ? "Удалить выбранные записи навсегда?" : "Восстановить выбранные записи?"} message={pending.action === "delete" ? `Будет удалено записей: ${pending.ids.length}. История и связанные вложения будут удалены без возможности восстановления.` : `Будет восстановлено записей: ${pending.ids.length}.`} confirmLabel={pending.action === "delete" ? "Удалить" : "Восстановить"} onClose={() => setPending(null)} onConfirm={processSelected} />}
  </div>;
}
