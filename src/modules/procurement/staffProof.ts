import type { ProcurementData, ProcurementRequirement, SnapshotLink } from "./types";
import type { Rule } from "./assessment";
import { currentStaffDocuments, type StaffData, type StaffDocument } from "../staff/types";
import { assignmentCheck, calendarDate, credentialCodes, documentIsValid, issuerMatches, qualifiedCertificate } from "../staff/selection";
import { proofIssues } from "../staff/team";
import { matchTerms, normalizeTerms } from "../search/terms";

// Bind to the captured version. No certificate, consent or check date is copied
// from the live register into a decision that has already been submitted.
export type StaffProof = {
  linkId:string;
  personId:string;
  assignmentId:string;
  documentId:string;
  sha256:string;
  kind?: StaffDocument["category"];
  qualification:string;
  issuer:string;
  staffOnly:boolean;
  throughEnd:boolean;
  reviewedEndText?:string;
};
// A textual hint only requests review. It can never confirm an admission.
export function staffEndNeedsReview(text:string,proof?:StaffProof) {
  if(proof?.throughEnd || proof?.reviewedEndText===text) return false;
  return text.toLowerCase().split(/[.?!;\n]|,\s*(?:но|а|однако)\s+/u).some(part=>{
    if(/(?:^|\s)не\s+(?:требу|нуж|долж|обязат|предусмотр)/u.test(part)) return false;
    return (credentialCodes(part).length>0 || /(?:действ|срок|сертификат|удостоверен)/u.test(part)) &&
      /(?:до\s+(?:конца|окончания|завершения)|на\s+весь\s+(?:срок|период)|в\s+течение\s+всего\s+(?:срока|периода))\s+(?:(?:выполнения|оказания|действия|исполнения)\s+)?(?:работ|услуг|договора|контракта)/u.test(part);
  });
}

export type LiveStaff = readonly {id:string;payload:unknown;archived?:boolean}[];

function person(value:unknown) {
  if (!value || typeof value!=="object") return;
  const p=value as StaffData;
  if (Array.isArray(p.organizationalAssignments)&&Array.isArray(p.documents)) return p;
}

function relevantStaff(value:unknown,proof:StaffProof) {
  const p=person(value);
  if(!p) return;
  const job=p.organizationalAssignments.find(a=>a.id===proof.assignmentId);
  const doc=p.documents.find(d=>d.id===proof.documentId);
  if (!job || !doc) return;
  return JSON.stringify([
    p.fullName, p.birthDate, p.disclosureAllowed, job.legalEntity, job.engagementType, job.engagementOther,
    job.position, job.status, job.basisNumber, job.startDate, job.endDate,
    doc.category,doc.type,doc.evidenceKind,doc.issuer,doc.seriesNumber,doc.name,doc.issuedDate,doc.expiresDate,
    doc.unlimited,doc.relativePath,doc.sha256,doc.disclosureBlocked,doc.verificationSource,doc.verifiedOn,doc.renewalOf,
    p.documents.filter(d=>d.renewalOf===proof.documentId).map(d=>d.id).sort()
  ]);
}

export function staffProofChanged(rule:Rule|undefined,link:SnapshotLink,current:unknown) {
  const proof=rule?.staffProof;
  if(!proof||proof.linkId!==link.id)return false;
  const before=relevantStaff(link.snapshot,proof);
  return link.sourceModule!=="staff"||link.sourceId!==proof.personId||!before||before!==relevantStaff(current,proof);
}

export function staffSourceStale(p:ProcurementData,row:ProcurementRequirement,current?:LiveStaff) {
  const proof=row.rule?.staffProof;
  if(row.evidenceKind!=="Сотрудник"||!proof)return false;
  const link=p.team.find(l=>l.id===proof.linkId);
  if(!link||link.sourceModule!=="staff"||link.sourceId!==proof.personId)return true;
  return current!==undefined&&staffProofChanged(row.rule,link,current.find(r=>r.id===proof.personId&&!r.archived)?.payload);
}

type ProofCheck = {valid:boolean;failed:boolean;reason:string};
const pending=(reason:string):ProofCheck=>({valid:false,failed:false,reason});
const failed=(reason:string):ProofCheck=>({valid:false,failed:true,reason});
export function checkStaffProof(p:ProcurementData,row:ProcurementRequirement,date:string):ProofCheck {
  const r=row.rule, proof=r?.staffProof;
  if(!proof || !proof.personId || !proof.linkId || r?.proofIds?.length!==1 || r.proofIds[0]!==proof.linkId)
    return pending("Укажите сотрудника, назначение и версию документа");
  const link=p.team.find(l=>l.id===proof.linkId);
  if(!link||link.sourceModule!=="staff"||link.sourceId!==proof.personId) return pending("Снимок сотрудника не совпадает с основанием");
  const employee=person(link.snapshot);
  if(!employee) return pending("Нужно сверить назначение и документы в карточке");
  if(!calendarDate(date))return pending("Уточните контрольную дату");
  if(staffEndNeedsReview(row.text,proof))return pending("Сверьте со сроком работ и уточните условие действия документа");
  const end=proof.throughEnd?p.executionEndDate:date;
  if(!calendarDate(end)||end<date) return pending("Проверьте срок окончания работ");
  const jobs=employee.organizationalAssignments.filter(a=>a.id===proof.assignmentId);
  if(!proof.assignmentId||jobs.length!==1) return pending("Выберите конкретное назначение сотрудника");
  const job=jobs[0], assignment=assignmentCheck(job,date);
  if(!assignment.active)return pending(assignment.reason);
  if(proof.staffOnly&&!assignment.staff) return pending("Штат на контрольную дату не подтверждён");
  if((proof.staffOnly || r.who==="applicant") && (!p.applicantName?.trim()||normalizeTerms(job.legalEntity)!==normalizeTerms(p.applicantName)))
    return pending("Сверьте юрлицо назначения и участника");
  const docs=currentStaffDocuments(employee.documents).filter(d=>d.id===proof.documentId);
  if(!proof.documentId||docs.length!==1)return pending("В снимке сотрудника нет однозначной версии документа");
  const d=docs[0];
  if(!proof.sha256||proof.sha256!==d.sha256) return pending("Не подтверждена версия файла");
  const issues=proofIssues(employee,d,date);
  if(issues.length)return pending(issues.join(" · "));
  const codes=credentialCodes(row.text);
  const requiredKind=codes.length?"certificate":proof.kind||"certificate";
  if(d.category!==requiredKind) return pending("Выбран другой вид документа");
  if(!proof.qualification?.trim())return pending("Уточните требуемую квалификацию или наименование документа");
  if(requiredKind==="certificate") {
    if(!qualifiedCertificate(d,proof.qualification)||!codes.every(name=>qualifiedCertificate(d,name)))
      return pending("Документ не подтверждает требуемую квалификацию");
    if(!issuerMatches(d,proof.issuer))return pending("Проверьте эмитента сертификата");
  } else if(matchTerms(proof.qualification,[d.name,d.type].join(" ")).kind!=="exact") return pending("Документ не соответствует условию");
  if(row.expiresDate && (d.unlimited || d.expiresDate!==row.expiresDate))return pending("Расходятся сроки в требовании и документе");
  if(!d.unlimited && calendarDate(d.expiresDate) && d.expiresDate<end) return failed("Срок документа истекает до требуемой даты");
  if(!documentIsValid(d,date) || !documentIsValid(d,end))return pending("Срок документа не подтверждён");
  return {valid:true,failed:false,reason:""};
}
