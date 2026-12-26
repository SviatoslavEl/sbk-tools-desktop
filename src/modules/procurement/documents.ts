import { criterion, verifiedExperience, type LiveContracts } from "./assessment";
import { complianceSummary } from "./domain";
import type { LiveStaff } from "./staffProof";
import { currencyLabel, contractAmountText } from "../contracts/contractAmount";
import { canDiscloseContract } from "../contracts/evidence";
import { effectiveAmount } from "../contracts/validation";
import { reviewCalculationSnapshot } from "../calculator/snapshot";
import type { ContractData } from "../contracts/types";
import { currentStaffDocuments, type StaffData } from "../staff/types";
import { procurementCurrency } from "./invitationPrice";
import type { ProcurementData } from "./types";

export const html = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] || character);
export const safeBase = (value: string) => value.replace(/[^\p{L}\p{N}._ -]+/gu, "_").trim() || "закупка";
export const money = (value: number, maximumFractionDigits = 2) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits }).format(value) + " ₽";
/** Existing records use zero for an unfilled NMC; do not present it as a price. */
export const nmcLabel = (value: number, notRequired = false, currency = "RUB") => Number.isFinite(value) && value > 0 ? currency === "RUB" ? money(value) : value.toLocaleString("ru-RU",{ maximumFractionDigits:2 }) + " " + (currency || "· уточните валюту") : notRequired && value === 0 ? "Заказчик не установил" : "Не указана";

export function documentHtml(item: ProcurementData, title: string, body: string) {
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><title>${html(title)}</title><style>body{font:14px/1.5 Arial,sans-serif;max-width:960px;margin:36px auto;color:#17221d}h1,h2{color:#226b37}table{width:100%;border-collapse:collapse}th,td{padding:8px;border:1px solid #b9c9bd;text-align:left;vertical-align:top}.meta{color:#607067;font-size:12px}.warn{color:#9b2d34}.muted{color:#607067}</style><h1>${html(title)}</h1><p class="meta">Шаблон SBK-PROCUREMENT/1 · создано ${html(new Date().toLocaleString("ru-RU"))}</p><p><b>Закупка:</b> ${html(item.name)}<br><b>Заказчик:</b> ${html(item.customer)}<br><b>Предмет:</b> ${html(item.subject)}<br><b>НМЦ:</b> ${html(nmcLabel(item.nmc, item.nmcNotRequired === true,procurementCurrency(item)))}</p>${body}</html>`;
}

export function reviewedMatrix(item: ProcurementData, liveStaff?: LiveStaff, liveContracts?: LiveContracts) {
  const requirements = item.requirements.map(row =>
    row.status === "Подтверждено" && (row.evidenceKind === "Сотрудник" || row.evidenceKind === "Опыт")
      && !criterion(item, row, liveStaff, liveContracts).confirmed
      ? { ...row, status: "Требует уточнения" as const }
      : row,
  );
  return { requirements, ...complianceSummary(requirements) };
}

export function summaryBody(item: ProcurementData, liveStaff: LiveStaff, liveContracts: LiveContracts) {
  const { requirements, gaps, questions } = reviewedMatrix(item, liveStaff, liveContracts);
  return `<h2>Сводка</h2><p><b>Площадка:</b> ${html(item.platform)}<br><b>Срок подачи:</b> ${html(item.submissionDeadline)}<br><b>Статус:</b> ${html(item.status)}</p><h2>Матрица соответствия</h2><table><tr><th>Требование</th><th>Источник</th><th>Подтверждение</th><th>Статус</th></tr>${requirements.map((row) => `<tr><td>${html(row.text)}</td><td>${html(row.source)}</td><td>${html([row.evidenceKind, row.evidence].filter(Boolean).join(" · "))}</td><td>${html(row.status)}</td></tr>`).join("")}</table><h2>Чек-лист подачи</h2><ul>${item.checklist.map((row) => `<li>${row.done ? "☑" : "☐"} ${html(row.text)} — ${html(row.responsible)}</li>`).join("")}</ul><h2>Пробелы и вопросы</h2><ul>${gaps.map((row) => `<li class="warn">${html(row.text)}: ${html(row.status)}</li>`).join("")}${questions.map((question) => `<li>${html(question)}</li>`).join("")}</ul>`;
}

export function anonymousCalculationBody(item: ProcurementData) {
  const rows = item.calculations.map((link, index) => {
    const checked = reviewCalculationSnapshot(link.snapshot);
    if (!checked.available) return `<tr><td>${index + 1}</td><td>Вариант ${index + 1}</td><td colspan="4">Расчёт требует проверки</td></tr>`;
    const calculation = checked.data;
    return `<tr><td>${index + 1}</td><td>${html(`Вариант ${index + 1}`)}</td><td>${html(money(checked.result.priceGross))}</td><td>${html(calculation.targetType === "markup" ? "Наценка" : "Маржа")}</td><td>${html(Number(calculation.targetValue) || 0)}%</td><td>${"—"}</td></tr>`;
  }).join("");
  return `<h2>Обезличенные варианты расчёта</h2><p class="muted">Наименования контрагентов, сотрудников и внутренние реквизиты не включены.</p><table><tr><th>№</th><th>Вариант</th><th>Итоговая цена, ₽</th><th>Целевой показатель</th><th>Значение</th><th>Комментарий</th></tr>${rows || '<tr><td colspan="6">Расчёты не выбраны.</td></tr>'}</table>`;
}

export function workAllocationBody(item: ProcurementData) {
  const total = item.partners.reduce((sum, partner) => sum + partner.workShare, 0);
  return `<h2>Распределение работ</h2><table><tr><th>Участник</th><th>Роль</th><th>Доля, %</th><th>Зона ответственности</th></tr>${item.partners.map((partner) => `<tr><td>${html(partner.name)}</td><td>${html(partner.role)}</td><td>${html(partner.workShare)}</td><td>${html(partner.responsibility)}</td></tr>`).join("") || '<tr><td colspan="4">Партнёры не добавлены.</td></tr>'}<tr><td colspan="2"><b>Итого</b></td><td><b>${html(total)}%</b></td><td>${total > 100 ? '<span class="warn">Доля превышает 100%</span>' : ""}</td></tr></table>`;
}

export function experienceReferenceBody(item: ProcurementData) {
  const submitted=item.requirements.filter(row=>row.evidenceKind==="Опыт" && row.status!=="Неприменимо" && row.rule?.proofIds?.length);
  if(submitted.length) {
    return submitted.map((requirement,i)=>{
      const result=verifiedExperience(item,requirement)?.result;
      if(!result)return "";
      const entries=item.experience.filter(link=>result.byRecord.has(link.sourceId));
      if(entries.some(link=>!canDiscloseContract(link.snapshot as unknown as ContractData))) throw Error("Нет разрешения на передачу реквизитов договора.");
      if(new Set(entries.map(l=>l.sourceId)).size!==entries.length)throw Error("Проверьте повторные снимки договора.");
      return "<h2>Справка об опыте · "+(i+1)+"</h2><table><tr><th>Договор</th><th>Заказчик</th><th>Предмет</th><th>Зачтено, ₽</th></tr>"+
        entries.map(l=>"<tr><td>"+html(l.snapshot.number)+"</td><td>"+html(l.snapshot.customer)+"</td><td>"+html(l.snapshot.subject)+"</td><td>"+html(contractAmountText(result.byRecord.get(l.sourceId)!/100))+"</td></tr>").join("")+
        "</table><p>Единиц · "+result.count+" · Итого "+html(contractAmountText(result.total))+" ₽</p>";
    }).join("");
  }
  const rows = item.experience.filter(({snapshot:s}) => [s.disclosureAllowed,s.discloseCustomer,s.discloseNumber,s.discloseSubject,s.discloseAmount].every(v => v === true)).map((link, index) => {
    const contract = link.snapshot as unknown as Partial<ContractData>;
    return `<tr><td>${index + 1}</td><td>${html(contract.number)}</td><td>${html(contract.date)}</td><td>${html(contract.customer)}</td><td>${html(contract.subject)}</td><td>${html(contractAmountText(effectiveAmount(contract as ContractData)) + " " + currencyLabel(contract.currency))}</td><td>${html(contract.stage)}</td></tr>`;
  }).join("");
  return `<h2>Справка об опыте</h2><p class="muted">Включены только договоры, явно выбранные пользователем в карточке закупки.</p><table><tr><th>№</th><th>Договор</th><th>Дата</th><th>Заказчик</th><th>Предмет</th><th>Сумма</th><th>Статус</th></tr>${rows || '<tr><td colspan="7">Договоры не выбраны.</td></tr>'}</table>`;
}

export function teamListBody(item: ProcurementData) {
  const rows = item.team.filter(({snapshot:s}) => s.disclosureAllowed === true && !(Array.isArray(s.documents) && s.documents.some(d=>d?.disclosureBlocked))).map((link, index) => {
    const person = link.snapshot as unknown as Partial<StaffData>;
    // The export handler also checks live permissions and the captured version
    // immediately before writing. Never list every document in a staff card.
    const selected = item.requirements.flatMap(row => {
      const proof = row.rule?.staffProof;
      return row.evidenceKind === "Сотрудник" && proof?.linkId === link.id && criterion(item,row).confirmed ? [proof] : [];
    });
    const jobs = person.organizationalAssignments?.filter(job => selected.some(proof => proof.assignmentId === job.id)) ?? [];
    const positions = [...new Set(jobs.map(job => job.position))].join(", ");
    const basis = [...new Set(jobs.map(job => job.engagementType))].join(", ");
    const documents = currentStaffDocuments(person.documents).filter(d => !d.disclosureBlocked && selected.some(proof => proof.documentId === d.id && proof.sha256 === d.sha256))
      .map(d => [d.name || d.type, d.issuer, d.expiresDate ? "до " + d.expiresDate : d.unlimited ? "бессрочно" : ""].filter(Boolean).join(" · ")).join("; ") || "—";
    return `<tr><td>${index + 1}</td><td>${html(person.fullName)}</td><td>${html(positions || person.role)}</td><td>${html(person.qualification)}</td><td>${html(person.experienceYears || "требует проверки")}</td><td>${html(basis || person.basis)}</td><td>${html(documents)}</td></tr>`;
  }).join("");
  return `<h2>Состав команды</h2><p class="muted">Включены только сотрудники, явно выбранные пользователем.</p><table><tr><th>№</th><th>ФИО</th><th>Роль</th><th>Квалификация</th><th>Стаж, лет</th><th>Основание</th><th>Подтверждающие документы</th></tr>${rows || '<tr><td colspan="7">Сотрудники не выбраны.</td></tr>'}</table>`;
}
