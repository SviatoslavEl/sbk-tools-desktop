import type { ContractData, ContractDocument } from "./types";
import type { CompanyCard } from "./companies";

export type ExperienceUnit="contract"|"assignment"|"project"|"milestone";
export type AmountBasis="full"|"ourShare"|"eligible"|"accepted"|"paid";
export type EvidenceStatus="Готов"|"Нужен документ"|"Нужна проверка"|"Нельзя раскрывать"|"Не подходит";
export interface ExperienceRules {
  requireReview?: boolean;
  requireAssignment?: boolean;
  requiredDocuments?: string[];
  performingLegalEntityId?: string;
  requirePayment?: boolean;
  minAmount?: number;
  strict?: boolean;
}
type Entry={id:string;payload:ContractData};

const validDate=(day?:string)=>!!day&&/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;
const cents=(value?:number)=>{
  if(value===undefined||!Number.isFinite(value)||value<0) return null;
  const n=Math.round(value*100);
  return Number.isSafeInteger(n)&&Math.abs(value*100-n)<0.001 ? n:null;
};
export function canDiscloseContract(c: ContractData) {
  return c.disclosureAllowed===true && c.discloseCustomer===true && c.discloseNumber===true && c.discloseAmount===true && c.discloseSubject===true;
}
export function checkedDocument(d:ContractDocument){
  return !!d.relativePath && !!d.sha256 && /^[a-f\d]{64}$/i.test(d.sha256) && d.checkedHash===d.sha256 && validDate(d.verifiedAt);
}
export function canDiscloseDocument(c:ContractData,d:ContractDocument){
  return canDiscloseContract(c)&&c.discloseFiles===true&&d.releaseApproved===true&&checkedDocument(d);
}
const signedByCustomer=(d:ContractDocument)=> (d.signedBy==="customer"||d.signedBy==="both") && (d.signature==="edo"||d.signature==="verified");
function covers(c:ContractData,d:ContractDocument){
  return (d.assignmentId??"")===(c.assignmentId??"") && (d.milestoneId??"")===(c.milestoneId??"");
}
export function acceptanceDate(c:ContractData) {
  return (c.documents??[]).filter(d=>(d.type==="Акт"||d.type==="УПД")&&covers(c,d)&&checkedDocument(d)&&signedByCustomer(d)&&validDate(d.actDate))
    .map(d=>d.actDate!).sort().pop()??"";
}
function sumCovered(c:ContractData,kind:"payment"|"act"){
  const hashes=new Set<string>();
  let total=0;
  for(const d of c.documents??[]) {
    if(!covers(c,d)||!checkedDocument(d)||hashes.has(d.sha256!))continue;
    if(kind==="payment" ? d.type!=="Платёж" : !["Акт","УПД"].includes(d.type)||!signedByCustomer(d))continue;
    const value=cents(d.coveredAmount);
    if(value===null) continue;
    hashes.add(d.sha256!);
    total+=value;
  }
  return hashes.size&&Number.isSafeInteger(total)?total:null;
}
export function reachesThreshold(value:number,threshold:number,strict=false){
  const n=cents(value),limit=cents(threshold);
  return n!==null&&limit!==null&&(strict?n>limit:n>=limit);
}
export function contractEvidence(c:ContractData,rules:ExperienceRules={}) {
  const full=cents(c.adjustedAmount??c.amount);
  const a=sumCovered(c,"act"),p=sumCovered(c,"payment");
  const amount=full===null || (!c.checkedAmount&&full<1000)?null:full/100;
  const acceptedAmount=a===null?null:a/100;
  const paidAmount=p===null?null:p/100;
  const accepted=!!full&&a===full,paid=!!full&&p===full&&cents(c.paidAmount)===full;
  const missing:string[]=[],checks:string[]=[],deny:string[]=[],out:string[]=[];
  if(!canDiscloseContract(c))deny.push("Запросить разрешение на раскрытие реквизитов.");
  if(!c.discloseFiles)deny.push("Запросить разрешение на передачу файлов.");
  if(rules.performingLegalEntityId&&rules.performingLegalEntityId!==c.performingLegalEntityId)out.push("Нужен исполнитель выбранного юрлица.");
  if(!c.number||!validDate(c.date)||!c.subject||!c.customerCompanyId||!c.performingLegalEntityId)checks.push("Уточнить реквизиты и привязку сторон по ID.");
  if(amount===null)checks.push("Сверить сомнительную сумму с первоисточником.");
  if(!["Выполнен","Закрыт"].includes(c.stage))out.push("Работы не завершены.");
  if(rules.minAmount!==undefined&&amount!==null&&!reachesThreshold(amount,rules.minAmount,rules.strict))out.push("Не достигнут порог стоимости.");
  const required=new Set(["Договор",...(c.requiredDocuments??[]),...(rules.requiredDocuments??[])]);
  if(rules.requireReview)required.add("Отзыв");
  if(rules.requireAssignment||c.assignmentId)required.add("ТЗ");
  for(const type of required){
    const files=(c.documents??[]).filter(d=>d.type===type&&(type==="Договор"||covers(c,d))&&d.relativePath);
    if(!files.length){ missing.push("Приложить документ «"+type+"».");continue; }
    const verified=files.filter(d=>checkedDocument(d)&&(type!=="Договор"||d.signedBy==="both"&&signedByCustomer(d)));
    if(!verified.length)checks.push("Проверить версию и подписание документа «"+type+"».");
    else if(c.discloseFiles&&canDiscloseContract(c)&&!verified.some(d=>canDiscloseDocument(c,d))) deny.push("Разрешить проверенную версию документа «"+type+"».");
  }
  if(!accepted){
    if(!(c.documents??[]).some(d=>["Акт","УПД"].includes(d.type)&&!!d.relativePath))missing.push("Приложить акт или УПД.");
    else checks.push("Сверить подпись заказчика, этап и сумму акта.");
  }
  if(rules.requirePayment&&!paid)checks.push("Подтвердить оплату отдельным документом.");
  if(c.discloseFiles&&canDiscloseContract(c)){
    const releasable={...c,documents:(c.documents??[]).filter(d=>canDiscloseDocument(c,d))};
    if(accepted&&sumCovered(releasable,"act")!==full)deny.push("Разрешить проверенные акты по всей сумме.");
    if(rules.requirePayment&&paid&&sumCovered(releasable,"payment")!==full)deny.push("Разрешить подтверждение оплаты.");
  }
  const status:EvidenceStatus=deny.length?"Нельзя раскрывать":out.length?"Не подходит":missing.length?"Нужен документ":checks.length?"Нужна проверка":"Готов";
  return {status,reasons:[...deny,...out,...missing,...checks],ready:status==="Готов",accepted,paid,amount,acceptedAmount,paidAmount};
}
export function experienceAmount(c:ContractData,basis:AmountBasis="full") {
  const raw=basis==="full"?c.adjustedAmount??c.amount:basis==="ourShare"?c.ourShareAmount:basis==="eligible"?c.eligibleAmount:
    basis==="accepted"?contractEvidence(c).acceptedAmount:contractEvidence(c).paidAmount;
  if(raw==null||(!c.checkedAmount&&raw<10))return null;
  const value=cents(raw);
  if(value===null)return null;
  if(!c.currency||c.currency==="RUB")return value;
  if(!(c.fxRate&&c.fxRate>0&&validDate(c.fxDate)&&c.fxSource?.trim()))return null;
  const micros=Math.round(c.fxRate*1e6);
  if(!Number.isSafeInteger(micros))return null;
  const result=Number((BigInt(value)*BigInt(micros)+500000n)/1000000n);
  return Number.isSafeInteger(result)?result:null;
}
export function groupExperience(records: readonly Entry[],unit:ExperienceUnit,basis:AmountBasis="full") {
  const groups=new Map<string,{ ids:string[]; total:number }>(),excluded:string[]=[];
  const frameWithChildren=new Set<string>(),assignmentWithSteps=new Set<string>();
  const components=records.map(({id,payload:c})=>{
    const parties=!!c.performingLegalEntityId&&!!c.customerCompanyId;
    const frame=JSON.stringify(parties&&c.frameId?[c.performingLegalEntityId,c.customerCompanyId,c.frameId]:[id]);
    const task=JSON.stringify([frame,c.assignmentId||""]);
    if(c.assignmentId||c.milestoneId)frameWithChildren.add(frame);
    if(c.milestoneId)assignmentWithSteps.add(task);
    const part=JSON.stringify([task,c.milestoneId||""]);
    const project=JSON.stringify(parties&&c.projectId?[c.performingLegalEntityId,c.customerCompanyId,c.projectId]:[id]);
    return {id,c,frame,task,part,project,value:experienceAmount(c,basis)};
  });
  // Parent prices are alternative views of the children's value, never extra work.
  const leaves=components.filter(({c,frame,task})=>
    !(!c.assignmentId&&!c.milestoneId&&frameWithChildren.has(frame))&&
    !(!c.milestoneId&&assignmentWithSteps.has(task)));
  const taxes=new Set(leaves.map(({c})=>c.taxBase??"unknown"));
  const seen=new Set<string>(),values=new Map<string,number|null>();
  for(const {part,value} of leaves){
    if(values.has(part)&&values.get(part)!==value)values.set(part,null);
    else values.set(part,value);
  }
  for(const {id,c,frame,task,part,project} of leaves){
    const value=values.get(part);
    if(value==null||taxes.size>1||(unit==="assignment"&&!c.assignmentId)||(unit==="project"&&!c.projectId)||(unit==="milestone"&&!c.milestoneId)){
      excluded.push(id); continue;
    }
    if(seen.has(part))continue;
    const key=unit==="contract"?frame:unit==="project"?project:unit==="assignment"?task:part;
    const group=groups.get(key)??{ids:[],total:0};
    group.ids.push(id);group.total+=value;
    groups.set(key,group);seen.add(part);
  }
  const total=[...groups.values()].reduce((acc,g)=>acc+g.total,0);
  return {count:groups.size,total:Number.isSafeInteger(total)?total/100:null,excluded,groups:[...groups.values()].map(g=>({...g,total:g.total/100}))};
}

export function eligibleLicense(company:CompanyCard,ownerId:string,scope:string,points:string[],date:string) {
  if(!ownerId||company.archived||company.accessDenied||company.id!==ownerId||!validDate(date)||!scope.trim())return false;
  return !!company.documents?.some(d=>d.type==="Лицензия"&&d.ownerId===ownerId&&d.licenseScope?.trim().toLowerCase()===scope.trim().toLowerCase()
    && points.every(point=>d.clauses?.includes(point))&&!!d.relativePath&&!!d.sha256&&/^[a-f0-9]{64}$/i.test(d.sha256)&&d.sha256===d.checkedHash
    && validDate(d.issuedAt)&&d.issuedAt<=date&&(d.indefinite||validDate(d.expiresAt)&&d.expiresAt>=date));
}
