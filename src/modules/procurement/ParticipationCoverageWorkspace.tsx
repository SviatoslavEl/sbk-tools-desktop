import { useMemo, useState } from "react";
import { markSignificantChange } from "./domain";
import {
  assessParticipation, emptyCoverageRule, emptyParticipationCoverage, newestProcurementDocuments, participationRoutes, suggestedParticipationEvidence,
  type CoverageAssignment, type CoverageRoute, type CoverageRule, type CoverageStatus, type ParticipationCoverage,
} from "./participationCoverage";
import type { ProcurementData } from "./types";
import type { ProcurementSection } from "./workflow";

const labels: Record<CoverageStatus, string> = { covered: "Подтверждено", blocked: "Блокирует", review: "Требует проверки", na: "Неприменимо" };
const todayLocal = () => new Date().toLocaleDateString("sv-SE");

export function ParticipationCoverageWorkspace({ item, readOnly, onChange, onNavigate }: {
  item: ProcurementData;
  readOnly: boolean;
  onChange: (item: ProcurementData) => void;
  onNavigate?: (section: ProcurementSection) => void;
}) {
  const settings = useMemo(() => item.participationCoverage ?? emptyParticipationCoverage(), [item.participationCoverage]);
  const [active, setActive] = useState<CoverageRoute>("self");
  const [fragmentQuery, setFragmentQuery] = useState("");
  const update = (next: ParticipationCoverage) => { if (!readOnly) onChange(markSignificantChange({ ...item, participationCoverage: next })); };
  const reports = useMemo(() => participationRoutes.map(({ id }) => assessParticipation(item, settings, id, todayLocal())), [item, settings]);
  const report = reports[participationRoutes.findIndex(({ id }) => id === active)];
  const config = active === "self" ? undefined : settings.routes[active];
  const rule = config?.rule ?? emptyCoverageRule;
  const setRule = (next: CoverageRule) => {
    if (active !== "self") update({ ...settings, routes: { ...settings.routes, [active]: { partnerId: config?.partnerId ?? "", rule: next } } });
  };
  const sourceDocuments = newestProcurementDocuments(item);
  const ruleDocument = item.documentVersions.find(({ versionId }) => versionId === rule.versionId);
  const fragments = ruleDocument?.fragments.filter((entry) => !!entry.text.trim() && !entry.pdfGrid) ?? [];
  const query = fragmentQuery.trim().toLocaleLowerCase("ru-RU");
  const displayedFragments = fragments.filter(({ id, locator, text }) => id === rule.fragmentId ||
    `${locator} ${text}`.toLocaleLowerCase("ru-RU").includes(query)).slice(0, 300);
  const selectedFragment = fragments.find(({ id }) => id === rule.fragmentId);
  if (selectedFragment && !displayedFragments.includes(selectedFragment)) displayedFragments.unshift(selectedFragment);
  const updateAssignment = (requirementId: string, requirementText: string, existing: CoverageAssignment | undefined, patch: Partial<CoverageAssignment>) => {
    const holder = patch.holder ?? existing?.holder ?? "own";
    const holderEntity = holder === "partner" ? report.thirdParty?.name ?? "" : settings.ownEntity;
    const assignment = { sourceId: "", ...existing, ...patch, requirementText, holder, holderEntity };
    update({ ...settings, assignments: { ...settings.assignments, [active]: { ...settings.assignments[active], [requirementId]: assignment } } });
  };

  return <section className="module-stack">
    <h3>Варианты участия</h3>
    <div className="form-grid">
      <label>Наше юридическое лицо<input value={settings.ownEntity} maxLength={400} disabled={readOnly} onChange={(event) => update({ ...settings, ownEntity: event.target.value })} /></label>
    </div>
    <div className="procurement-route-options" role="group" aria-label="Вариант участия">
      {participationRoutes.map(({ id, label }, index) => <button className={active === id ? "secondary active" : "secondary"} key={id} type="button" aria-pressed={id === active} onClick={() => { setActive(id); setFragmentQuery(""); }}>
        <strong>{label}</strong><small>{reports[index].ready ? "Обязательные требования закрыты" : reports[index].routeStatus === "blocked" ? "Схема заблокирована" : reports[index].routeStatus === "review" ? "Уточнить условия схемы" : !item.requirements.length ? "Требования ещё не добавлены" : `Обязательных к проверке: ${reports[index].blockers.length}`}</small>
      </button>)}
    </div>
    {active !== "self" && <fieldset className="procurement-fields module-stack" disabled={readOnly}>
      <div className="form-grid">
        <label>{active === "partner" ? "Партнёр, который подаёт заявку" : "Субподрядчик"}<select value={config?.partnerId ?? ""} onChange={(event) => update({
          ...settings, routes: { ...settings.routes, [active]: { partnerId: event.target.value, rule } },
        })}><option value="">Выберите компанию</option>{item.partners.filter(({ name }) => name.trim()).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></label>
        <label>Что допускает документация<select value={rule.status} onChange={(event) => setRule({ ...rule, status: event.target.value as CoverageRule["status"] })}>
          <option value="unknown">Требует уточнения</option><option value="allowed">Допускается</option><option value="denied">Запрещено</option>
        </select></label>
        {(rule.status !== "unknown" || rule.versionId) && <>
          <label>Документ с условием<select value={rule.versionId ?? ""} onChange={(event) => { setFragmentQuery(""); setRule({ status: rule.status, versionId: event.target.value }); }}>
            <option value="">Выберите актуальную версию</option>
            {ruleDocument && !sourceDocuments.some(({ versionId }) => versionId === rule.versionId) && <option value={rule.versionId}>Устаревшая версия · {ruleDocument.fileName}</option>}
            {sourceDocuments.map((entry) => <option key={entry.versionId} value={entry.versionId}>{entry.fileName}</option>)}
          </select></label>
          {fragments.length > 12 && <label>Поиск условия<input type="search" value={fragmentQuery} onChange={(event) => setFragmentQuery(event.target.value)} /></label>}
          {fragments.length > 0 && <label>Место в документе<select value={rule.fragmentId ?? ""} onChange={(event) => {
            const fragment = fragments.find(({ id }) => id === event.target.value);
            setRule({ ...rule, fragmentId: fragment?.id, quote: fragment?.text.trim().slice(0, 360) });
          }}><option value="">Выберите фрагмент</option>{displayedFragments.map(({ id, locator, text }) => <option key={id} value={id}>{locator} · {text.trim().slice(0, 95)}</option>)}</select></label>}
          {rule.fragmentId && <label className="wide">Дословная цитата с условием<textarea rows={2} maxLength={1_000} value={rule.quote ?? ""} onChange={(event) => setRule({ ...rule, quote: event.target.value })} /></label>}
        </>}
      </div>
    </fieldset>}
    {report.explanation && <p className={`notice ${report.routeStatus === "blocked" ? "error" : "warning"}`}>{report.explanation}</p>}
    <p className="help-text">Участник заявки: {report.applicant || "уточняется"}. Подтверждения проверяются на {report.validOn.split("-").reverse().join(".")}.</p>
    {onNavigate && active !== "self" && !item.partners.length && <button type="button" className="link-button" onClick={() => onNavigate("partners")}>Добавить партнёра в карточку</button>}
    {onNavigate && !item.requirements.length && <button type="button" className="link-button" onClick={() => onNavigate("s2:requirements")}>Добавить требования закупки</button>}
    {item.licenses.filter(Boolean).length > 0 && <details><summary>Лицензии, указанные в карточке</summary><ul className="plain-list">{item.licenses.filter(Boolean).map((license, index) => <li key={index}>{license}</li>)}</ul></details>}
    {report.rows.map(({ requirement, scope, assignment, evidence, holder, status, reason }) => {
      const suggested = suggestedParticipationEvidence(requirement, report.sources);
      const suggestedIds = new Set(suggested.map(({ id }) => id));
      const sourceOption = (source: typeof report.sources[number]) => <option key={source.id} value={source.id}>{source.title}{source.detail ? ` · ${source.detail}` : ""}</option>;
      return <article className="surface compact-card module-stack" key={requirement.id}>
      <div className="inline-heading"><strong>{requirement.text || "Требование без формулировки"}</strong><span className={`status ${status === "covered" ? "success" : status === "blocked" ? "danger" : "warning"}`}>{labels[status]}</span></div>
      {status !== "na" && <fieldset className="procurement-fields form-grid" disabled={readOnly}>
        <label>Чьё подтверждение допускается<select value={scope} onChange={(event) => update({ ...settings, scopes: {
          ...settings.scopes, [requirement.id]: { scope: event.target.value as typeof scope, text: requirement.text },
        } })}><option value="unknown">Уточнить у заказчика</option><option value="applicant">Только участника закупки</option><option value="other-eligible">Допускается от другого лица</option></select></label>
        <label>Кто закрывает требование<select value={assignment?.holder ?? ""} onChange={(event) => {
          const holder = event.target.value === "partner" ? "partner" : "own";
          updateAssignment(requirement.id, requirement.text, assignment, { holder, sourceId: "", expiresOn: "", partnerId: holder === "partner" ? config?.partnerId : undefined });
        }}><option value="" disabled>Выберите компанию</option><option value="own">{settings.ownEntity || "Наше юридическое лицо"}</option>{report.thirdParty?.name && <option value="partner">{report.thirdParty.name}</option>}</select></label>
        <label className="wide">Документ подтверждения<select value={assignment?.sourceId ?? ""} disabled={!assignment?.holder} onChange={(event) => updateAssignment(requirement.id, requirement.text, assignment, { sourceId: event.target.value, expiresOn: "" })}>
          <option value="">Выберите документ, опыт или кадровое подтверждение</option>{assignment?.sourceId && !evidence && <option value={assignment.sourceId}>Подтверждение недоступно</option>}
          {suggested.length > 0 && <optgroup label="Возможные подтверждения">{suggested.map(sourceOption)}</optgroup>}
          <optgroup label="Другие документы">{report.sources.filter(({ id }) => !suggestedIds.has(id)).map(sourceOption)}</optgroup>
        </select></label>
        {assignment?.sourceId && <label>Действует до (если применимо)<input type="date" value={assignment.expiresOn ?? ""} onChange={(event) => updateAssignment(requirement.id, requirement.text, assignment, { expiresOn: event.target.value })} /></label>}
      </fieldset>}
      {requirement.source && <p className="help-text">Источник — {requirement.source}</p>}
      <p className="help-text">{requirement.mandatory ? "Обязательное. " : ""}{reason}{holder && evidence && ` ${holder} · ${evidence.title}`}</p>
    </article>;
    })}
  </section>;
}
