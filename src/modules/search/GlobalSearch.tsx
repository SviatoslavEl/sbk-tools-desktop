import { useEffect, useMemo, useRef, useState } from "react";
import { orderedToolKeys } from "../../lib/toolNavigation";
import { Dialog } from "../../components/Dialog";
import type { RegistryField, RegistryRequest } from "./registryQuery";
import { chatExcerpt, loadSearchIndex, searchEntries, searchLabels, type SearchEntry, type SearchTool } from "./index";
import { useAttachmentIndex } from "./useAttachmentIndex";
import "./search.css";
import { networkAccessIsPaused, useNetworkAccess } from "../../lib/networkDiagnostics";
import { formatRussianCount } from "../../lib/russianCount";

const searchMenu = orderedToolKeys(searchLabels);

export function GlobalSearch({ onClose, onNavigate, initialQuery = "", initialRequest, onUseExcerpt, onShareRecord }: {
  onClose: () => void;
  onNavigate: (tool: SearchTool | "archive", id?: string) => void;
  initialQuery?: string;
  initialRequest?: RegistryRequest;
  onShareRecord?: (tool: SearchTool, id: string) => Promise<boolean>;
  onUseExcerpt?: (text: string) => Promise<void>;
}) {
  const network = useNetworkAccess();
  const [query, setQuery] = useState(initialRequest?.query ?? initialQuery);
  const [tool, setTool] = useState<SearchTool | "all">(initialRequest?.tool ?? "all");
  const [archived, setArchived] = useState(false);
  const [entries, setEntries] = useState<SearchEntry[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [updated, setUpdated] = useState("");
  const [field, setField] = useState<RegistryField>(initialRequest?.field ?? "all");
  const scope = initialRequest && initialRequest.tool !== "all" ? tool : "all";
  const canList = query.trim() !== "" || field === "certificate" || field === "active-certificate";
  const invalidInn = field === "inn" && canList && !/^\d{10}(?:\d{2})?$/u.test(query.replace(/\s+/gu, ""));
  const input = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [insertionError, setInsertionError] = useState("");
  const insertion = useRef(false);
  const documents = useAttachmentIndex(entries, setEntries, () => setRevision(n => n + 1), scope, archived,
    network.phase === "connected" && !onShareRecord && !onUseExcerpt && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window, revision);
  const currentPermission = async (hit: SearchEntry) => {
    const fresh = await loadSearchIndex(hit.tool);
    const record = fresh.entries.find(row => row.tool === hit.tool && row.id === hit.id);
    if (!record || record.restricted || record.archived || networkAccessIsPaused() || fresh.errors.length ||
      record.updatedAt !== hit.updatedAt || record.title !== hit.title) {
      setRevision(n => n + 1);
      throw new Error("Запись изменилась или недоступна для раскрытия. Проверьте обновлённую выдачу.");
    }
  };
  const share = async (hit: SearchEntry) => {
    if (!onShareRecord || insertion.current || networkAccessIsPaused() || hit.restricted || hit.archived) return;
    insertion.current = true;
    setAdding(true);
    setInsertionError("");
    try {
      await currentPermission(hit);
      if (await onShareRecord(hit.tool, hit.id)) onClose();
    } catch { setInsertionError("Не удалось отправить ссылку."); }
    finally { insertion.current = false; setAdding(false); }
  };
  const addExcerpt = async (text: string, hit: SearchEntry) => {
    if (!onUseExcerpt || insertion.current || networkAccessIsPaused()) return;
    insertion.current = true;
    setAdding(true);
    setInsertionError("");
    try {
      await currentPermission(hit);
      await onUseExcerpt(text);
      onClose();
    } catch (reason) {
      setInsertionError(reason instanceof Error ? reason.message : String(reason));
    } finally { insertion.current = false; setAdding(false); }
  };
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (network.phase !== "connected") { setEntries([]); setLoading(false); return; }
    let stopped = false;
    setLoading(true);
    setEntries([]); setErrors([]);
    void loadSearchIndex(scope).then((result) => {
      if (stopped || networkAccessIsPaused()) return;
      setEntries(result.entries); setErrors(result.errors); setUpdated(new Date().toLocaleTimeString("ru"));
    }).catch((error) => { if (!stopped) setErrors([String(error)]); }).finally(() => { if (!stopped) setLoading(false); });
    return () => { stopped = true; };
  }, [revision, network.phase, scope]);
  const results = useMemo(() => searchEntries(entries, query, tool, archived, field), [entries, query, tool, archived, field]);
  const grouped = useMemo(() => {
    const groups = new Map<string, typeof results>();
    for (const hit of results) {
      const group = hit.kind === "adjacent" ? "Смежные услуги · не подтверждают запрос"
        : hit.documentText ? "Документы" : searchLabels[hit.tool];
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(hit);
    }
    return [...groups].flatMap(([name, list]) => list.map((hit, i) => ({
      hit, heading: i === 0 ? name : "", count: list.length,
    })));
  }, [results]);
  const hidden = useMemo(() => !results.length && canList && !invalidInn &&
    (tool !== "all" || !archived || field !== "all") && searchEntries(entries, query, "all", true).length > 0,
    [results, canList, invalidInn, entries, query, tool, archived, field]);
  return <Dialog title={onShareRecord ? "Поделиться карточкой" : "Поиск по рабочей папке"} onClose={onClose} width="860px" closeDisabled={adding}>
    <div className="dialog-body global-search" data-workspace-viewer-allowed>
      <label>Что найти?<input ref={input} data-autofocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Компания, ИНН, сотрудник, сертификат, номер договора, текст закупки…" /></label>
      <div className="global-search-filters">
        <label>Раздел<select value={tool} onChange={(event) => {
          setTool(event.target.value as SearchTool | "all"); setField("all");
        }}>
          <option value="all">Все разделы</option>
          {searchMenu.map((key) => <option key={key} value={key}>{searchLabels[key]}</option>)}
        </select></label>
        {(tool === "counterparties" || tool === "staff" || tool === "contracts") && (
          <label>Искать по<select value={field} onChange={(event) => setField(event.target.value as RegistryField)}>
            <option value="all">Всем полям</option>
            {tool === "staff" && <>
              <option value="certificate">Сертификатам</option>
              <option value="active-certificate">Действующим сертификатам</option>
            </>}
            {tool === "counterparties" && <option value="inn">ИНН целиком</option>}
            {tool === "contracts" && <option value="contract-number">Номеру договора целиком</option>}
          </select></label>
        )}
        {!onShareRecord && <label className="checkbox-row"><input type="checkbox" disabled={documents.indexing} checked={archived} onChange={(event) => setArchived(event.target.checked)} />Включая архив</label>}
        <button className="secondary" type="button" disabled={loading} onClick={() => setRevision((value) => value + 1)}>Обновить индекс</button>
      </div>
      {onShareRecord && <p className="help-text">Коллега получит только ссылку на запись в общей папке. Название, текст и файлы не отправляются.</p>}
      {!onShareRecord && !onUseExcerpt && <div className="search-index-help">
        <small>Локальный поиск по карточкам и извлечённому тексту. Вложения можно проверить до закрытия окна. Файлы никуда не отправляются.</small>
        {documents.count > 0 && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && <>
          <button type="button" className="secondary small" onClick={documents.indexing ? documents.stop : documents.start} disabled={loading}>
            {documents.indexing ? "Остановить" : "Индексировать вложения (" + documents.count + ")"}
          </button>
          {documents.progress.total > 0 && <div className="search-index-progress" role="status">
            {documents.indexing && <progress aria-label="Индексация вложений" value={documents.progress.processed} max={documents.progress.total}/>}
            <span>Проверено {documents.progress.processed} из {documents.progress.total}</span>
            {documents.progress.incomplete > 0 && <span>Требуют сверки с оригиналом, включая OCR — {documents.progress.incomplete}</span>}
            {Object.entries(documents.progress.skipped).map(([reason, n]) => <span key={reason}>{reason} — {n}</span>)}
            {documents.message}
          </div>}
        </>}
      </div>}
      {errors.length > 0 && <div className="notice error" role="alert">Индекс неполный. Недоступные разделы: {errors.join(" · ")}</div>}
      <p role="status">{loading ? "Читаем данные рабочей папки…" : invalidInn ? "Введите 10 или 12 цифр ИНН." : !canList ? `В индексе ${formatRussianCount(entries.length, ["карточка", "карточки", "карточек"])}. Введите запрос.` : `Найдено: ${results.length}. Индекс обновлён в ${updated}.`}</p>
      {onUseExcerpt && <p className="help-text">Поиск в рабочей папке. В черновик попадёт только выбранный фрагмент. Отправка модели выполняется отдельно.</p>}
      {insertionError && <p className="notice error" role="alert">{insertionError}</p>}
      <div className="global-search-results">{network.phase === "connected" && grouped.slice(0, 100).map(({ hit, heading, count }) => {
        const excerpt = onUseExcerpt && chatExcerpt(hit);
        const label = searchLabels[hit.tool];
        const repeatsHeading = !hit.archived && heading === label;
        const summary = <>
          <span className={repeatsHeading ? "search-result-context" : "search-result-kind"}>{label}{hit.archived ? " · Архив — открыть архив" : ""}</span>
          <strong>{hit.title}</strong>{hit.snippet.trim() !== hit.title.trim() && <span>{hit.snippet}</span>}
          <span className="search-result-kind">{hit.matchReason ?? "Совпадение по выбранному полю"}{hit.restricted ? " · Только для внутренней работы" : ""}</span>
        </>;
        return <div key={`${hit.tool}:${hit.id}`} className="search-result-row">
          {heading && <h3>{heading} · {count}</h3>}
          {onShareRecord ? <div className="search-result">{summary}</div> :
          <button className="search-result" type="button" disabled={adding} onClick={() => {
            if (networkAccessIsPaused()) return;
            onNavigate(hit.archived && hit.tool !== "counterparties" ? "archive" : hit.tool, hit.id);
            onClose();
          }}>{summary}</button>}
          {hit.documentText && !onShareRecord && <details className="search-source"><summary>Фрагмент документа</summary>
            <p>{hit.documentText}</p></details>}
          {onShareRecord && (hit.archived || hit.restricted ? <small>Недоступно для отправки</small>
            : <button className="secondary small" type="button" disabled={adding} onClick={() => void share(hit)}>Отправить ссылку</button>)}
          {onUseExcerpt && !excerpt && <small>Есть ограничения на раскрытие</small>}
          {excerpt && <button className="secondary small" type="button" disabled={adding}
            aria-label={`Вставить в чат фрагмент «${hit.title}»`}
            onClick={() => void addExcerpt(excerpt, hit)}>
            Вставить в чат
          </button>}
        </div>;
      })}</div>
      {!loading && !invalidInn && canList && results.length === 0 && <p>{documents.indexing ? "Индекс ещё строится." : hidden ? "Совпадения скрыты условиями поиска."
        : field === "active-certificate" ? "Нет действующих подтверждений по запросу." : "Совпадений нет."} {field === "all"
        ? "Попробуйте часть имени, номера или другое ключевое слово."
        : "Проверьте запрос или выберите поиск по всем полям."}</p>}
      {results.length > 100 && <p>Показаны первые 100 совпадений. Уточните запрос или выберите раздел.</p>}
    </div>
  </Dialog>;
}
