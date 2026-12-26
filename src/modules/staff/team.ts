import { assignmentCheck, availabilityIssue, calendarDate, credentialCodes, documentIsValid, documentMatches, filteredAssignments, isProfessionalCertificate, issuerMatches, qualifiedCertificate, staffBasis, type AssignmentFilters } from "./selection";
import { currentStaffDocuments, staffAssignments, type StaffData, type StaffDocument } from "./types";
import { matchTerms, normalizeTerms } from "../search/terms";
export type Person = {id:string;payload:StaffData};
export type Role={title:string;count:number;certificates:string[];any?:boolean;minYears?:number;staffOnly?:boolean;position?:string;competency?:string;issuer?:string;throughEnd?:boolean};
export type StaffingRules={legalEntity:string;date:string;combine:boolean;requiresFile?:boolean;workFrom?:string;workTo?:string};
export type Seat={role:string;primary?:string;reserve:string[];missing:string[];rejected:{id:string;gaps:string[]}[]};
export function employerDays(item:StaffData,legalEntity:string,date:string) {
  // Half-open intervals. Never infer the start of employment from a free-text note.
  if (!calendarDate(date) || !legalEntity.trim()) return undefined;
  const ranges=staffAssignments(item).filter(a=>a.legalEntity===legalEntity&&calendarDate(a.startDate)&&a.startDate<=date
    && ["Работает", "Сотрудничество завершено", "Временно не работает"].includes(a.status)
    &&(a.endDate?calendarDate(a.endDate)&&a.startDate<=a.endDate:a.status==="Работает"))
    .map(a=>[Date.parse(a.startDate),Math.min(Date.parse(a.endDate||date),Date.parse(date))+86400000])
    .sort((a,b)=>a[0]-b[0]);
  let end=-Infinity, duration=0;
  for(const [a,b] of ranges){duration+=Math.max(0,b-Math.max(a,end));end=Math.max(b,end);}
  return ranges.length?duration/86400000:undefined;
}
export function proofIssues(person:StaffData,d:StaffDocument,date:string) {
  const issues:string[]=[];
  if(person.disclosureAllowed!==true || d.disclosureBlocked) issues.push("Нет разрешения на передачу");
  if(!d.relativePath?.trim() || !/^[a-f\d]{64}$/i.test(d.sha256||"")) issues.push("Нужна версия файла с контрольной суммой");
  if(!d.verificationSource?.trim()) issues.push("Нет источника проверки");
  if(!calendarDate(d.verifiedOn) || !calendarDate(date) || d.verifiedOn>date || (d.issuedDate && d.verifiedOn<d.issuedDate)) issues.push("Проверьте дату сверки");
  return issues;
}
export function certificateIssues(person: StaffData,d:StaffDocument,date:string,expectedIssuer="") {
  const issues=proofIssues(person,d,date);
  if(!isProfessionalCertificate(d)) issues.push("Не профессиональный сертификат");
  if(!issuerMatches(d,expectedIssuer)) issues.push("Уточните эмитента");
  if(!documentIsValid(d,date)) issues.push("Срок действия не подтверждён на дату");
  return issues;
}
export function readyCertificate(person:StaffData,d:StaffDocument,date:string) {
  return !certificateIssues(person,d,date).length;
}

export function candidateGaps(person:StaffData,role:Role,rules:StaffingRules) {
  const gaps:string[]=[];
  if(person.disclosureAllowed!==true)gaps.push("Нет разрешения на заявку");
  if(!calendarDate(rules.date))gaps.push("Нужна контрольная дата");
  const workFrom=rules.workFrom||rules.workTo||rules.date, workTo=rules.workTo||workFrom;
  if(Boolean(rules.workFrom)!==Boolean(rules.workTo))gaps.push("Укажите начало и конец периода работ");
  if(role.throughEnd&&!rules.workTo)gaps.push("Нужна дата окончания работ");
  const availability=availabilityIssue(person,workFrom,workTo);
  if (availability) gaps.push(availability);
  const jobs=staffAssignments(person);
  if(role.staffOnly&&!rules.legalEntity)gaps.push("Выберите юрлицо");
  const matching=jobs.filter(job=>(!rules.legalEntity||job.legalEntity===rules.legalEntity)
    && (!role.staffOnly||staffBasis(job))
    && (!role.position||normalizeTerms(job.position)===normalizeTerms(role.position)));
  const active=matching.filter(job=>assignmentCheck(job,rules.date).active
    && job.startDate<=workFrom && (!job.endDate||job.endDate>=workTo));
  if(!active.length) {
    const reasons=matching.map(job=>assignmentCheck(job,rules.date)).filter(c=>!c.active).map(c=>c.reason);
    gaps.push(...new Set(reasons.length?reasons:[role.staffOnly?"Нужно подтвердить штат юрлица на дату и период работ":"Нет назначения с указанной должностью и юрлицом на дату и период работ"]));
  }
  if(role.minYears&&!(person.experienceYears>=role.minYears))gaps.push("Подтвердите стаж");
  const names=[...new Set(role.certificates.map(s=>s.trim()).filter(Boolean))];
  const title=role.title.trim();
  const competencies=[person.qualification,person.primarySpecialization,...(person.competencies||[]),...(person.additionalSpecializations||[])];
  const relevant=(value:string,required:string)=>Boolean(value?.trim() && required && matchTerms(required,value).kind==="exact");
  if(role.competency?.trim() && ![...competencies,...(person.skills||[])].some(c=>relevant(c,role.competency!.trim()))) gaps.push("Не подтверждена компетенция · "+role.competency);
  if(!role.position?.trim()&&!role.competency?.trim()) {
    const generic=!title||/^(?:роль|специалист|сотрудник|эксперт|человек|участник|кандидат)(?:\s*\d+)?$/iu.test(title);
    if(generic) {
      if(!names.length) gaps.push("Уточните должность, компетенцию или сертификат");
    } else if(credentialCodes(title).length) {
      if(!names.length)names.push(...credentialCodes(title));
    }
    else if(!active.some(job=>relevant(job.position,title)) && !competencies.some(c=>relevant(c,title))) gaps.push("Не подтверждена квалификация для роли · "+title);
  }
  const current = currentStaffDocuments(person.documents);
  const missing=names.filter(name=>!current.some(d=>qualifiedCertificate(d,name)
    && !certificateIssues(person,d,rules.date,role.issuer).length
    && (!role.throughEnd||documentIsValid(d,workTo))));
  if(missing.length&&(!role.any||missing.length===names.length))gaps.push("Проверить вид, эмитента, срок, файл и источник · "+missing.join(role.any?" или ":" и "));
  return gaps;
}
/** Augmenting paths let a more specialised candidate displace a multi-qualified one. */
export function buildRoster(records:Person[],roles:Role[],rules:StaffingRules):Seat[]{
  const seats=roles.flatMap((role,index)=>{
    const matches=records.map(record=>({id:record.id,gaps:candidateGaps(record.payload,role,rules)}));
    const valid=matches.filter(m=>!m.gaps.length).map(m=>m.id).sort();
    const gaps=[...new Set(matches.flatMap(m=>m.gaps))];
    return Array.from({length:Math.min(200,Math.max(0,Math.floor(role.count)))},()=>({role:role.title,valid,index,gaps,matches}));
  });
  const primary=new Map<number,string>();
  const occupied=new Map<string,number>();
  const key=(i:number,id:string)=>rules.combine?JSON.stringify([normalizeTerms(seats[i].role)||seats[i].index,id]):id;
  function fill(i:number,seen:Set<string>):boolean{
    for (const id of seats[i].valid) {
      const k=key(i,id);
      if(seen.has(k))continue;
      seen.add(k);
      const current=occupied.get(k);
      if(current===undefined||fill(current,seen)){occupied.set(k,i);primary.set(i,id);return true;}
    }
    return false;
  }
  seats.forEach((_,i)=>fill(i,new Set()));
  return seats.map(({role,valid,gaps,matches},i)=>({
    rejected:matches.filter(m=>m.id!==primary.get(i)&&(m.gaps.length||occupied.has(key(i,m.id)))).map(m=>m.gaps.length?m:{id:m.id,gaps:["Уже назначен на другую позицию"]}),
    role,primary:primary.get(i), reserve:valid.filter(id=>!occupied.has(key(i,id))),
    missing:primary.has(i)?[]:valid.length?["Нужен ещё один специалист. Совмещение ограничено"]:gaps.length?gaps:["Нет кандидатов"],
  }));
}

export type CertFilter="all"|"listed"|"unconfirmed"|"staff"|"partTime"|"civil"|"other"|"external"|"valid"|"file"|"ready"|"restricted"|"30"|"60"|"90";
export const certificateGroups:Record<CertFilter,string>={all:"Владельцы",listed:"Числится в штате",staff:"Штат подтверждён на дату",unconfirmed:"Назначение на сверку",partTime:"Совместители",civil:"ГПХ",external:"Внешние",other:"Иные юрлица",valid:"Действуют",file:"Есть файл",ready:"Готовы к заявке",restricted:"Нет согласия",30:"До 30 дн.",60:"До 60 дн.",90:"До 90 дн."};
export function certificateRows<T extends Person>(items:T[],query:string,entity:string,date:string,filters?: AssignmentFilters) {
  return items.flatMap(record=>{
    const item=record.payload;
    const allJobs=staffAssignments(item);
    const jobs=(filters?filteredAssignments(item,filters):allJobs).filter(j=>!entity||entity===j.legalEntity);
    if(!jobs.length) return [];
    const jobChecks=jobs.map(job=>assignmentCheck(job,date));
    const here=jobChecks.filter(check=>check.active).map(check=>check.job);
    const personal=[item.fullName,...jobs.flatMap(j=>[j.position,j.legalEntity,j.department])].join(" ");
    return currentStaffDocuments(item.documents).filter(isProfessionalCertificate).flatMap(d=>{
      if(!documentMatches({...d,type:[personal,d.type].join(" ")},query))return [];
      const valid=documentIsValid(d,date);
      const days=!d.unlimited&&valid?(Date.parse(d.expiresDate)-Date.parse(date))/86400000:Infinity;
      const groups:Record<CertFilter,boolean>={
        all:true,listed:jobChecks.some(c=>c.listed),unconfirmed:jobChecks.some(c=>!c.active),staff:here.some(staffBasis),partTime:here.some(j=>j.engagementType.includes("совместительство")),
        civil:here.some(j=>j.engagementType==="ГПХ"),other:!!entity&&allJobs.some(j=>j.legalEntity!==entity&&assignmentCheck(j,date).active),
        external:here.some(j=>["Подрядная организация","Привлечённый специалист","Самозанятый","ИП"].includes(j.engagementType)),
        valid,file:!!d.relativePath?.trim(),ready:here.length>0&&readyCertificate(item,d,date),restricted:item.disclosureAllowed!==true||!!d.disclosureBlocked,
        30:days<=30,60:days<=60,90:days<=90,
      };
      return [{record,document:d,groups,jobs,jobChecks,issues:certificateIssues(item,d,date)}];
    });
  });
}
export function uniqueCounts(rows:ReturnType<typeof certificateRows>) {
  return Object.keys(certificateGroups).sort((a,b)=>Number(/^\d/.test(a))-Number(/^\d/.test(b))).map(k=>{
    const group=k as CertFilter;
    return {group,label:certificateGroups[group],documents:rows.filter(r=>r.groups[group]).length,count:new Set(rows.filter(r=>r.groups[group]).map(r=>r.record.id)).size};
  });
}

type PlanRow = Pick<import("../procurement/types").ProcurementData, "resourcePlan" | "team">;
export function staffingCalendar(records: Array<{ title:string; payload: PlanRow }>, start:string, end:string) {
  const allocations = new Map<string, {load:number; start:string; end:string; label:string}[]>();
  if (!calendarDate(start) || !calendarDate(end) || start > end) return new Map<string, {peak:number; labels:string[]}>();
  for (const {title,payload} of records) {
    for (const row of payload.resourcePlan ?? []) {
      const owner = payload.team?.find(link => link.id === row.staffSnapshotId && link.sourceModule === "staff")?.sourceId;
      if (!owner || !calendarDate(row.startDate) || !calendarDate(row.endDate) || row.startDate>row.endDate ||
        row.startDate > end || row.endDate < start || !Number.isFinite(row.loadPercent) || row.loadPercent < 0) continue;
      const list = allocations.get(owner) ?? [];
      list.push({ load:row.loadPercent, start: row.startDate, end: row.endDate,
        label: title+" · "+row.startDate+" — "+row.endDate+" · "+row.loadPercent+"%"+(row.availabilityConfirmed?"":" · предварительно") });
      allocations.set(owner,list);
    }
  }
  const output = new Map<string, {peak:number; labels:string[]}>();
  for (const [id, rows] of allocations) {
    const changes = new Map<number,number>();
    for(const row of rows) {
      const a = Date.parse(row.start), b = Date.parse(row.end)+86400000;
      changes.set(a,(changes.get(a)??0)+row.load);
      changes.set(b,(changes.get(b)??0)-row.load);
    }
    let peak = 0, current = 0;
    for(const [date,delta] of [...changes].sort(([a],[b])=>a-b)) {
      current+=delta;
      if(date<=Date.parse(end)) peak=Math.max(peak,current);
    }
    output.set(id,{peak,labels:rows.map(r=>r.label)});
  }
  return output;
}
