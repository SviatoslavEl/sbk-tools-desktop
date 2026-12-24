import {canDiscloseContract, experienceAmount, type AmountBasis} from "./evidence";
import { matchTerms } from "../search/terms";
import type { ContractData } from "./types";

export interface ContractSelectionCriteria {
  procurementTitle: string;
  legalEntity: string;
  legalEntityId?:string;
  requirePayment?:boolean;
  requireAssignment?:boolean;
  keywords: string;
  minAmount: number;
  maxAmount?: number;
  amountBasis?: AmountBasis;
  strict?: boolean;
  industry?: string;
  serviceType?: string;
  contractRole?: string;
  stage?: ContractData["stage"] | "";
  endDateFrom?: string;
  endDateTo?: string;
  reviewOnly?: boolean;
  completedOnly: boolean;
  disclosureOnly: boolean;
}

export interface ContractMatch { score: number; reasons: string[] }

export function matchContract(contract: ContractData, criteria: ContractSelectionCriteria): ContractMatch {
  const reasons: string[] = [];
  let score = 0;
  const searchable = [contract.subject, contract.workScope, contract.industry, contract.serviceType, ...(contract.standards || [])].join(" ").toLowerCase();
  const query = [criteria.procurementTitle, criteria.keywords].filter(Boolean).join(" ");
  const result = matchTerms(query, searchable, { procurement: true });
  if (result.kind !== "exact") return { score: 0, reasons: [result.reason] };
  if (result.matched.length) {
    score += Math.min(60, Math.max(result.matched.length, query.trim().split(/\s+/u).length) * 12);
    reasons.push("Совпадают " + query.trim() + " · " + result.matched.join(", "));
  }
  if (criteria.legalEntity && contract.performingLegalEntity === criteria.legalEntity) { score += 15; reasons.push("Подходящее юрлицо"); }
  if (contract.stage === "Выполнен") { score += 10; reasons.push("Договор выполнен"); }
  if (contract.reviewAvailable) { score += 5; reasons.push("Есть отзыв"); }
  if (canDiscloseContract(contract)) { score += 10; reasons.push("Разрешено раскрытие"); }
  const amount=experienceAmount(contract,criteria.amountBasis);
  const threshold=Math.round(criteria.minAmount*100);
  if (amount!=null) {
    score+=5;
    reasons.push(({full:"Полная стоимость с учётом ДС",ourShare:"Стоимость нашей части",eligible:"Подходящие работы",accepted:"Подтверждено актами",paid:"Подтверждено платежами"})[criteria.amountBasis??"full"]);
  } else if(!criteria.minAmount&&!criteria.maxAmount&&!criteria.strict) {
    score+=1; reasons.push("Стоимость требует проверки");
  }
  if(criteria.legalEntityId&&criteria.legalEntityId!==contract.performingLegalEntityId)score=0;
  if (criteria.legalEntity && contract.performingLegalEntity !== criteria.legalEntity) score = 0;
  if (criteria.industry && contract.industry !== criteria.industry) score = 0;
  if (criteria.serviceType && contract.serviceType !== criteria.serviceType) score = 0;
  if (criteria.contractRole && contract.contractRole !== criteria.contractRole) score = 0;
  if (criteria.stage && contract.stage !== criteria.stage) score = 0;
  if (criteria.completedOnly && !["Выполнен","Закрыт"].includes(contract.stage)) score = 0;
  if (criteria.reviewOnly && !contract.reviewAvailable) score = 0;
  if (criteria.disclosureOnly && !canDiscloseContract(contract)) score = 0;
  if ((criteria.minAmount || criteria.strict) && (amount==null || (criteria.strict?amount<=threshold:amount<threshold))) score=0;
  if (criteria.maxAmount && (amount==null||amount>Math.round(criteria.maxAmount*100))) score = 0;
  if (criteria.endDateFrom && (!contract.endDate || contract.endDate < criteria.endDateFrom)) score = 0;
  if (criteria.endDateTo && (!contract.endDate || contract.endDate > criteria.endDateTo)) score = 0;
  return { score: Math.min(100, score), reasons };
}
