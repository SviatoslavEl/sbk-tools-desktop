import { useState } from "react";
import { getWorkspaceInfo } from "../../lib/storage";
import { openDocumentPath } from "../../lib/networkDiagnostics";
import {
  affectedProcurementWork, compareProcurementDocuments, comparisonTopicTitle, recordSentPackage,
  type ComparisonMode, type ComparisonReport, type DocumentQuote,
} from "./documentComparison";
import type { ProcurementData, ProcurementDocumentVersion, SentProcurementPackage } from "./types";
import type { ProcurementSection } from "./workflow";

const versionLabel = (version: ProcurementDocumentVersion) =>
  `${version.fileName} · ${new Date(version.addedAt).toLocaleString("ru-RU")}`;
const sentLabel = (entry: SentProcurementPackage, versions: ReadonlyMap<string, ProcurementDocumentVersion>) =>
  `${entry.sentDate.split("-").reverse().join(".")} · ${versions.get(entry.proposalVersionId)?.fileName ?? "КП недоступно"}${entry.technicalVersionId ? ` + ${versions.get(entry.technicalVersionId)?.fileName ?? "ТП недоступно"}` : ""}`;

type Props = {
  item: ProcurementData;
  mode: ComparisonMode;
  readOnly: boolean;
  onChange: (item: ProcurementData) => void;
  onNavigate?: (section: ProcurementSection) => void;
};
type ComparisonRun = { report: ComparisonReport; beforeIds: string[]; afterId: string };

export function DocumentComparisonWorkspace({ item, mode, readOnly, onChange, onNavigate }: Props) {
  const versions = [...item.documentVersions].reverse();
  const byId = new Map(versions.map((version) => [version.versionId, version]));
  const lastRevision = versions.find(({ supersedesVersionId }) => supersedesVersionId && byId.has(supersedesVersionId));
  const packages = Array.isArray(item.sentPackages) ? item.sentPackages : [];
  const savedPackages = [...packages].reverse();
  const [beforeId, setBeforeId] = useState(lastRevision?.supersedesVersionId ?? "");
  const [afterId, setAfterId] = useState(mode === "revision" ? lastRevision?.versionId ?? "" : "");
  const [packageId, setPackageId] = useState(savedPackages[0]?.id ?? "");
  const [proposal, setProposal] = useState("");
  const [technical, setTechnical] = useState("");
  const [date, setDate] = useState("");
  const [run, setRun] = useState<ComparisonRun>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [group, setGroup] = useState("");
  const selectedPackage = packages.find(({ id }) => id === packageId);
  const baseline = mode === "revision" ? [beforeId] : selectedPackage
    ? [selectedPackage.proposalVersionId, selectedPackage.technicalVersionId].filter((id): id is string => Boolean(id)) : [];
  const canCompare = Boolean(byId.has(afterId) && baseline.length &&
    baseline.every((id) => byId.has(id) && id !== afterId));
  const isRevision = mode === "revision";
  const resetReport = () => { setRun(undefined); setGroup(""); setError(""); };
  const selectAfter = (value: string) => {
    setAfterId(value);
    if (isRevision) {
      const previous = byId.get(value)?.supersedesVersionId;
      if (previous && byId.has(previous)) setBeforeId(previous);
      else if (beforeId === value) setBeforeId("");
    }
    resetReport();
  };
  const compare = () => {
    if (!canCompare) return;
    const before = baseline.map((id) => byId.get(id)!);
    const after = byId.get(afterId)!;
    setError("");
    setGroup("");
    setRun({ report: compareProcurementDocuments(before, after, mode), beforeIds: baseline, afterId });
  };
  const savePackage = () => {
    if (readOnly) return;
    try {
      const sent = recordSentPackage(item, proposal, technical, date);
      onChange({ ...item, sentPackages: [...packages, sent] });
      setPackageId(sent.id);
      if (sent.proposalVersionId === afterId || sent.technicalVersionId === afterId) setAfterId("");
      setProposal(""); setTechnical(""); setDate("");
      resetReport();
      setStatus("Комплект зафиксирован в карточке. Нажмите «Сохранить закупку».");
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const openQuoteFile = async (quote: DocumentQuote) => {
    const relativePath = byId.get(quote.versionId)?.relativePath;
    if (!relativePath) return;
    try {
      const { root } = await getWorkspaceInfo();
      const separator = root.includes("\\") ? "\\" : "/";
      await openDocumentPath(`${root}${separator}${relativePath.replace(/\//gu, separator)}`);
      setError("");
    } catch (reason) { setError(`Не удалось открыть источник. ${reason instanceof Error ? reason.message : String(reason)}`); }
  };
  const versionOptions = (omit: readonly string[] = [], attachedOnly = false) => versions
    .filter((version) => !omit.includes(version.versionId) && (!attachedOnly || version.relativePath))
    .map((version) => <option key={version.versionId} value={version.versionId}>{versionLabel(version)}</option>);

  const summary = run?.report;
  const actions = isRevision && run ? affectedProcurementWork(item, run.report, run.beforeIds) : [];
  const grouped = summary?.changes.filter(({ topic }) => !group || topic === group) ?? [];

  const renderQuote = (entry: DocumentQuote | undefined, fallback: string, heading: string) => <div className="procurement-compare-quote">
    <strong>{heading}</strong>
    {entry ? <>
      <blockquote>{entry.text}</blockquote>
      <div className="procurement-quote-source">
        <span>{entry.fileName} · {entry.locator}</span>
        {byId.get(entry.versionId)?.relativePath && <button type="button" className="secondary small" onClick={() => void openQuoteFile(entry)}>Открыть источник</button>}
      </div>
    </> : <p className="help-text">{fallback}</p>}
  </div>;

  return <section className="module-stack procurement-comparison">
    <h3>{isRevision ? "Что изменилось в ТЗ" : "Сверка договора с отправленным предложением"}</h3>
    {!isRevision && !readOnly && <details className="surface compact-card">
      <summary>Зафиксировать отправленный комплект</summary>
      <p className="help-text">Добавьте отправленные файлы в «Файлы заказчика и их версии» и выберите их здесь. Последующая загрузка новой редакции не изменит этот комплект.</p>
      <div className="form-grid">
        <label>Дата отправки<input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
        <label>Отправленное КП<select value={proposal} onChange={(event) => { setProposal(event.target.value); if (technical === event.target.value) setTechnical(""); }}>
          <option value="">Выберите версию</option>{versionOptions([], true)}
        </select></label>
        <label>Отправленное ТП (если есть)<select value={technical} onChange={(event) => setTechnical(event.target.value)}>
          <option value="">Без отдельного ТП</option>{versionOptions([proposal], true)}
        </select></label>
      </div>
      <button className="secondary" type="button" disabled={!proposal || !date} onClick={savePackage}>Зафиксировать комплект</button>
    </details>}
    {status && <p className="notice success" role="status">{status}</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {!versions.length && <p className="notice">Добавьте PDF, DOCX или XLSX в разделе «Файлы заказчика и их версии».</p>}
    {!isRevision && !packages.length && <p className="notice">Для сверки договора зафиксируйте отправленный комплект.</p>}
    <div className="form-grid">
      {isRevision ? <label>Прежняя редакция<select value={beforeId} onChange={(event) => { setBeforeId(event.target.value); resetReport(); }}>
        <option value="">Выберите файл</option>{versionOptions([afterId])}
      </select></label> : <label>Отправленный комплект<select value={packageId} onChange={(event) => { setPackageId(event.target.value); resetReport(); }}>
        <option value="">Выберите комплект</option>{savedPackages.map((entry) => <option key={entry.id} value={entry.id}>{sentLabel(entry, byId)}</option>)}
      </select></label>}
      <label>{isRevision ? "Новая редакция" : "Проект договора"}<select value={afterId} onChange={(event) => selectAfter(event.target.value)}>
        <option value="">Выберите файл</option>{versionOptions(baseline)}
      </select></label>
    </div>
    {selectedPackage?.origin && <details className="surface compact-card">
      <summary>Проверка перед отправкой</summary>
      <p className="help-text">{new Date(selectedPackage.origin.checkedAt).toLocaleString("ru-RU")} · замечаний в отчёте: {selectedPackage.origin.findingsCount}</p>
      <ul className="plain-list">{selectedPackage.origin.files.map(({ role, packagePath }) =>
        <li key={role}>{role === "proposal" ? "КП" : "ТП"} · {packagePath}</li>)}</ul>
    </details>}
    {baseline.some((id) => id && (id === afterId || !byId.has(id))) && <p className="notice warning">Выберите доступные версии разных файлов для сравнения.</p>}
    <div className="button-row"><button className="primary" type="button" disabled={!canCompare} onClick={compare}>Сравнить документы</button></div>
    {summary && <>
      {summary.coverageNotes.length > 0 && <div className="notice warning"><strong>Полнота сравнения</strong><ul className="plain-list">
        {summary.coverageNotes.map((note, index) => <li key={index}>{note}</li>)}
      </ul></div>}
      {!summary.compared ? <p className="notice warning" role="status">Нужен читаемый текст в обоих источниках.</p>
        : <p role="status">{summary.total
          ? `Кандидатов на проверку: ${summary.total}${summary.total > summary.changes.length ? ` · показано ${summary.changes.length}` : ""}`
          : "По извлечённому тексту различий для показа не найдено."}</p>}
      {actions.length > 0 && <div className="surface compact-card module-stack">
        <h4>Что перепроверить по новой редакции</h4>
        <ul className="plain-list">{actions.map(({ title, detail, section }) => <li key={section}>
          {onNavigate ? <button type="button" className="link-button" onClick={() => onNavigate(section)}>{title}</button> : <strong>{title}</strong>}
          {detail && <div className="help-text">{detail}</div>}
        </li>)}</ul>
      </div>}
      {summary.changes.length > 0 && <label>Тема<select value={group} onChange={(event) => setGroup(event.target.value)}>
        <option value="">Все темы</option>{[...new Set(summary.changes.map(({ topic }) => topic))].map((topic) =>
          <option key={topic} value={topic}>{comparisonTopicTitle(topic)}</option>)}
      </select></label>}
      {grouped.map((change, index) => <article className="surface compact-card" key={index}>
        <h4>{comparisonTopicTitle(change.topic)} · {change.kind === "modified" ? "Изменилась формулировка"
          : change.kind === "removed" ? "Пункт не сопоставлен в новой редакции" : isRevision ? "Новый или переформулированный пункт" : "Не сопоставлено с отправленными документами"}</h4>
        <div className="procurement-quote-grid">
          {renderQuote(change.before, "Близкая формулировка в выбранном исходном тексте не найдена.", isRevision ? "Прежняя редакция" : "Отправленное КП или ТП")}
          {renderQuote(change.after, "Близкая формулировка в новой редакции не найдена.", isRevision ? "Новая редакция" : "Проект договора")}
        </div>
      </article>)}
    </>}
  </section>;
}
