import { primaryAssignment, staffAssignments, type StaffData, type StaffDocument, type OrganizationalAssignment } from "./types";
import { matchTerms, normalizeTerms } from "../search/terms";

export interface StaffSelectionCriteria {
  procurementTitle: string;
  keywords: string;
  legalEntity: string;
  department: string;
  position: string;
  status: StaffData["status"] | "";
  minExperienceYears: number;
  maxHourlyRate: number;
  location: string;
  travelRequired: boolean;
  availableFrom: string;
  availableTo: string;
  validDocumentsOnly: boolean;
  disclosureOnly: boolean;
  certificateMode?: "" | "any" | "valid";
  certificateQuery?: string;
  educationRequired?: boolean;
  educationQuery?: string;
  cooperationMode?: "" | "part-time" | "in-house" | "ГПХ" | "Внутреннее совместительство" | "Внешнее совместительство";
  onDate?:string;
  issuer?:string;
}
export interface StaffMatch { eligible:boolean; score: number; reasons: string[]; assignmentId?: string; warnings?: string[]; certificate?: StaffDocument }

export function matchesStaffAssignmentFilters(item: StaffData, filters: { legalEntity: string; department: string; basis: string; status: string }): boolean {
  return staffAssignments(item).some((entry) => (!filters.legalEntity || entry.legalEntity === filters.legalEntity)
    && (!filters.department || entry.department === filters.department)
    && (!filters.basis || entry.engagementType === filters.basis)
    && (!filters.status || entry.status === filters.status));
}
export function calendarDate(value?:string):value is string {
  return Boolean(value && /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value);
}
export function staffDocumentsValid(item: StaffData, today = new Date().toLocaleDateString("sv-SE")): boolean {
  return item.documents.length > 0 && item.documents.every((document) => {
    if (document.issuedDate && (!calendarDate(document.issuedDate) || document.issuedDate>today)) return false;
    if (document.category === "certificate" || document.category === "permit" || document.expiresDate) return documentIsValid(document,today);
    return true;
  });
}
export function isProfessionalCertificate(document: StaffDocument) {
  if(document.category!=="certificate" || (document.evidenceKind && document.evidenceKind!=="professional"))return false;
  const text=normalizeTerms([document.type,document.name].join(" "));
  return !!text && !/(?:^|[^\p{L}])(?:курс(?:а|ы|ов|у)?|обучени[еяюи]|подготовк[аиу]|повышени[ея]\s+квалификации|диплом|резюме|тренинг|training|preparation|course|bootcamp|webinar|семинар|аттестат|удостоверение)(?!\p{L})/u.test(text);
}
export function documentMatches(document: StaffDocument, query = ""): boolean {
  if (!query.trim()) return true;
  return matchTerms(query,[document.type,document.name,document.seriesNumber,document.issuer].join(" ")).kind==="exact";
}
export function documentIsValid(document: StaffDocument, today: string): boolean {
  if(!calendarDate(today)||document.issuedDate&&(!calendarDate(document.issuedDate)||document.issuedDate>today))return false;
  return document.unlimited ? !document.expiresDate : calendarDate(document.expiresDate)&&document.expiresDate>=today;
}
export const staffBasis=(entry:OrganizationalAssignment)=>entry.engagementType==="Штат"||entry.engagementType==="Трудовой договор";
export const employedOn=(entry:OrganizationalAssignment,date:string)=>entry.status==="Работает" && calendarDate(entry.startDate) && entry.startDate<=date && (!entry.endDate || calendarDate(entry.endDate)&&entry.endDate>=date);
export const isCredentialLabel=(text:string)=>/(?<![\p{L}\d])(?:cissp|oscp|oswe|cisa|cism|ceh|ccsp|gcih|cipp)(?![\p{L}\d])/iu.test(text);
export function staffSearchText(item:StaffData) {
  return [item.fullName,item.role,item.grade,item.primarySpecialization,item.qualification,item.experienceNotes,item.location,
    ...staffAssignments(item).flatMap(a=>[a.legalEntity,a.department,a.position,a.engagementType]),
    ...(item.skills||[]), ...(item.competencies||[]),...(item.industries||[]),...(item.additionalSpecializations||[]),
    ...(item.documents||[]).flatMap(d=>[d.type,d.name,d.fileName,d.issuer,d.seriesNumber,d.issuedDate,d.expiresDate])].join(" ");
}

export function travelReady(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized === "нет" || /не\s+готов|невозмож|без\s+командиров|командиров\S*\s+нет/u.test(normalized)) return false;
  return /(?:^|\s)(?:да|готов[аы]?|люб[а-я]*|возмож[а-я]*)(?!\p{L})/u.test(normalized);
}

export function staffWarnings(item: StaffData, today=new Date().toLocaleDateString("sv-SE")):string[] {
  const warnings:string[]=[];
  if (!item.experienceYears) warnings.push(/(?:^|\D)[1-9]\d*\s*(?:\+\s*)?(?:год(?:а|ов)?|лет)/iu.test(item.experienceNotes||"")?
    "Конфликт стажа. В поле 0, в описании указан опыт. Подтвердите значение":item.experienceConfirmedZero?"Подтверждён нулевой стаж":"Стаж нужно уточнить");
  if (!calendarDate(item.availableFrom)||!calendarDate(item.availableTo)) warnings.push("Доступность нужно уточнить");
  else if(item.availableTo<item.availableFrom)warnings.push("Противоречивый период доступности");
  else if(item.availableTo<today) warnings.push("Период доступности истёк");
  if (!item.hourlyRate) warnings.push(item.rateConfirmedZero?"Подтверждена нулевая ставка":"Ставку нужно уточнить");
  if(item.disclosureAllowed!==true)warnings.push("Нет разрешения на включение в заявку");
  return warnings;
}
export function matchStaff(item: StaffData, criteria: StaffSelectionCriteria, today?: string): StaffMatch {
  const effectiveToday = criteria.onDate || today || new Date().toLocaleDateString("sv-SE");
  const educationQuery = criteria.educationQuery || "";
  const reasons: string[] = [];
  const rejected: string[] = [];
  const assignments = staffAssignments(item);
  const matchingAssignments = assignments.filter((entry) =>
    (!criteria.legalEntity || entry.legalEntity === criteria.legalEntity)
    && (!criteria.department || entry.department === criteria.department)
    && (!criteria.position || entry.position === criteria.position)
    && (!criteria.status || entry.status === criteria.status)
    && (!criteria.onDate || ((!entry.startDate||entry.startDate<=effectiveToday)&&(!entry.endDate||entry.endDate>=effectiveToday)))
    && (!criteria.cooperationMode || (criteria.cooperationMode==="in-house"
      ? staffBasis(entry) && employedOn(entry,effectiveToday) && !!criteria.legalEntity
      : criteria.cooperationMode === "part-time"
        ? ["Внутреннее совместительство", "Внешнее совместительство"].includes(entry.engagementType)
        : entry.engagementType === criteria.cooperationMode)));
  if (!matchingAssignments.length) rejected.push(criteria.cooperationMode==="in-house"&&!criteria.legalEntity?"Укажите юрлицо для проверки штата":"Нет одного назначения с нужными условиями и периодом");
  const matchedAssignment = matchingAssignments[0] || primaryAssignment(item);
  if (!(item.experienceYears>=criteria.minExperienceYears)) rejected.push("Стаж ниже минимума или неизвестен");
  if (criteria.maxHourlyRate > 0 && ((!item.hourlyRate&&!item.rateConfirmedZero)||item.hourlyRate > criteria.maxHourlyRate)) rejected.push("Ставка не подтверждена или выше ограничения");
  if (criteria.location && item.location !== criteria.location) rejected.push("Другой город");
  if (criteria.travelRequired && !travelReady(item.travelReadiness)) rejected.push("Командировки не подтверждены");
  if (criteria.availableFrom && criteria.availableTo && criteria.availableFrom>criteria.availableTo)rejected.push("Конец периода раньше начала");
  const validAvailability=calendarDate(item.availableFrom)&&calendarDate(item.availableTo)&&item.availableFrom<=item.availableTo;
  if ((criteria.availableFrom||criteria.availableTo) && (!validAvailability || item.availableFrom>(criteria.availableFrom||criteria.availableTo) || item.availableTo<(criteria.availableTo||criteria.availableFrom))) rejected.push("Период доступности не подтверждён полностью");
  const complete=staffDocumentsValid(item,effectiveToday);
  if (criteria.validDocumentsOnly && !complete) rejected.push("Строгий режим. Есть недействующий документ, срок неизвестен или комплект пуст");
  if (criteria.disclosureOnly && (item.disclosureAllowed!==true || item.documents.some(d=>d.disclosureBlocked))) rejected.push("Нет разрешения на включение в заявку");
  const keyword = criteria.keywords.trim();
  const certificateQuery = criteria.certificateQuery?.trim() || (isCredentialLabel(keyword)&&!keyword.includes(" ")?keyword:"");
  const credentials = [...new Set(keyword.split(/[^a-z0-9]+/iu).filter(isCredentialLabel))];
  if (credentials.some(name=>!item.documents.some(d=>isProfessionalCertificate(d) && documentMatches(d,name)
        && (criteria.certificateMode!=="valid" || documentIsValid(d,effectiveToday))))) rejected.push("Упоминание квалификации требует подтверждения сертификатом");
  const certificates = (item.documents||[]).filter((document) => isProfessionalCertificate(document) && documentMatches(document,certificateQuery) && (!criteria.issuer || normalizeTerms(document.issuer)===normalizeTerms(criteria.issuer)));
  const current=certificates.find(doc=>documentIsValid(doc,effectiveToday));
  const education = (item.documents||[]).filter((document) => document.category === "education" && documentMatches(document, educationQuery));
  if ((criteria.certificateMode || certificateQuery || criteria.issuer) && !certificates.length) rejected.push("Нет нужного профессионального сертификата");
  else if (criteria.certificateMode === "valid" && !current) rejected.push("Нужный сертификат не действует на выбранную дату или срок неизвестен");
  if ((criteria.educationRequired || educationQuery.trim()) && !education.length) rejected.push("Не найден документ об образовании");

  const searchable = [...matchingAssignments.map((entry) => entry.position), item.role,item.grade, item.primarySpecialization, item.qualification, item.experienceNotes, ...(item.additionalSpecializations || []), ...(item.competencies || []), ...(item.industries || []), ...(item.skills || []), ...certificates.map(c=>[c.name,c.type,c.seriesNumber].join(" "))].join(" ");
  const query = [criteria.procurementTitle, keyword].filter(Boolean).join(" ");
  const result = matchTerms(query, searchable, {procurement:true});
  // A procurement title is a hint, not a clause requiring all generic words.
  const keyMatch=matchTerms(keyword,searchable,{procurement:true});
  if (criteria.position && matchingAssignments.length) reasons.push("Совпадает должность " + criteria.position);
  if (!criteria.position && result.kind!=="exact" && (keyMatch.kind!=="exact"||!keyMatch.matched.length) && !result.matched.some(t=>t.length>=4 && t!=="безопасности")) rejected.push("Нет совпадения профиля");
  if (rejected.length) return {eligible:false,score:0,reasons:rejected};
  let score=0;
  if (result.matched.length) {score+=Math.min(55,result.matched.length*11);reasons.push("Совпадают " + result.matched.join(", "));}
  if (item.experienceYears>0) {score+=Math.min(15,item.experienceYears);reasons.push("Стаж " + item.experienceYears + " лет");}
  if (validAvailability && (criteria.availableFrom||criteria.availableTo||item.availableFrom<=effectiveToday&&item.availableTo>=effectiveToday)) {score+=15; reasons.push("Доступность подтверждена на период");}
  if(complete){score+=8; reasons.push("Документы действуют");}
  if(certificates.length){score+=4;reasons.push(current?"Есть действующий сертификат":"Есть сертификаты");}
  if(education.length){score+=4;reasons.push("Есть образование");}
  if(criteria.cooperationMode)reasons.push("Основание " + matchedAssignment.engagementType);
  if(item.disclosureAllowed===true){score+=7;reasons.push("Разрешено включать в заявку");}
  return {eligible:true,score:Math.min(100,score), reasons, warnings:staffWarnings(item,effectiveToday), assignmentId:matchedAssignment.id,certificate:current||certificates[0]};
}
