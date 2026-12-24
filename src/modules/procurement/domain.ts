import { assessment } from "./assessment";
import type { CashFlowEvent, ContractRisk, GoNoGoCriterion, ProcurementData, ProcurementDocumentVersion, ProcurementRequirement, ResourceAllocation } from "./types";
import type { ContractData } from "../contracts/types";
import type { StaffData } from "../staff/types";
import { calendarDaysUntil, submissionPending } from "./deadlines";
import { toNet } from "../calculator/engine";
import { vatRates, type VatRate } from "../calculator/types";
import { documentIsValid, isProfessionalCertificate, isCredentialLabel } from "../staff/selection";
import { canDiscloseContract } from "../contracts/evidence";
import { matchTerms } from "../search/terms";

export type RebidPreset = "comfort" | "working-minimum" | "any-price";
export interface RebidStep { number: number; price: number; reduction: number; profit: number; margin: number; loss: boolean; }

export function buildRebidSteps(nmc: number, cost: number, count: number, reductionPercent: number, preset: RebidPreset, vatRate: VatRate): RebidStep[] {
  const roundedNmc = Math.round(nmc * 100);
  const nmcMinor = roundedNmc / 100 > nmc ? roundedNmc - 1 : roundedNmc;
  const costMinor = Math.round(cost * 100);
  if (!Number.isSafeInteger(nmcMinor) || nmcMinor <= 0 || !Number.isSafeInteger(costMinor) || cost < 0) {
    throw new Error("Укажите положительную НМЦ и неотрицательные затраты без НДС.");
  }
  if (!vatRates.includes(vatRate)) throw new Error("Выберите ставку НДС для цены предложения.");
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error("Количество шагов должно быть от 1 до 20.");
  if (!Number.isFinite(reductionPercent) || reductionPercent <= 0 || reductionPercent > 50) throw new Error("Снижение должно быть больше 0 и не более 50%.");

  const markup = preset === "comfort" ? 15 : 3;
  const grossFloor = preset === "any-price" ? 0n : (BigInt(costMinor) * BigInt(100 + markup) * BigInt(100 + vatRate) + 9999n) / 10000n;
  if (grossFloor > BigInt(nmcMinor)) {
    throw new Error("Минимальная цена выбранной стратегии с НДС выше НМЦ. Выберите другую стратегию или проверьте затраты.");
  }
  const floor = Number(grossFloor);
  const steps: RebidStep[] = [];
  for (let index = 0; index < count; index++) {
    const priceMinor = Math.max(floor, Math.round(nmcMinor * (1 - reductionPercent / 100 * index)));
    if (priceMinor <= 0) break;
    if (steps[steps.length - 1]?.price === priceMinor / 100) continue;
    const priceNetMinor = Math.round(toNet(priceMinor, vatRate, "with-vat"));
    const profitMinor = priceNetMinor - costMinor;
    const profit = profitMinor / 100;
    steps.push({ number: steps.length + 1, price: priceMinor / 100, reduction: (nmcMinor - priceMinor) / 100,
      profit, margin: priceNetMinor ? profitMinor / priceNetMinor * 100 : 0, loss: profitMinor < 0 });
    if (priceMinor === floor) break;
  }
  return steps;
}

export function procurementNmcIssue(item: ProcurementData, allowUnknown = false): string | undefined {
  if (!Number.isFinite(item.nmc) || item.nmc < 0) return "НМЦ должна быть конечной неотрицательной суммой.";
  if (item.nmcNotRequired === true) return item.nmc === 0 ? undefined : "НМЦ указана. Снимите отметку «Заказчик не установил НМЦ» или очистите сумму.";
  if (item.nmc === 0 && !allowUnknown) return "Укажите НМЦ больше нуля или отметьте, что заказчик её не установил.";
}

export function complianceSummary(requirements: ProcurementRequirement[]) {
  const gaps = requirements.filter((item) => ["Не подтверждено", "Частично подтверждено", "Требует уточнения", "Истечёт до подачи", "Истечёт до завершения работ"].includes(item.status));
  const questions = requirements.filter((item) => item.status === "Требует уточнения" || item.question.trim()).map((item) => item.question.trim() || item.text);
  return { confirmed: requirements.filter((item) => item.status === "Подтверждено").length, total: requirements.length, gaps, questions };
}

const percentValid = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100;

export function criterionWeightIssue(criteria: GoNoGoCriterion[]) {
  const invalid = criteria.find(({ weight }) => !percentValid(weight));
  if (invalid) return `Некорректно задан вес критерия «${invalid.title.trim() || "Без названия"}». Укажите число от 0 до 100.`;
}

export function calculateGoNoGo(criteria: GoNoGoCriterion[]) {
  const issue = criterionWeightIssue(criteria);
  if (issue) return { score: 0, decision: "Решение не принято" as const, blockingFailure: false, blockingPending: true, issue };
  const assessed = criteria.filter((criterion) => criterion.status !== "Не оценено");
  const totalWeight = assessed.reduce((sum, criterion) => sum + criterion.weight, 0);
  const earnedWeight = criteria.reduce((sum, criterion) => {
    const factor = criterion.status === "Соответствует" ? 1 : criterion.status === "При условии" ? 0.5 : 0;
    return sum + criterion.weight * factor;
  }, 0);
  const blockingFailure = criteria.some((criterion) => criterion.blocking && criterion.status === "Не соответствует");
  const blockingPending = criteria.some((criterion) => criterion.blocking && ["При условии", "Не оценено"].includes(criterion.status));
  const score = totalWeight > 0 ? earnedWeight / totalWeight * 100 : 0;
  const decision = assessed.length === 0 ? "Решение не принято"
    : blockingFailure || (assessed.length === criteria.length && score < 40) ? "Не участвовать"
      : blockingPending || assessed.length < criteria.length || score < 75 ? "Участвовать при выполнении условий"
        : "Участвовать";
  return { score, decision: decision as ProcurementData["goNoGoDecision"]["calculated"], blockingFailure, blockingPending, issue };
}

export function confirmGoNoGo(item: ProcurementData, decision: ProcurementData["goNoGoDecision"]["confirmed"], author: string, comment: string, now = new Date()) {
  const assessment = calculateGoNoGo(item.goNoGoCriteria);
  if (assessment.issue) throw new Error(assessment.issue);
  if (!author.trim()) throw new Error("Укажите автора решения.");
  return { ...item, decisionHistory: [...(item.decisionHistory ?? []), ...(item.goNoGoDecision.decidedAt ? [item.goNoGoDecision] : [])], goNoGoDecision: { calculated: assessment.decision, confirmed: decision, author: author.trim(), decidedAt: now.toISOString(), comment: comment.trim(), inputRevision: item.revision, requiresReview: false } };
}

export function markSignificantChange(item: ProcurementData): ProcurementData {
  const revision = item.revision + 1;
  return { ...item, revision, goNoGoDecision: { ...item.goNoGoDecision, requiresReview: item.goNoGoDecision.confirmed !== "Решение не принято" && item.goNoGoDecision.inputRevision < revision } };
}

export function replaceDocumentVersion(item: ProcurementData, version: ProcurementDocumentVersion): ProcurementData {
  const previousVersions = item.documentVersions.filter((entry) => entry.documentId === version.documentId);
  if (previousVersions.some((entry) => entry.sha256 === version.sha256)) throw new Error("Такая версия документа уже добавлена.");
  const previous = previousVersions[previousVersions.length - 1];
  const nextVersion = previous && !version.supersedesVersionId ? { ...version, supersedesVersionId: previous.versionId } : version;
  const requirements = item.requirements.map((requirement) => ({ ...requirement, evidenceLinks: requirement.evidenceLinks.map((evidence) => evidence.documentId === version.documentId && evidence.versionId !== version.versionId ? { ...evidence, stale: true } : evidence) }));
  return markSignificantChange({ ...item, requirements, documentVersions: [...item.documentVersions, nextVersion] });
}

export function cashFlowSummary(events: CashFlowEvent[]) {
  let balance = 0;
  let minimumBalance = 0;
  let minimumDate = "";
  const byDate = new Map<string, CashFlowEvent[]>();
  for (const event of events) {
    if (!event.date || !Number.isFinite(event.amount)) continue;
    byDate.set(event.date, [...(byDate.get(event.date) || []), event]);
  }
  const timeline: Array<CashFlowEvent & { balance: number }> = [];
  for (const [date, entries] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    balance = (Math.round(balance * 100) + entries.reduce((sum, event) => sum + Math.round(event.amount * 100), 0)) / 100;
    if (balance < minimumBalance) { minimumBalance = balance; minimumDate = date; }
    // No order within a day is supplied by the user: show the end-of-day balance.
    timeline.push(...entries.map((event) => ({ ...event, balance })));
  }
  return { timeline, closingBalance: balance, maximumCashGap: Math.abs(Math.min(0, minimumBalance)), maximumCashGapDate: minimumDate, undatedEvents: events.filter((event) => !event.date || !Number.isFinite(event.amount)).length };
}

export function scenarioIssue(scenario: ProcurementData["participationScenarios"][number], includeName = true) {
  const name = scenario.name || "Без названия";
  if (!percentValid(scenario.vatRate)) return includeName ? `Ставка НДС сценария «${name}» должна быть от 0 до 100%.` : "Ставка НДС должна быть от 0 до 100%.";
  if (!percentValid(scenario.partnerShare)) return `Некорректно задана доля партнёра в сценарии «${name}». Укажите от 0 до 100%.`;
  if ([scenario.customerPriceGross, scenario.directCosts, scenario.overheadCosts, scenario.financingCosts, scenario.minimumPrice]
    .some((value) => !Number.isFinite(value) || value < 0)) return `Некорректно заполнены цены или затраты сценария «${name}». Укажите неотрицательные суммы.`;
}

export function scenarioFinancials(scenario: ProcurementData["participationScenarios"][number]) {
  const issue = scenarioIssue(scenario, false);
  if (issue) throw new Error(issue);
  const { hours = 0, rate = 0, travel = 0, securityCost = 0, agentFee = 0, targetMargin = 0 } = scenario;
  if (hours > 0 && !rate) throw new Error("Уточните часовую ставку.");
  if (!percentValid(targetMargin) || !Number.isFinite(hours) || hours < 0 || !Number.isFinite(rate) || rate < 0) throw new Error("Проверьте ставку, часы и целевую маржу.");
  const cents = (n: number) => {
    const x = Math.round(n * 100);
    if (!Number.isSafeInteger(x) || n < 0) throw new Error("Проверьте суммы сценария.");
    return x;
  };
  const gross = cents(scenario.customerPriceGross);
  const vat = Math.round(scenario.vatRate * 100);
  const share = Math.round(scenario.partnerShare * 100);
  const ratio = (value: number, numerator: number, denominator: number, up = false) => {
    const result = Number((BigInt(value) * BigInt(numerator) + BigInt(up ? denominator - 1 : Math.floor(denominator / 2))) / BigInt(denominator));
    if (!Number.isSafeInteger(result)) throw new Error("Сумма выходит за допустимые пределы.");
    return result;
  };
  const net = ratio(gross, 10000, 10000 + vat);
  const fixed = [scenario.directCosts, scenario.overheadCosts, scenario.financingCosts, travel, agentFee, securityCost, hours * rate].map(cents).reduce((a,b) => a + b, 0);
  if (!fixed && !scenario.zeroConfirmed) throw new Error("Себестоимость не подтверждена. Введите затраты или подтвердите нулевые.");
  if(share===10000 && fixed>0)throw new Error("При доле партнёра 100% и ненулевых затратах безубыточная цена недостижима.");
  const partner = ratio(net, share, 10000);
  const total = fixed + partner;
  if (!Number.isSafeInteger(total)) throw new Error("Превышена точность суммы затрат.");
  const priceFor = (margin: number) => {
    const base = 10000 - share - Math.round(margin * 100);
    return base > 0 ? ratio(ratio(fixed, 10000, base, true), 10000 + vat, 10000, true) / 100 : null;
  };
  const minimum = Math.max(scenario.minimumPrice, priceFor(0) ?? 0);
  return { priceNet: net / 100, outputVat: (gross-net)/100, partnerCost: partner/100, fullCosts: total/100,
    profit: (net-total)/100, margin: net ? (net-total)/net*100 : 0, markup: total ? (net-total)/total*100 : null,
    profitability: total ? (net-total)/total*100 : null, headroom: (gross-cents(minimum))/100,
    breakEven: priceFor(0), target: priceFor(targetMargin), minimum };

}

export function resourceConflicts(entries: ResourceAllocation[]) {
  const conflicts: Array<{ id: string; staffSnapshotId: string; firstId: string; secondId: string; reason: string }> = [];
  for (const staffSnapshotId of new Set(entries.map((entry) => entry.staffSnapshotId).filter(Boolean))) {
    const allocations = entries.filter((entry) => entry.staffSnapshotId === staffSnapshotId);
    const emitted = new Set<string>();
    for (const date of new Set(allocations.map((entry) => entry.startDate || "0000-01-01"))) {
      const active = allocations.filter((entry) => (!entry.startDate || entry.startDate <= date) && (!entry.endDate || entry.endDate >= date));
      const load = active.reduce((sum, entry) => sum + (Number.isFinite(entry.loadPercent) ? Math.max(0, entry.loadPercent) : 0), 0);
      const id = active.map((entry) => entry.id).sort().join(":");
      if (load <= 100 || emitted.has(id)) continue;
      emitted.add(id);
      conflicts.push({ id, staffSnapshotId, firstId: active[0].id, secondId: active[1]?.id || active[0].id,
        reason: `${active[0].title || "Сотрудник"}: суммарная загрузка ${load}% превышает 100%${date === "0000-01-01" ? " (период не указан)" : ` на ${date}`}. Назначений: ${active.length}.` });
    }
  }
  return conflicts;
}

const contractRules: Array<{ id: string; category: string; severity: ContractRisk["severity"]; pattern: RegExp; explanation: string; action: string }> = [
  { id: "penalties", category: "Штрафы и пени", severity: "Высокий", pattern: /пен[яи]|штраф/iu, explanation: "Найдены условия о санкциях. Размер и предел ответственности нужно проверить вручную.", action: "Сопоставить санкции с ценой и сроками договора." },
  { id: "unlimited-liability", category: "Неограниченная ответственность", severity: "Критический", pattern: /неограниченн\w+\s+ответственност|в полном объ[её]ме убыт/iu, explanation: "Правило обнаружило возможную неограниченную ответственность.", action: "Предложить предельный размер ответственности." },
  { id: "unilateral-scope", category: "Одностороннее изменение объёма", severity: "Высокий", pattern: /односторонн\w+.*измен.*объ[её]м|заказчик вправе измен/iu, explanation: "Заказчик может менять объём без явного согласования.", action: "Уточнить предел изменения и порядок пересмотра цены." },
  { id: "acceptance", category: "Критерии приёмки", severity: "Средний", pattern: /по усмотрению заказчика|критери.*при[её]мк.*не определ/iu, explanation: "Критерии приёмки могут быть неопределёнными.", action: "Зафиксировать измеримые критерии и сроки приёмки." },
  { id: "payment-delay", category: "Отсрочка оплаты", severity: "Высокий", pattern: /(?:9[0-9]|[1-9][0-9]{2,})\s*(?:(?:календарных|рабочих)\s+)?дн(?:ей|я|ь)?/iu, explanation: "Найдена длительная отсрочка, возможен кассовый разрыв.", action: "Включить стоимость финансирования в сценарий." },
  { id: "free-extra-work", category: "Дополнительные работы", severity: "Критический", pattern: /дополнительн\w+ работ\w+ без.*оплат|без увеличения цен/iu, explanation: "Возможна обязанность выполнить дополнительные работы без оплаты.", action: "Ограничить объём и согласовать изменение цены." },
  { id: "exclusive-rights", category: "Исключительные права", severity: "Высокий", pattern: /исключительн\w+ прав/iu, explanation: "Найдена передача исключительных прав.", action: "Проверить состав результатов и ранее созданные материалы." },
  { id: "subcontract-ban", category: "Запрет субподряда", severity: "Высокий", pattern: /запрещ.*субподряд|без привлечения третьих лиц/iu, explanation: "Правило обнаружило ограничение привлечения исполнителей.", action: "Сверить ограничение с выбранной схемой участия." },
  { id: "termination", category: "Расторжение и аванс", severity: "Высокий", pattern: /односторонн\w+ отказ|возврат.*аванс/iu, explanation: "Найдены условия расторжения или возврата аванса.", action: "Проверить основания, сроки и уже понесённые расходы." },
];

export function detectContractRisks(text: string): ContractRisk[] {
  return contractRules.flatMap((rule) => {
    const match = text.match(rule.pattern)?.[0];
    return match ? [{ id: crypto.randomUUID(), category: rule.category, severity: rule.severity, ruleId: rule.id, match, explanation: rule.explanation, action: rule.action, publicComment: `Просим уточнить условие: ${rule.category.toLowerCase()}.`, accepted: false }] : [];
  });
}

export function applicationCompleteness(item: ProcurementData) {
  const missing = item.checklist.filter((entry) => entry.mandatory && !entry.done).map((entry) => entry.text || "Обязательный пункт без названия");
  const invalidFiles = item.checklist.filter((entry) => entry.done && (!entry.fileVersionId || entry.validation.trim() || !item.documentVersions.some((document) => document.versionId === entry.fileVersionId && document.relativePath))).map((entry) => entry.text || "Пункт заявки");
  const staleEvidence = item.requirements.flatMap((requirement) => requirement.evidenceLinks.filter((entry) => entry.stale).map(() => requirement.text));
  const blockers: string[] = [];
  if (!item.name.trim() || !item.customer.trim() || !item.subject.trim()) blockers.push("Заполните название, заказчика и предмет закупки.");
  const nmcIssue = procurementNmcIssue(item);
  if (nmcIssue) blockers.push(nmcIssue);
  if (!item.submissionDeadline) blockers.push("Укажите срок подачи заявки.");
  if (item.requirements.length === 0) blockers.push("Требования закупки ещё не проверены.");
  for (const requirement of item.requirements) {
    if (requirement.mandatory && !["Подтверждено", "Неприменимо"].includes(requirement.status)) blockers.push(`Обязательное требование не закрыто: ${requirement.text || "без названия"}.`);
  }
  if (item.checklist.length === 0) blockers.push("Комплект заявки ещё не определён.");
  const decision = item.goNoGoDecision;
  if (!["Участвовать", "Участвовать при выполнении условий"].includes(decision.confirmed) || !decision.author.trim() || !decision.decidedAt) blockers.push("Решение об участии не подтверждено.");
  else if (decision.requiresReview || decision.inputRevision < item.revision) blockers.push("Решение об участии требует пересмотра.");
  if (decision.confirmed === "Участвовать при выполнении условий") blockers.push("Проверьте и закройте условия участия, затем подтвердите решение.");
  const internal = calculateGoNoGo(item.goNoGoCriteria);
  const verified=assessment(item);
  if (!item.applicantId) blockers.push("Не выбрано юрлицо участника.");
  for(const entry of verified.pending) blockers.push("Не проверены источник и подтверждение допуска · "+entry.row.text);
  if (verified.blockers.length) blockers.push("Установлены препятствия к допуску.");
  if (verified.preliminary) blockers.push("Не все исходные документы и правила проверены.");
  if (internal.decision !== "Участвовать") blockers.push(internal.issue || "Оценка критериев участия не завершена или содержит ограничения.");
  for (const scenario of item.participationScenarios) {
    const issue = scenarioIssue(scenario);
    if (issue) blockers.push(issue);
    else if (scenario.selected) { try {scenarioFinancials(scenario)} catch(e){ blockers.push(String(e)) } }
  }
  if (item.resourcePlan.some((entry) => !percentValid(entry.loadPercent))) blockers.push("Укажите загрузку сотрудников от 0 до 100%.");
  blockers.push(...resourceConflicts(item.resourcePlan).map((entry) => entry.reason));
  if (item.resourcePlan.some((entry) => !entry.availabilityConfirmed)) blockers.push("Доступность назначенных сотрудников не подтверждена.");
  const unassessed = !item.requirements.length && !item.checklist.length;
  return { ready: blockers.length === 0 && missing.length === 0 && invalidFiles.length === 0 && staleEvidence.length === 0, unassessed, blockers, missing, invalidFiles, staleEvidence };
}

export function procurementWarnings(item: ProcurementData, now = new Date()) {
  const warnings: string[] = [];
  const weightIssue = criterionWeightIssue(item.goNoGoCriteria);
  if (weightIssue) warnings.push(weightIssue);
  if (!item.name.trim() || !item.customer.trim() || !item.subject.trim()) warnings.push("Не заполнены название, заказчик или предмет закупки.");
  const nmcIssue = procurementNmcIssue(item, item.status === "Черновик");
  if (nmcIssue) warnings.push(nmcIssue);
  else if (item.nmc === 0 && item.nmcNotRequired !== true) warnings.push("НМЦ не указана. Заполните сумму или отметьте, что заказчик её не установил.");
  if ([item.resultDetails.finalPrice, item.resultDetails.actualCosts, item.resultDetails.initialPrice, item.resultDetails.bestKnownPrice].some((value) => !Number.isFinite(value) || value < 0)) warnings.push("Некорректно заполнены цены или фактические затраты результата: нужны конечные неотрицательные суммы.");
  if (item.resourcePlan.some((entry) => !Number.isFinite(entry.loadPercent) || entry.loadPercent < 0 || entry.loadPercent > 100 || (entry.startDate && entry.endDate && entry.startDate > entry.endDate))) warnings.push("Некорректно заполнен ресурсный план: загрузка от 0 до 100%, окончание не раньше начала.");
  if (item.partners.some((entry) => !Number.isFinite(entry.workShare) || entry.workShare < 0)) warnings.push("Некорректно заполнена доля партнёра: укажите неотрицательный процент.");
  if (item.questionDeadline && item.submissionDeadline && item.questionDeadline > item.submissionDeadline) warnings.push("Срок вопросов позже срока подачи заявки.");
  const share = item.partners.reduce((sum, partner) => sum + partner.workShare, 0);
  if (share > 100) warnings.push(`Суммарная доля партнёров ${share}% превышает 100%.`);
  for (const scenario of item.participationScenarios) {
    const issue = scenarioIssue(scenario);
    if (issue) warnings.push(issue);
  }
  const due = calendarDaysUntil(item.submissionDeadline, now);
  if (due != null && due < 0 && submissionPending(item)) warnings.push("Срок подачи истёк, но закупка не отмечена как поданная или завершённая.");
  return warnings;
}

export function daysUntil(value: string, now = new Date()) {
  return calendarDaysUntil(value, now);
}

const significantWords = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((word) => word.length >= 4));
const relevance = (need: Set<string>, values: string[]) => {
  const candidate = significantWords(values.join(" "));
  return [...need].filter((word) => candidate.has(word)).length;
};

export function suggestedExperience(item: ProcurementData, records: Array<{ id: string; payload: ContractData }>): string[] {
  const queries=[item.subject,...item.requirements.filter(row=>row.evidenceKind==="Опыт").map(row=>row.text)].filter(Boolean);
  return records
    .filter((record) => canDiscloseContract(record.payload))
    .map(({id,payload}) => {
      const field=[payload.subject,payload.industry,payload.serviceType,payload.workScope,...(payload.standards||[])].join(" ");
      const scores=queries.map(query=>matchTerms(query,field,{procurement:true}));
      return {id,score:scores.reduce((total,row)=>total+(row.kind==="exact"?row.matched.length:0),0)};
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .map((entry) => entry.id);
}

export function suggestedTeam(item: ProcurementData, records: Array<{ id: string; payload: StaffData }>, today = new Date().toLocaleDateString("sv-SE")): string[] {
  const need = significantWords([item.subject, ...item.requirements.map((row) => row.text)].join(" "));
  const certificationNeed = new Set([...need].filter((word) => !/^(сертифик|сертификац|действу|налич|требу)/u.test(word)));
  const credentialWords=[...certificationNeed].filter(isCredentialLabel);
  const deadline=item.submissionDeadline?.slice(0,10);
  const validOn = deadline > today ? deadline : today;
  return records
    .filter((record) => record.payload.disclosureAllowed===true && !record.payload.documents?.some(d=>d.disclosureBlocked))
    .filter((record) => !item.submissionDeadline || !record.payload.availableFrom || record.payload.availableFrom <= deadline)
    .filter((record) => !item.submissionDeadline || !record.payload.availableTo || record.payload.availableTo >= deadline)
    .map(({ id, payload }) => {
      const profile = [payload.role, payload.grade, payload.qualification, payload.experienceNotes, ...(payload.skills || [])];
      const certificates = (payload.documents ?? []).filter((document) => isProfessionalCertificate(document) && !document.disclosureBlocked
        && (!document.issuedDate || document.issuedDate <= today) && documentIsValid(document, validOn));
      const certificateFields = certificates.flatMap(({ type, name, seriesNumber }) => [type, name, seriesNumber]);
      if (credentialWords.length) return {id,score:relevance(new Set(credentialWords),certificates.map(c=>c.name+" "+c.type))};
      const profileMatch=matchTerms(item.subject,profile.join(" "),{procurement:true});
      const profileScore=profileMatch.kind==="exact"?profileMatch.matched.length:Math.min(1,profileMatch.matched.filter(w=>w.length>=6).length);
      return { id, score: profileScore + relevance(certificationNeed, certificateFields) };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .map((entry) => entry.id);
}
