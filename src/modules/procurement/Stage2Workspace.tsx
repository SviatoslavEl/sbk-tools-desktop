import { BidFold } from "./BidFold";
import { rubleNmc } from "./invitationPrice";
import { Scenarios } from "./AssessmentPanel";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { useEffect, useMemo, useState } from "react";
import { applicationCompleteness, calculateGoNoGo, cashFlowSummary, confirmGoNoGo as confirmGoNoGoUnchecked, detectContractRisks, markSignificantChange, resourceConflicts, scenarioFinancials, withScenarioQuote } from "./domain";
import { decisionStatuses, emptyCashFlowEvent, emptyQuestion, emptyResourceAllocation, emptyScenario, goNoGoStatuses, withResultFinancials, type ProcedureResult, type ProcurementData } from "./types";
import { Stage2Documents } from "./Stage2Documents";
import { Stage2Requirements } from "./Stage2Requirements";
import { ParticipationCoverageWorkspace } from "./ParticipationCoverageWorkspace";
import { DocumentComparisonWorkspace } from "./DocumentComparisonWorkspace";
import type { ProcurementSection, Stage2Section } from "./workflow";

const money = (value: number) => new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 2 }).format(value || 0);

export function Stage2Workspace({ item, liveStaff, liveContracts, procurementId, onChange, section, onNavigate, onSelect, readOnly = false }: { liveStaff?:import("./staffProof").LiveStaff, liveContracts?:import("./assessment").LiveContracts; onSelect?:(q:string)=>void; item: ProcurementData; procurementId?: string; onChange: (item: ProcurementData) => void; section: Stage2Section; onNavigate?: (section: ProcurementSection) => void; readOnly?: boolean }) {
  const [author, setAuthor] = useState(item.goNoGoDecision.author);
  const [proposedDecision, setProposedDecision] = useState(item.goNoGoDecision.confirmed);
  useEffect(() => { setProposedDecision(item.goNoGoDecision.confirmed); }, [item.goNoGoDecision.confirmed, procurementId]);
  const [decisionComment, setDecisionComment] = useState(item.goNoGoDecision.comment);
  const [contractText, setContractText] = useState("");
  const [decisionError, setDecisionError] = useState("");
  const confirmGoNoGo = (...args: Parameters<typeof confirmGoNoGoUnchecked>) => {
    try { const next = confirmGoNoGoUnchecked(...args); setDecisionError(""); return next; }
    catch (reason) { setDecisionError(reason instanceof Error ? reason.message : String(reason)); return item; }
  };
  const decision = calculateGoNoGo(item.goNoGoCriteria);
  const cash = cashFlowSummary(item.cashFlow);
  const conflicts = resourceConflicts(item.resourcePlan);
  const completeness = applicationCompleteness(item,liveStaff,liveContracts);
  const scenarioRows = useMemo(() => item.participationScenarios.map((scenario) => {
    try {
      return { scenario, finance: scenarioFinancials(scenario), error: "" };
    } catch (reason) {
      return {
        scenario,
        finance: null,
        error: reason instanceof Error ? reason.message : "Проверьте параметры сценария.",
      };
    }
  }), [item.participationScenarios]);
  const replace = <K extends keyof ProcurementData>(key: K, value: ProcurementData[K], significant = true) => {
    if (readOnly) return;
    let normalized = value;
    if (key === "resultDetails") {
      const result = value as ProcedureResult;
      const changed = result.finalPrice !== item.resultDetails.finalPrice || result.actualCosts !== item.resultDetails.actualCosts;
      normalized = withResultFinancials({ ...result, confirmed: changed ? false : result.confirmed }) as ProcurementData[K];
    }
    onChange(significant ? markSignificantChange({ ...item, [key]: normalized }) : { ...item, [key]: normalized });
  };
  const gaps = item.requirements.filter((entry) => ["Не подтверждено", "Частично подтверждено", "Требует уточнения"].includes(entry.status));

  return <div className="module-stack stage2-workspace">
    {section === "participation-coverage" && <><Scenarios item={item} liveStaff={liveStaff} liveContracts={liveContracts}/><ParticipationCoverageWorkspace item={item} readOnly={readOnly} onChange={onChange} onNavigate={onNavigate} /></>}
    {(section === "revision-comparison" || section === "contract-comparison") && <DocumentComparisonWorkspace
      key={section} item={item} mode={section === "revision-comparison" ? "revision" : "contract"}
      onChange={onChange} onNavigate={onNavigate} readOnly={readOnly} />}
    {section === "documents" && <Stage2Documents item={item} procurementId={procurementId} onChange={onChange} readOnly={readOnly} />}
    {decisionError && section === "decision" && <p className="notice error" role="alert">{decisionError}</p>}
    {section === "requirements" && <Stage2Requirements liveStaff={liveStaff} liveContracts={liveContracts} select={onSelect} item={item} onChange={onChange} />}

    {section === "overview" && <><div className="stats-row"><div className="stat"><span>Ревизия данных</span><strong>{item.revision}</strong></div><div className="stat"><span>Готовность заявки</span><strong>{completeness.ready ? "Готова к проверке" : completeness.unassessed ? "Не проверена" : `${completeness.blockers.length + completeness.missing.length + completeness.invalidFiles.length + completeness.staleEvidence.length} проблем`}</strong></div><div className="stat"><span>Решение</span><strong>{item.goNoGoDecision.confirmed}</strong></div><div className="stat"><span>Кассовый разрыв</span><strong>{money(cash.maximumCashGap)}</strong></div></div>{item.goNoGoDecision.requiresReview && <div className="notice error"><strong>Решение требует пересмотра.</strong><span>После подтверждения существенно изменились данные закупки.</span></div>}<div className="form-grid"><label>Ответственный<input value={item.responsible} onChange={(event) => replace("responsible", event.target.value)} /></label><label>Начало работ<input type="date" value={item.executionStartDate} onChange={(event) => replace("executionStartDate", event.target.value)} /></label><label>Завершение работ<input type="date" value={item.executionEndDate} onChange={(event) => replace("executionEndDate", event.target.value)} /></label></div><h3>Незакрытые действия</h3><ul className="plain-list">{completeness.blockers.map((entry, index) => <li key={`blocker-${index}`}>{entry}</li>)}{gaps.map((entry) => <li key={entry.id}>{entry.mandatory ? "Блокирует: " : ""}{entry.text || "Требование без формулировки"}</li>)}{completeness.missing.map((entry) => <li key={entry}>Нет обязательного элемента заявки: {entry}</li>)}{conflicts.map((entry) => <li key={entry.id}>{entry.reason}</li>)}</ul></>}

    {section === "decision" && <>
      {decision.issue ? <div className="notice error" role="alert">{decision.issue}</div>
        : <div className={`notice ${decision.blockingFailure ? "error" : decision.blockingPending ? "warning" : "success"}`}>
          <strong>{item.goNoGoCriteria.every(c => c.status === "Не оценено") ? "Оценка не заполнена" : `Внутренняя оценка по проверенным критериям · ${decision.score.toFixed(0)}% · ${decision.decision}`}</strong>
          <span>Итог вступает в силу только после подтверждения пользователем.</span>
        </div>}
      <div>
        {item.goNoGoCriteria.map((criterion) => {
          const edit = (patch: Partial<typeof criterion>) => replace("goNoGoCriteria",
            item.goNoGoCriteria.map(entry => entry.id === criterion.id ? { ...entry, ...patch } : entry));
          return (
            <BidFold key={criterion.id} title={criterion.title} placeholder="Критерий" status={criterion.status}
              meta={`${criterion.blocking ? "Блокирующий · " : ""}Вес ${criterion.weight}`}>
              <div className="form-grid bid-criterion">
                <label>Критерий<input value={criterion.title} onChange={(event) => edit({ title: event.target.value })} /></label>
                <label>Вес<GroupedNumberInput min="0" max="100" value={criterion.weight}
                  onValueChange={(numberText) => edit({ weight: Number(numberText) })} /></label>
                <label>Статус
                  <select value={criterion.status} onChange={(event) => edit({ status: event.target.value as typeof criterion.status })}>
                    {goNoGoStatuses.map((status) => <option key={status}>{status}</option>)}
                  </select>
                </label>
                <label className="checkbox-row"><input type="checkbox" checked={criterion.blocking}
                  onChange={(event) => edit({ blocking: event.target.checked })} /> Блокирующий</label>
              </div>
              <div className="form-grid bid-notes">
                <label>Комментарий<input value={criterion.comment} onChange={(event) => edit({ comment: event.target.value })} /></label>
                <label>Источник<input value={criterion.source} onChange={(event) => edit({ source: event.target.value })} /></label>
              </div>
            </BidFold>
          );
        })}
      </div>
      <h3>Подтверждение решения</h3><div className="form-grid"><label>Решение<select disabled={readOnly} value={proposedDecision} onChange={(event) => setProposedDecision(event.target.value as typeof proposedDecision)}>{decisionStatuses.map((status) => <option key={status}>{status}</option>)}</select></label><label>Автор<input value={author} onChange={(event) => setAuthor(event.target.value)} /></label><label className="wide">Комментарий<textarea rows={3} value={decisionComment} onChange={(event) => setDecisionComment(event.target.value)} /></label></div><p className="help-text">Выбор в списке не подтверждает решение. Укажите автора и нажмите кнопку ниже.</p>
      <button className="primary" type="button" disabled={readOnly || Boolean(decision.issue)}
        onClick={() => onChange(confirmGoNoGo(item, proposedDecision, author, decisionComment))}>Подтвердить решение</button>
    </>}

    {section === "questions" && <><div className="button-row"><button className="secondary" type="button" onClick={() => replace("questions", [...item.questions, emptyQuestion()], false)}>Добавить вопрос</button><button className="secondary" type="button" onClick={() => { const generated = gaps.filter((requirement) => !item.questions.some((question) => question.basis === requirement.id)).map((requirement) => ({ ...emptyQuestion(), category: requirement.category, text: requirement.question || `Просим уточнить требование: ${requirement.text}`, basis: requirement.id, publicText: requirement.question || `Просим уточнить требование: ${requirement.text}` })); replace("questions", [...item.questions, ...generated], false); }}>Сформировать из пробелов</button></div>{item.questions.map((question) => <div className="surface compact-card" key={question.id}><div className="form-grid"><label>Категория<input value={question.category} onChange={(event) => replace("questions", item.questions.map((entry) => entry.id === question.id ? { ...entry, category: event.target.value } : entry), false)} /></label><label>Статус<select value={question.status} onChange={(event) => replace("questions", item.questions.map((entry) => entry.id === question.id ? { ...entry, status: event.target.value as typeof question.status } : entry), false)}><option>Черновик</option><option>Согласован</option><option>Отправлен</option><option>Получен ответ</option></select></label><label className="wide">Вопрос<textarea rows={2} value={question.text} onChange={(event) => replace("questions", item.questions.map((entry) => entry.id === question.id ? { ...entry, text: event.target.value, publicText: event.target.value } : entry), false)} /></label></div></div>)}</>}

    {section === "risks" && <><div className="notice warning"><strong>Локальная проверка по правилам, не юридическое заключение.</strong><span>Совпадения требуют ручной проверки.</span></div><label>Текст проекта договора<textarea rows={8} value={contractText} onChange={(event) => setContractText(event.target.value)} placeholder="Вставьте извлечённый текст договора" /></label><button className="primary" type="button" onClick={() => replace("contractRisks", detectContractRisks(contractText))}>Проверить по правилам</button><div className="snapshot-list">{item.contractRisks.map((risk) => <div key={risk.id}><span><strong>{risk.severity} · {risk.category}</strong><small>«{risk.match}»</small><small>{risk.explanation} Действие: {risk.action}</small></span><label className="checkbox-row"><input type="checkbox" checked={risk.accepted} onChange={(event) => replace("contractRisks", item.contractRisks.map((entry) => entry.id === risk.id ? { ...entry, accepted: event.target.checked } : entry), false)} /> Проверено</label></div>)}</div></>}

    {section === "finance" && <><div className="button-row"><button className="secondary" type="button" onClick={() => replace("participationScenarios", [...item.participationScenarios, emptyScenario()])}>Добавить сценарий</button><button className="secondary" type="button" onClick={() => replace("cashFlow", [...item.cashFlow, emptyCashFlowEvent()])}>Добавить платёж</button></div>{scenarioRows.map(({ scenario, finance, error }) => <div className="surface compact-card" key={scenario.id} data-price-source={`scenario:${scenario.id}`} tabIndex={-1}>
      <label className="checkbox-row"><input type="checkbox" checked={scenario.selected === true}
        onChange={event => replace("participationScenarios",item.participationScenarios.map(s=>({...s,selected:s.id===scenario.id && event.target.checked})))}/>
        Использовать как основной сценарий
      </label>
      <div className="form-grid"><label>Название<input value={scenario.name} onChange={(event) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, name: event.target.value } : entry))} /></label><label>Схема<select value={scenario.model} onChange={(event) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, model: event.target.value as typeof scenario.model } : entry))}><option>Самостоятельно</option><option>Через партнёра</option><option>Субподряд</option><option>Консорциум</option><option>Агентская модель</option></select></label><label>Введённая цена
        <select value={scenario.customerPriceNet == null ? "gross" : "net"}
          onChange={event => replace("participationScenarios",item.participationScenarios.map(s=>s.id===scenario.id
            ? withScenarioQuote(s,s.customerPriceNet ?? s.customerPriceGross,event.target.value==="net") : s))}>
          <option value="gross">С НДС</option><option value="net">Без НДС</option>
        </select>
      </label>
      <label>Цена {scenario.customerPriceNet == null ? "с" : "без"} НДС, ₽
        <GroupedNumberInput min="0" step="0.01" data-price-field="customerPriceGross"
          value={scenario.customerPriceNet ?? scenario.customerPriceGross}
          onValueChange={text => replace("participationScenarios",item.participationScenarios.map(s=>s.id===scenario.id
            ? withScenarioQuote(s,Number(text),s.customerPriceNet!=null) : s))}/>
      </label>
      <label>НДС, %<GroupedNumberInput min="0" max="100" data-price-field="vatRate" value={scenario.vatRate}
        onValueChange={text => replace("participationScenarios",item.participationScenarios.map(s=>s.id===scenario.id
          ? withScenarioQuote(s,s.customerPriceNet ?? s.customerPriceGross,s.customerPriceNet!=null,Number(text)) : s))}/>
      </label>
      <label>Прямые затраты<GroupedNumberInput min="0" data-price-field="directCosts" value={scenario.directCosts} onValueChange={(numberText) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, directCosts: Number(numberText) } : entry))} /></label><label>Накладные<GroupedNumberInput min="0" data-price-field="overheadCosts" value={scenario.overheadCosts} onValueChange={(numberText) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, overheadCosts: Number(numberText) } : entry))} /></label><label>Финансирование<GroupedNumberInput min="0" data-price-field="financingCosts" value={scenario.financingCosts} onValueChange={(numberText) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, financingCosts: Number(numberText) } : entry))} /></label><label>Доля партнёра, %<GroupedNumberInput min="0" max="100" data-price-field="partnerShare" value={scenario.partnerShare} onValueChange={(numberText) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, partnerShare: Number(numberText) } : entry))} /></label><label>Минимальная цена<GroupedNumberInput min="0" data-price-field="minimumPrice" value={scenario.minimumPrice} onValueChange={(numberText) => replace("participationScenarios", item.participationScenarios.map((entry) => entry.id === scenario.id ? { ...entry, minimumPrice: Number(numberText) } : entry))} /></label></div><div className="form-grid">{([["hours","Внутренние часы"],["rate","Ставка, ₽/ч"],["travel","Командировки"],["securityCost","Расходы на обеспечение"],["agentFee","Агентские"],["targetMargin","Целевая маржа, %"]] as const).map(([field,label]) => <label key={field}>{label}<GroupedNumberInput min={0} data-price-field={field} value={scenario[field] ?? ""} onValueChange={text => replace("participationScenarios", item.participationScenarios.map(s => s.id === scenario.id ? {...s, [field]: text ? Number(text) : undefined} : s))}/></label>)}</div>
      <label className="checkbox-row"><input type="checkbox" checked={scenario.zeroConfirmed === true} onChange={e => replace("participationScenarios",item.participationScenarios.map(s=>s.id===scenario.id?{...s,zeroConfirmed:e.target.checked}:s))}/>Нулевые затраты подтверждены</label>
      {finance && <p>Безубыточность с НДС {finance.breakEven == null ? "недостижима" : money(finance.breakEven)} · Цель {finance.target == null ? "недостижима" : money(finance.target)} · Минимум {money(finance.minimum)} · Наценка {finance.markup == null ? "не определена" : finance.markup.toFixed(2)+"%"}{rubleNmc(item) > 0 && scenario.customerPriceGross > rubleNmc(item) && " · Цена с НДС превышает НМЦ с НДС"}</p>}
      {finance ? <p><strong>Цена без НДС</strong> {money(finance.priceNet)} · <strong>НДС</strong> {money(finance.outputVat)} · <strong>Итого</strong> {money(finance.priceGross)} · <strong>Прибыль:</strong> {money(finance.profit)} · <strong>Маржа:</strong> {finance.margin.toFixed(1)}% · <strong>Запас:</strong> {money(finance.headroom)}</p> : <div className="notice error"><strong>Сценарий не рассчитан.</strong><span>{error}</span></div>}</div>)}<h3>Денежный поток</h3><p className="help-text">Расчёт по остатку на конец дня. Порядок поступлений и выплат внутри одного дня не учитывается.</p>{cash.undatedEvents > 0 && <div className="notice warning">Не учтено событий без даты или корректной суммы: {cash.undatedEvents}. Расчёт неполный.</div>}{cash.maximumCashGap > 0 && <div className="notice error"><strong>Максимальный кассовый разрыв: {money(cash.maximumCashGap)}</strong><span>Дата: {cash.maximumCashGapDate || "не определена"}.</span></div>}{item.cashFlow.map((event) => <div className="checklist-row price-row" key={event.id}><input type="date" value={event.date} onChange={(change) => replace("cashFlow", item.cashFlow.map((entry) => entry.id === event.id ? { ...entry, date: change.target.value } : entry))} /><input aria-label="Событие" value={event.title} placeholder="Событие" onChange={(change) => replace("cashFlow", item.cashFlow.map((entry) => entry.id === event.id ? { ...entry, title: change.target.value } : entry))} /><GroupedNumberInput aria-label="Сумма" value={event.amount} placeholder="+ поступление / − выплата" onValueChange={(numberText) => replace("cashFlow", item.cashFlow.map((entry) => entry.id === event.id ? { ...entry, amount: Number(numberText) } : entry))} /></div>)}</>}

    {section === "resources" && <><button className="secondary" type="button" onClick={() => replace("resourcePlan", [...item.resourcePlan, emptyResourceAllocation()])}>Добавить назначение</button>{conflicts.length > 0 && <div className="notice error">{conflicts.map((conflict) => <span key={conflict.id}>{conflict.reason}</span>)}</div>}{item.resourcePlan.map((allocation) => <div className="surface compact-card" key={allocation.id}><div className="form-grid"><label>Сотрудник / снимок<select value={allocation.staffSnapshotId} onChange={(event) => { const link = item.team.find((entry) => entry.id === event.target.value); replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, staffSnapshotId: event.target.value, title: link?.title || entry.title } : entry)); }}><option value="">Выберите…</option>{item.team.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}</select></label><label>Роль<input value={allocation.role} onChange={(event) => replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, role: event.target.value } : entry))} /></label><label>С<input type="date" value={allocation.startDate} onChange={(event) => replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, startDate: event.target.value } : entry))} /></label><label>По<input type="date" value={allocation.endDate} onChange={(event) => replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, endDate: event.target.value } : entry))} /></label><label>Загрузка, %<GroupedNumberInput min="0" max="100" value={allocation.loadPercent} onValueChange={(numberText) => replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, loadPercent: Number(numberText) } : entry))} /></label><label className="checkbox-row"><input type="checkbox" checked={allocation.availabilityConfirmed} onChange={(event) => replace("resourcePlan", item.resourcePlan.map((entry) => entry.id === allocation.id ? { ...entry, availabilityConfirmed: event.target.checked } : entry))} /> Доступность подтверждена</label></div></div>)}</>}

    {section === "application" && <><div className={`notice ${completeness.ready ? "success" : "error"}`}><strong>{completeness.ready ? "Комплект готов к ручной финальной проверке" : completeness.unassessed ? "Комплект ещё не проверен" : "Комплект пока не готов"}</strong><span>Блокирующие замечания: {completeness.blockers.length}; отсутствуют: {completeness.missing.length}; ошибки файлов: {completeness.invalidFiles.length}; устаревшие подтверждения: {completeness.staleEvidence.length}.</span></div><ul className="plain-list">{completeness.blockers.map((entry, index) => <li key={`blocker-${index}`}>{entry}</li>)}{completeness.missing.map((entry) => <li key={`missing-${entry}`}>Нет: {entry}</li>)}{completeness.invalidFiles.map((entry) => <li key={`invalid-${entry}`}>Проверить файл: {entry}</li>)}{completeness.staleEvidence.map((entry) => <li key={`stale-${entry}`}>Обновить подтверждение: {entry}</li>)}</ul><p className="help-text">Автоматическая проверка не заменяет контроль подписей, печатей и требований площадки.</p></>}

    {section === "result" && <><div className="form-grid"><label>Результат<select value={item.resultDetails.outcome} onChange={(event) => replace("resultDetails", { ...item.resultDetails, outcome: event.target.value as typeof item.resultDetails.outcome }, false)}><option>Не завершена</option><option>Победа</option><option>Проигрыш</option><option>Отмена</option><option>Отказ от участия</option></select></label><label>Начальная цена<GroupedNumberInput min={0} value={item.resultDetails.initialPrice} onValueChange={(numberText) => replace("resultDetails", { ...item.resultDetails, initialPrice: Number(numberText) }, false)} /></label><label>Финальная цена<GroupedNumberInput min={0} value={item.resultDetails.finalPrice} onValueChange={(numberText) => replace("resultDetails", { ...item.resultDetails, finalPrice: Number(numberText) }, false)} /></label><label>Лучшая известная цена<GroupedNumberInput min={0} value={item.resultDetails.bestKnownPrice} onValueChange={(numberText) => replace("resultDetails", { ...item.resultDetails, bestKnownPrice: Number(numberText) }, false)} /></label><label>Фактические затраты<GroupedNumberInput min={0} value={item.resultDetails.actualCosts} onValueChange={(numberText) => { const actualCosts = Number(numberText); const actualProfit = item.resultDetails.finalPrice - actualCosts; replace("resultDetails", { ...item.resultDetails, actualCosts, actualProfit, actualMargin: item.resultDetails.finalPrice ? actualProfit / item.resultDetails.finalPrice * 100 : 0 }, false); }} /></label><label>Фактическая прибыль<GroupedNumberInput readOnly value={item.resultDetails.actualProfit} /></label><label className="wide">Причина результата<textarea rows={2} value={item.resultDetails.reason} onChange={(event) => replace("resultDetails", { ...item.resultDetails, reason: event.target.value }, false)} /></label><label className="wide">Отличие прогноза от факта<textarea rows={2} value={item.resultDetails.forecastDifference} onChange={(event) => replace("resultDetails", { ...item.resultDetails, forecastDifference: event.target.value }, false)} /></label><label className="wide">Уроки<textarea rows={3} value={item.resultDetails.lessons} onChange={(event) => replace("resultDetails", { ...item.resultDetails, lessons: event.target.value }, false)} /></label><label className="checkbox-row"><input type="checkbox" checked={item.resultDetails.confirmed} onChange={(event) => replace("resultDetails", { ...item.resultDetails, confirmed: event.target.checked }, false)} /> Данные подтверждены пользователем</label></div></>}
  </div>;
}
