import { calendarDate, documentIsValid, documentMatches, employedOn, isProfessionalCertificate, staffBasis } from "./selection";
import { staffAssignments, type StaffData, type StaffDocument } from "./types";
import { normalizeTerms } from "../search/terms";
export type Person = {id:string;payload:StaffData};
export type Role={title:string;count:number;certificates:string[];any?:boolean;minYears?:number;staffOnly?:boolean;position?:string};
export type StaffingRules={legalEntity:string;date:string;combine:boolean;requiresFile?:boolean};
export type Seat={role:string;primary?:string;reserve:string[];missing:string[]};
export function employerDays(item:StaffData,legalEntity:string,date:string) {
  // Half-open intervals. Never infer the start of employment from a free-text note.
  const ranges=staffAssignments(item).filter(a=>a.legalEntity===legalEntity&&calendarDate(a.startDate)&&a.startDate<=date
    &&(a.endDate?calendarDate(a.endDate)&&a.startDate<=a.endDate:a.status==="Работает"))
    .map(a=>[Date.parse(a.startDate),Math.min(Date.parse(a.endDate||date),Date.parse(date))+86400000])
    .sort((a,b)=>a[0]-b[0]);
  let end=-Infinity, duration=0;
  for(const [a,b] of ranges){duration+=Math.max(0,b-Math.max(a,end));end=Math.max(b,end);}
  return ranges.length?duration/86400000:undefined;
}
export function readyCertificate(person:StaffData,d:StaffDocument,date:string) {
  return person.disclosureAllowed===true && !d.disclosureBlocked && isProfessionalCertificate(d) && documentIsValid(d,date) &&
    !!d.relativePath?.trim() && /^[a-f\d]{64}$/i.test(d.sha256||"") && !!d.verificationSource?.trim() && calendarDate(d.verifiedOn) && d.verifiedOn<=date;
}
export function candidateGaps(person:StaffData,role:Role,rules:StaffingRules) {
  const gaps:string[]=[];
  if(person.disclosureAllowed!==true)gaps.push("Нет разрешения на заявку");
  if(!calendarDate(rules.date))gaps.push("Нужна контрольная дата");
  const jobs=staffAssignments(person);
  if(role.staffOnly&&!rules.legalEntity)gaps.push("Выберите юрлицо");
  if(!jobs.some(job=>(!role.staffOnly||job.legalEntity===rules.legalEntity&&staffBasis(job)) && employedOn(job,rules.date)
    &&(!role.position||normalizeTerms(job.position)===normalizeTerms(role.position)))) {
    gaps.push(role.staffOnly?"Нужно подтвердить штат выбранного юрлица на контрольную дату":"Нет действующего назначения на эту дату");
  }
  if(role.minYears&&!(person.experienceYears>=role.minYears))gaps.push("Подтвердите стаж");
  const names=role.certificates.map(s=>s.trim()).filter(Boolean);
  const missing=names.filter(name=>!(person.documents||[]).some(d=>isProfessionalCertificate(d) && !d.disclosureBlocked && documentMatches(d,name)
    && documentIsValid(d,rules.date) && (!rules.requiresFile||readyCertificate(person,d,rules.date))));
  if(missing.length&&(!role.any||missing.length===names.length))gaps.push("Проверить срок, файл и источник · "+missing.join(role.any?" или ":" и "));
  return gaps;
}
/** Augmenting paths let a more specialised candidate displace a multi-qualified one. */
export function buildRoster(records:Person[],roles:Role[],rules:StaffingRules):Seat[]{
  const seats=roles.flatMap((role,index)=>{
    const matches=records.map(record=>({id:record.id,gaps:candidateGaps(record.payload,role,rules)}));
    const valid=matches.filter(m=>!m.gaps.length).map(m=>m.id).sort();
    const gaps=[...new Set(matches.flatMap(m=>m.gaps))];
    return Array.from({length:Math.min(200,Math.max(0,Math.floor(role.count)))},()=>({role:role.title,valid,index,gaps}));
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
  return seats.map(({role,valid,gaps},i)=>({
    role,primary:primary.get(i), reserve:valid.filter(id=>!occupied.has(key(i,id))),
    missing:primary.has(i)?[]:valid.length?["Нужен ещё один специалист. Совмещение ограничено"]:gaps.length?gaps:["Нет кандидатов"],
  }));
}

export type CertFilter="all"|"staff"|"partTime"|"civil"|"other"|"external"|"valid"|"file"|"ready"|"restricted"|"30"|"60"|"90";
export const certificateGroups:Record<CertFilter,string>={all:"Владельцы",staff:"Штат",partTime:"Совместители",civil:"ГПХ",external:"Внешние",other:"Иные юрлица",valid:"Действуют",file:"Есть файл",ready:"Готовы к заявке",restricted:"Нет согласия",30:"До 30 дн.",60:"До 60 дн.",90:"До 90 дн."};
export function certificateRows<T extends Person>(items:T[],query:string,entity:string,date:string) {
  return items.flatMap(record=>{
    const item=record.payload;
    const jobs=staffAssignments(item);
    const current=jobs.filter(j=>employedOn(j,date));
    const here=current.filter(j=>!entity||entity===j.legalEntity);
    const personal=[item.fullName,...jobs.flatMap(j=>[j.position,j.legalEntity,j.department])].join(" ");
    return (item.documents||[]).filter(isProfessionalCertificate).flatMap(d=>{
      if(!documentMatches({...d,type:[personal,d.type].join(" ")},query))return [];
      const valid=documentIsValid(d,date);
      const days=!d.unlimited&&valid?(Date.parse(d.expiresDate)-Date.parse(date))/86400000:Infinity;
      const groups:Record<CertFilter,boolean>={
        all:true,staff:here.some(staffBasis),partTime:here.some(j=>j.engagementType.includes("совместительство")),
        civil:here.some(j=>j.engagementType==="ГПХ"),other:!!entity&&current.some(j=>j.legalEntity&&j.legalEntity!==entity),
        external:here.some(j=>["Подрядная организация","Привлечённый специалист","Самозанятый","ИП"].includes(j.engagementType)),
        valid,file:!!d.relativePath?.trim(),ready:here.length>0&&readyCertificate(item,d,date),restricted:item.disclosureAllowed!==true||!!d.disclosureBlocked,
        30:days<=30,60:days<=60,90:days<=90,
      };
      return [{record,document:d,groups,jobs:jobs.filter(j=>!entity||entity===j.legalEntity)}];
    });
  });
}
export function uniqueCounts(rows:ReturnType<typeof certificateRows>) {
  return Object.keys(certificateGroups).map(k=>{
    const group=k as CertFilter;
    return {group,label:certificateGroups[group],count:new Set(rows.filter(r=>r.groups[group]).map(r=>r.record.id)).size};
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
