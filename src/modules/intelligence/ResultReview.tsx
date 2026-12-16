import type { CoverageCheck, EvidenceExcerpt, EvidenceFinding } from "./resultEvidence";
import { formatRussianCount } from "../../lib/russianCount";
import { fieldDefinitions, fieldInputValue } from "./workbenchModel";
import type { IntelligenceItem } from "./workbenchTypes";

const coverageFields: Record<CoverageCheck["category"], string> = {
  certificate: "requirements", document: "requirements", quantity: "requirements",
  price: "nmc", "deadline-time": "submissionDeadline", sku: "lines",
};

const missingCategories: Partial<Record<string, CoverageCheck["category"]>> = {
  "missing-certificate": "certificate", "missing-document": "document",
  "missing-quantity": "quantity", "missing-price": "price",
  "missing-deadline-time": "deadline-time", "missing-sku": "sku",
  "missing-sku-configuration": "sku",
};

const findingLabels: Partial<Record<string, string>> = {
  "unverified-value": "Сверьте значение",
  "semantic-conflict": "Значение расходится с источником",
  "placeholder-value": "Поле содержит заглушку",
  "invalid-evidence-quote": "Цитата не найдена",
  "evidence-source-not-cited": "Проверьте источник",
  "evidence-does-not-support-value": "Цитата не подтверждает значение",
  "missing-certificate": "Не хватает сертификата",
  "missing-document": "Не хватает документа",
  "missing-quantity": "Проверьте количество",
  "missing-price": "Проверьте цену",
  "missing-deadline-time": "Проверьте время подачи",
  "incomplete-grouped-condition": "Сверьте условия и исключения",
  "incomplete-source-coverage": "Извлечена часть документа",
  "audit-limit": "Достигнут предел проверки",
};

export function EvidenceQuotes({ quotes }: { quotes: readonly EvidenceExcerpt[] }) {
  if (!quotes.length) return null;
  return <details className="iw-evidence-quotes">
    <summary>Цитаты из источников ({quotes.length})</summary>
    {quotes.map((quote, index) => <figure key={`${quote.sourceId}:${quote.fragmentId || ""}:${index}`}>
      <figcaption>{quote.sourceName} · {quote.locator}</figcaption>
      <blockquote>{quote.quote}</blockquote>
    </figure>)}
  </details>;
}

function matchingCoverage(finding: EvidenceFinding, checks: readonly CoverageCheck[]) {
  const first = finding.evidence[0];
  const category = missingCategories[finding.code];
  if (!first || !category) return [];
  return checks.filter((check) => check.status !== "covered" && check.category === category &&
    check.evidence.sourceId === first.sourceId && check.evidence.fragmentId === first.fragmentId &&
    check.evidence.locator === first.locator && check.evidence.quote === first.quote);
}

interface Props {
  item: IntelligenceItem;
  index: number;
  findings: readonly EvidenceFinding[];
  coverage: readonly CoverageCheck[];
  reviewed: readonly string[];
  onReview: (id: string, checked: boolean) => void;
  onAddCoverage: (check: CoverageCheck) => void;
  onEditField: (field: string) => void;
  onExcludeField: (field: string) => void;
}

export function ResultReview({ item, index, findings, coverage, reviewed, onReview, onAddCoverage, onEditField, onExcludeField }: Props) {
  if (!findings.length && !coverage.length) return null;
  const acknowledged = new Set(reviewed);
  const groups = new Map<string, Array<{ finding: EvidenceFinding; check?: CoverageCheck }>>();
  const paired = new Set<string>();
  const advisory = findings.filter((finding) => finding.severity === "warning");
  const actionable = findings.filter((finding) => finding.severity === "blocking");
  for (const finding of actionable) {
    const matches = matchingCoverage(finding, coverage);
    const check = matches[0];
    // One source clause may require multiple certificates. The add action
    // restores that entire literal clause, so show the button only once.
    if (check?.category === "certificate") matches.forEach((entry) => paired.add(entry.id));
    else if (check) paired.add(check.id);
    const field = finding.field || (check ? coverageFields[check.category] : "");
    const group = groups.get(field) || [];
    group.push({ finding, check });
    groups.set(field, group);
  }
  const remaining = coverage.filter((check) => !paired.has(check.id));
  const covered = coverage.filter((check) => check.status === "covered").length;
  const unresolved = actionable.filter((finding) => !acknowledged.has(finding.id)).length;
  const labelFor = (field: string) => fieldDefinitions[item.destination].find((definition) => definition.key === field)?.label;
  const addButton = (check?: CoverageCheck) => check && check.status !== "covered" && ["certificate", "document", "quantity", "deadline-time"].includes(check.category) &&
    <button type="button" className="secondary" onClick={() => onAddCoverage(check)}>{check.category === "deadline-time" ? "Добавить время в примечания" : "Добавить точное условие в требования"}</button>;
  const findingBody = (finding: EvidenceFinding, check?: CoverageCheck) => <>
    <p id={`iw-review-message-${finding.id}`}>{finding.message}</p>
    <EvidenceQuotes quotes={finding.evidence} />
    <div className="iw-review-actions">
      {addButton(check)}
      <label className="iw-review-check">
        <input type="checkbox" aria-label={`Проверено замечание ${finding.id} результата ${index + 1}`}
          aria-describedby={`iw-review-message-${finding.id}`}
          checked={acknowledged.has(finding.id)} onChange={(event) => onReview(finding.id, event.target.checked)} />
        {(check && check.category !== "price") || finding.code === "incomplete-grouped-condition"
          ? "Подтверждаю перенос без этого условия" : "Подтверждаю перенос после сверки"}
      </label>
    </div>
  </>;

  return <section className="iw-review" aria-label="Проверка результата">
    <header className="iw-review-heading">
      <strong>Что проверить</strong>
      <span role="status">{unresolved ? `${unresolved} к проверке` : "Обязательных замечаний нет"}</span>
    </header>
    {[...groups].map(([field, entries]) => {
      const pending = entries.filter(({ finding }) => !acknowledged.has(finding.id)).length;
      const label = labelFor(field);
      const fieldValue = item.fields[field];
      const value = fieldInputValue(fieldValue);
      const preview = Array.isArray(fieldValue) && fieldValue.length
        ? formatRussianCount(fieldValue.length, ["пункт", "пункта", "пунктов"])
        : value.length > 200 ? `${value.slice(0, 200)}…` : value;
      return <details className="iw-review-group" name={`iw-review-${item.id}`} key={field}>
        <summary><strong>{label || "Условия и источники"}</strong><small>{pending ? `${pending} к проверке` : "Проверено"}</small></summary>
        <div className="iw-review-group-body">
          {label && <div className="iw-review-value"><p>{preview || "Поле пустое"}</p>
            <div className="iw-review-value-actions">
              <button className="secondary" type="button" aria-label={`Перейти к полю «${label}»`} onClick={() => onEditField(field)}>К полю</button>
              {item.selectedFields.includes(field) && <button className="secondary" type="button"
                aria-label={`Исключить поле «${label}» из переноса`} onClick={() => onExcludeField(field)}>Исключить поле</button>}
            </div>
          </div>}
          {entries.map(({ finding, check }) => {
            const status = acknowledged.has(finding.id) ? "Проверено" : findingLabels[finding.code] || "Сверьте с источником";
            return entries.length === 1
              ? <div className="iw-evidence-finding blocking" key={finding.id}>{findingBody(finding, check)}</div>
              : <details className="iw-evidence-finding blocking" name={`iw-review-${item.id}-${field}`} key={finding.id}>
                <summary><strong>{status}</strong>{finding.evidence[0]?.quote && <span>{finding.evidence[0].quote}</span>}</summary>
                {findingBody(finding, check)}
              </details>;
          })}
        </div>
      </details>;
    })}
    {remaining.length > 0 && <details className="iw-review-secondary">
      <summary>Сопоставление обязательных условий: {covered} из {coverage.length} найдено</summary>
      {remaining.map((check) => <details className="iw-coverage-row" key={check.id}>
        <summary>{check.status === "covered" ? "Найдено" : "Сверьте"} · {check.label}</summary>
        <EvidenceQuotes quotes={[check.evidence, ...(check.supportingEvidence || [])]} />{addButton(check)}
      </details>)}
      {paired.size > 0 && <p className="help-text">Условия, требующие решения, указаны выше рядом с соответствующими замечаниями.</p>}
    </details>}
    {advisory.length > 0 && <details className="iw-review-secondary">
      <summary>Дополнительные замечания ({advisory.length})</summary>
      {advisory.map((finding) => <details className="iw-coverage-row" key={finding.id}>
        <summary>{(finding.field && labelFor(finding.field)) || "Источники и название"}</summary>
        <p>{finding.message}</p><EvidenceQuotes quotes={finding.evidence} />
      </details>)}
    </details>}
  </section>;
}
