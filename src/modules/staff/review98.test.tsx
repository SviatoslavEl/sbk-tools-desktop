import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyOrganizationalAssignment, emptyStaff, emptyStaffDocument, type StaffData, type StaffDocument } from "./types";
import { candidateGaps, certificateRows, uniqueCounts, buildRoster, readyCertificate } from "./team";
import { detectStaffMapping, mapStaffRows } from "./import";
import { mergeImportedStaffData } from "./importUpdate";
import { assessment, defaultRule } from "../procurement/assessment";
import { emptyProcurement, emptyRequirement, type ProcurementData } from "../procurement/types";
import { CertificateRegistry } from "./CertificateRegistry";
import { teamListBody } from "../procurement/documents";
import { normalizeProcurement } from "../procurement/types";
import { editDocument, preserveManualRenewals, resetOwnerProofs } from "./certificateVersions";
import { suggestedTeam } from "../procurement/domain";

const date = "2026-12-24";
const legalEntity = "ООО Пример";
const assignment = { ...emptyOrganizationalAssignment(), id: "job", position: "Пентестер", engagementType: "Штат" as const, legalEntity, status: "Работает" as const, startDate: "2022-01-01" };
const certificate: StaffDocument = { ...emptyStaffDocument(), id: "cert", name: "CISSP", issuer: "(ISC)²", seriesNumber: "QA-1", issuedDate: "2024-01-01", expiresDate: "2029-09-30",
  verifiedOn: "2024-06-01", verificationSource: "Тестовый реестр", evidenceKind: "professional", relativePath: "attachments/staff/qa/test.pdf", sha256: "a".repeat(64) };
const staff = (p: Partial<StaffData> = {}):StaffData => ({...emptyStaff(), fullName: "Пример А", organizationalAssignments:[assignment], role:"Пентестер", documents:[certificate], availableFrom:"2025-01-01", availableTo:"2027-01-31", disclosureAllowed:true, experienceYears:4, ...p});
const record = (id: string, payload:StaffData=staff()) => ({id, payload, title:payload.fullName, createdAt:"", updatedAt:"", archived:false});
const role = {title:"Пентестер", staffOnly:true, count:1, certificates:["CISSP"]};
const rules = {date, legalEntity, combine:false, requiresFile:true, workFrom:"2026-12-25", workTo:"2026-12-30"};
function invitation(payload:StaffData = staff()):ProcurementData {
  const proof = { linkId:"team", personId:"staff", assignmentId:"job", documentId:"cert", sha256:certificate.sha256!, qualification:"CISSP", issuer:"ISC2", staffOnly:true, throughEnd:false };
  const entry = {...emptyRequirement(), text:"Действующий CISSP", source:"Форма 1", evidenceKind:"Сотрудник" as const, status:"Подтверждено" as const, mandatory:true,
      rule:{...defaultRule(), proofIds:["team"], staffProof:proof}};
  return {...emptyProcurement(), applicantId:"applicant", applicantName:legalEntity, submissionDeadline:date, executionEndDate:"2027-01-01", requirements:[entry],
    team:[{ id:"team",sourceModule:"staff",sourceId:"staff", title:"Специалист", capturedAt:date,snapshot:structuredClone(payload) as unknown as Record<string,unknown>}]};
}
describe("test.98 №5 · штат на одну дату",()=>{
  it("оставляет доступными для сверки при неизвестной дате и объясняет причину",()=>{
    const missing = record("new",staff({organizationalAssignments:[{...assignment,startDate:""}]}));
    const rows = certificateRows([missing],"CISSP",legalEntity,date);
    expect(rows[0].groups).toMatchObject({listed:true,staff:false,unconfirmed:true,ready:false});
    expect(rows[0].jobChecks[0].reason).toMatch(/дат.*начала/i);
    const html = renderToStaticMarkup(<CertificateRegistry records={[missing]} query="CISSP" legalEntity={legalEntity} onOpen={()=>{}}/>);
    expect(html).toMatch(/дат.*начала/i);
    expect(html).toContain("Числится в штате");
    expect(html).toContain("Штат подтверждён на дату");
    expect(certificateRows([record("new")],"CISSP",legalEntity,date)[0].groups.staff).toBe(true);
  });
  it("работает с совместителями, несколькими назначениями, будущим и прошлым периодами",()=>{
    const rows = certificateRows([
      record("a",staff({organizationalAssignments:[{...assignment,startDate:"2026-12-25"}]})),
      record("b",staff({organizationalAssignments:[{...assignment,endDate:"2026-12-23"}]})),
      record("c",staff({organizationalAssignments:[{...assignment,engagementType:"Внутреннее совместительство"},{...assignment,id:"b",legalEntity:"ООО Другое"}]})),
      record("d",staff({disclosureAllowed:false,documents:[certificate,{...certificate,id:"b"}]})),
      record("e",staff({organizationalAssignments:[{...assignment,legalEntity:"Иное"}]})),
      record("f",staff({skills:["CISSP"],documents:[]})),
    ],"CISSP",legalEntity,date);
    const counts=Object.fromEntries(uniqueCounts(rows).map(c=>[c.group,c.count]));
    expect(counts).toMatchObject({all:4,staff:1,partTime:1,ready:1,restricted:1});
    expect(rows).toHaveLength(5);
    expect(rows[0].jobChecks[0].reason).toMatch(/начн|позже/);
    expect(rows[1].jobChecks[0].reason).toMatch(/заверш|закон/);
    expect(rows[2].groups.staff).toBe(false);
  });
});
describe("test.98 №9 · доказательство в заявке",()=>{
  it("не даёт подтвердить основание заменённой версией внутри нового снимка", () => {
    const renewal = { ...certificate, id:"next", renewalOf:certificate.id, expiresDate:"2030-10-25", disclosureBlocked:true };
    const previous = invitation();
    const updated = invitation(staff({documents:[certificate, renewal]}));
    expect(assessment(updated).admission).not.toBe("Подтверждён");
    expect(assessment(previous).admission).toBe("Подтверждён");
    expect(assessment(previous,[record("staff",staff({documents:[certificate,renewal]}))]).rows[0].stale).toBe(true);
    expect(candidateGaps(staff({documents:[certificate,renewal]}),role,rules)).not.toEqual([]);
  });
  it("калькуляция, один флажок и документ другого сотрудника не дают допуск",()=>{
    const p=invitation(), req=p.requirements[0];
    p.calculations=[{...p.team[0],sourceModule:"calculator",id:"calc"}];
    req.rule={...defaultRule(),proofIds:["calc"]};
    expect(assessment(p).admission).toBe("Требует проверки");
    req.rule={...defaultRule()};
    req.evidence="Приложено";
    expect(assessment(p).admission).toBe("Требует проверки");
    const wrong=invitation();
    wrong.team[0].sourceId="someone-else";
    expect(assessment(wrong).admission).not.toBe("Подтверждён");
  });
  it("после повторного открытия сохраняет версию, учитывает актуальные запреты, в справку попадает только выбранное основание",()=>{
    const source=staff({role:"Бухгалтер",documents:[certificate,{...certificate,id:"other",name:"НЕ ДЛЯ СПРАВКИ"}]});
    const p=normalizeProcurement(JSON.parse(JSON.stringify(invitation(source))));
    expect(assessment(p,[record("staff",source)]).admission).toBe("Подтверждён");
    expect(teamListBody(p)).toMatch(/Пентестер.*CISSP.*ISC.*2029-09-30/);
    expect(teamListBody(p)).not.toMatch(/НЕ ДЛЯ СПРАВКИ|Бухгалтер|QA-1/);
    const changed={...source,documents:[certificate,{...source.documents[1],name:"Изменено"}]};
    expect(assessment(p,[record("staff",changed)]).admission).toBe("Подтверждён");
    for(const live of [[record("staff",{...source,disclosureAllowed:false})],[{...record("staff",source),archived:true}],[]]){
      expect(assessment(p,live).rows[0].stale).toBe(true);
      expect(assessment(p,live).admission).not.toBe("Подтверждён");
    }
    p.requirements[0].rule!.staffProof!.sha256="b".repeat(64);
    expect(teamListBody(p)).not.toMatch(/CISSP/);
  });
  it("запрашивает сверку явного упоминания срока работ, без ложного условия при отрицании",()=>{
    const p=invitation(staff({documents:[{...certificate,expiresDate:date}]}));
    const req=p.requirements[0], proof=req.rule!.staffProof!;
    req.text="Сертификат CISSP должен действовать до окончания работ";
    expect(assessment(p).rows[0].reason).toMatch(/сроком работ/);
    expect(assessment(p).admission).toBe("Требует проверки");
    proof.throughEnd=true;
    expect(assessment(p).admission).toBe("Есть препятствия");
    proof.throughEnd=false;
    req.text="Сертификат CISSP на дату подачи. Действие до конца работ не требуется.";
    expect(assessment(p).admission).toBe("Подтверждён");
    req.text="CISSP на весь период выполнения работ";
    expect(assessment(p).admission).toBe("Требует проверки");
  });
  it("сверяет срок самого сертификата включительно, до конца работ и ручное поле",()=>{
    const p=invitation(staff({documents:[{...certificate,expiresDate:date}]}));
    expect(assessment(p).admission).toBe("Подтверждён");
    expect(assessment({...p,submissionDeadline:"2026-12-25"}).admission).toBe("Есть препятствия");
    p.requirements[0].expiresDate="2030-01-01";
    expect(assessment(p).rows[0].reason).toMatch(/расход|конфликт/i);
    p.requirements[0].expiresDate="";
    p.requirements[0].rule!.staffProof!.throughEnd=true;
    expect(assessment(p).admission).toBe("Есть препятствия");
  });
  it.each([{relativePath:""},{verifiedOn:""},{verificationSource:""},{sha256:"b".repeat(64)}, {disclosureBlocked:true},{issuer:"Alison"},{name:"CISA"},{issuer:""}, {evidenceKind:"course" as const}])("не принимает неподходящее основание %#",patch=>{
    const p=invitation(staff({documents:[{...certificate,...patch}]}));
    expect(assessment(p).admission).not.toBe("Подтверждён");
  });
});
describe("test.98 №15 · импорт продления",()=>{
  it("при ручном продлении оставляет историю и сбрасывает проверку при смене владельца, номера, эмитента, файла или срока",()=>{
    const source=staff();
    const note=editDocument(certificate,{comment:"Сверено"});
    expect(readyCertificate(source,note,date)).toBe(true);
    for(const change of [{seriesNumber:"QA-2"},{issuer:"Другой"},{relativePath:"attachments/staff/qa/other.pdf"},{expiresDate:"2028-05-01"}]){
      expect(editDocument(certificate,change)).toMatchObject({verifiedOn:"",verificationSource:"",disclosureBlocked:true});
    }
    const extended=editDocument(certificate,{expiresDate:"2030-01-01"});
    const draft={...source,documents:[extended]};
    const saved=preserveManualRenewals(source,draft);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toEqual(certificate);
    expect(saved[1]).toMatchObject({renewalOf:certificate.id,expiresDate:"2030-01-01",disclosureBlocked:true});
    expect(saved[1].relativePath).toBeFalsy();
    expect(preserveManualRenewals({...source,documents:saved},{...source,documents:saved})).toEqual(saved);
    const owner=preserveManualRenewals(source,{...draft,fullName:"Новый",documents:resetOwnerProofs(draft)});
    expect(owner.every(d=>!d.verifiedOn&&d.disclosureBlocked)).toBe(true);
  });
  it("отделяет версии, не переносит согласие и проверку, перепроверяет только зависимые условия",()=>{
    const old={...certificate,expiresDate:"2025-01-01"};
    const person=staff({documents:[old,{...emptyStaffDocument("education"),id:"other",name:"Диплом"}]});
    const p=invitation(person);
    const mapping=detectStaffMapping(["ФИО","Сертификаты","Сроки сертификатов"]);
    const row=["Пример А","CISSP","01.01.2028"];
    const update=(s:StaffData)=>mergeImportedStaffData(s,mapStaffRows([row],mapping).items[0],mapping,row);
    const revised=update(person), current=JSON.parse(JSON.stringify(revised)) as StaffData;
    expect(current.documents).toHaveLength(3);
    expect(current.documents.slice(0,2)).toEqual(person.documents);
    const next=current.documents[2];
    expect(next.renewalOf).toBe(old.id);
    expect(next.relativePath).toBeFalsy();
    expect(next.verifiedOn).toBeFalsy();
    expect(next.disclosureBlocked).toBe(true);
    expect(readyCertificate(current,next,date)).toBe(false);
    expect(update(current)).toEqual(current);
    expect(readyCertificate(current,{...next,sha256:"b".repeat(64),relativePath:"attachments/staff/qa/new.pdf",verifiedOn:date,verificationSource:"Реестр",disclosureBlocked:false},date)).toBe(true);
    expect(assessment(p,[record("staff",current)]).rows[0].stale).toBe(true);
    expect(p.team[0].snapshot).toEqual(person);
  });
});
describe("test.98 №16 · состав и доступность",()=>{
  it("не назначает бухгалтера по названию роли и не засчитывает курсы",()=>{
    const accountant=staff({role:"Бухгалтер",organizationalAssignments:[{...assignment,position:"Бухгалтер"}],documents:[]});
    expect(buildRoster([record("a",accountant)],[{...role,certificates:[]}],rules)[0].primary).toBeUndefined();
    expect(buildRoster([record("a",{...accountant,documents:[certificate]})],[role],rules)[0].primary).toBeUndefined();
    expect(candidateGaps(staff(),role,{...rules,workTo:""})).not.toEqual([]);
    expect(candidateGaps(staff(),{...role,minYears:5},rules)).not.toEqual([]);
    expect(candidateGaps(staff(),{...role,title:"",certificates:[]},rules)).not.toEqual([]);
    const wrong=staff({documents:[{...certificate,name:"Udemy CISSP Exam Practice Tests"}],availableTo:"2025-12-31"});
    const gaps=candidateGaps(wrong,role,rules);
    expect(gaps.join(" ")).toMatch(/доступност/i);
    expect(gaps.join(" ")).toContain("CISSP");
    expect(suggestedTeam(invitation(),[record("wrong",wrong)],date)).toEqual([]);
  });
  it("различает неизвестную доступность, неполное покрытие, совместительство и резерв",()=>{
    const seats=buildRoster([
      record("1",staff({availableFrom:""})),record("2",staff({availableTo:"2026-12-29"})),
      record("3",staff({organizationalAssignments:[{...assignment,engagementType:"Внешнее совместительство"}]})),
      record("4"),record("5"),record("6",staff({organizationalAssignments:[{...assignment,status:"Кандидат"}]})),
    ],[role],rules);
    expect(seats[0].primary).toBe("4");
    expect(seats[0].reserve).toEqual(["5"]);
  });
});
