import { describe, expect, it } from "vitest";
import { buildRoster, candidateGaps, certificateRows, employerDays, uniqueCounts, staffingCalendar } from "./team";
import { emptyStaff, emptyStaffDocument, emptyOrganizationalAssignment } from "./types";
import { staffWarnings } from "./selection";

const job = { ...emptyOrganizationalAssignment(), legalEntity: "Тест А", position: "Аудитор",
  status: "Работает" as const, startDate: "2025-01-01", engagementType: "Штат" as const };
const rules = { legalEntity: job.legalEntity, date: "2026-03-01", combine: false, requiresFile: true };
const employee = (id: string, ...credentials: string[]) => ({ id, payload: { ...emptyStaff(),
  fullName: "Синтетический специалист " + id, organizationalAssignments: [job], disclosureAllowed: true,
  availableFrom:"2025-01-01",availableTo:"2026-03-31",
  documents: credentials.map(name => ({...emptyStaffDocument(), name, issuer:name==="CISSP"?"(ISC)²":"OffSec", sha256: "a".repeat(64), issuedDate: "2025-01-02",
    expiresDate:"2026-03-31", verificationSource:"Локальный пример", verifiedOn:"2026-01-01",
    relativePath: "attachments/staff/" + id + "/file.pdf"})),
} });
const people = [employee("1", "OSCP", "OSWE"), employee("2", "OSCP"), employee("3", "CISSP")];
const roles = ["OSCP","OSWE","CISSP"].map(title => ({ title, count: title === "OSCP" ? 2 : 1, certificates:[title], staffOnly:true }));
describe("Роли и документы", () => {
  it("не считает одного человека дважды без разрешения, независимо от количества документов", () => {
    const seats = buildRoster(people, roles, rules);
    expect(seats.filter(s=>s.primary)).toHaveLength(3);
    expect(seats.filter(s=>!s.primary)[0].missing.length).toBeGreaterThan(0);
    const combined = buildRoster(people, roles, {...rules, combine:true});
    expect(combined.filter(s=>s.primary)).toHaveLength(4);
    expect(new Set(combined.filter(s=>s.role==="OSCP").map(s=>s.primary)).size).toBe(2);
    const additional = buildRoster([...people, employee("4","OSCP")], roles, rules);
    expect(additional.filter(s=>s.primary)).toHaveLength(4);
    expect(additional.find(s=>s.role==="OSWE")?.primary).toBe("1");
    expect(buildRoster([...people,employee("5","CISSP")], roles, rules)[3].reserve).toEqual(["5"]);
  });
  it("проверяет наборы И / ИЛИ, срок, файл, дату проверки и согласие",()=>{
    const combined = {...roles[0], certificates:["OSCP", "OSWE"]};
    expect(candidateGaps(people[1].payload,combined,rules)).not.toEqual([]);
    expect(candidateGaps(people[1].payload,{...combined,any:true},rules)).toEqual([]);
    expect(candidateGaps(people[0].payload,combined,{...rules,date:"2026-04-01"})).not.toEqual([]);
    const p = employee("x","CISSP").payload;
    for(const change of [{relativePath:""},{verificationSource:""},{verifiedOn:"2027-01-01"},{sha256:"wrong"},{disclosureBlocked:true}]) {
      expect(candidateGaps({...p,documents:[{...p.documents[0],...change}]},roles[2],rules)).not.toEqual([]);
    }
    expect(candidateGaps({...p,disclosureAllowed:false},roles[2],rules)).not.toEqual([]);
  });
  it("не совмещает условия разных назначений, не задваивает стаж",()=>{
    const p=employee("x","CISSP").payload;
    const assignments=[job,{...job,id:"two",legalEntity:"Тест Б",position:"Директор"}];
    expect(candidateGaps({...p,organizationalAssignments:assignments},{...roles[2],position:"Директор"},rules)).not.toEqual([]);
    expect(employerDays({...p,organizationalAssignments:[job,{...job,id:"two",startDate:"2025-02-01"}]},job.legalEntity,"2025-12-31")).toBe(365);
    expect(employerDays({...p,organizationalAssignments:[{...job,startDate:""}]},job.legalEntity,rules.date)).toBeUndefined();
  });
  it("считает владельцев, исключает курсы, указывает конфликт нулевого стажа",()=>{
    const rows=certificateRows([employee("a","CISSP","CISSP"),employee("b","Курс подготовки к CISSP"),employee("c","CISSP")],"CISSP",rules.legalEntity,rules.date);
    const counts=Object.fromEntries(uniqueCounts(rows).map(s=>[s.group,s.count]));
    expect(rows).toHaveLength(3);
    expect(counts).toMatchObject({all:2,valid:2,staff:2,ready:2,file:2,30:2,60:2,90:2});
    const messages=staffWarnings({...people[1].payload,availableFrom:"",availableTo:"",experienceNotes:"Более 10 лет в ИБ"}).join(" ");
    expect(messages).toContain("Конфликт");
    expect(messages).toContain("Доступность нужно уточнить");
    expect(messages).toContain("Ставку нужно уточнить");
  });
});

it("показывает пик реальных пересечений по идентификатору, исключает однофамильцев",()=>{
 const team=[{id:"s", sourceModule:"staff" as const, sourceId:"one", title:"Тест",capturedAt:"",snapshot:{}}];
 const row={id:"r", staffSnapshotId:"s",title:"Тест",role:"",startDate:"2026-03-01",endDate:"2026-03-10",loadPercent:60,availabilityConfirmed:true};
 const payload={team,resourcePlan:[row,{...row,staffSnapshotId:"unknown"},{...row,startDate:"2026-03-10",endDate:"2026-03-13"}]};
 expect(staffingCalendar([{title:"Тест",payload}],"2026-03-10","2026-03-10").get("one")?.peak).toBe(120);
 expect(staffingCalendar([{title:"Тест",payload}],"2026-03-11","2026-03-11").get("one")?.peak).toBe(60);
 expect(staffingCalendar([{title:"Тест",payload}],"2026-04-01","2026-04-01").size).toBe(0);
});

describe("Стаж по назначениям", () => {
  const fullYear = { ...job, startDate: "2024-01-01", endDate: "2024-12-31" };
  it.each(["Кандидат", "Не указано"] as const)("не засчитывает статус «%s» даже с заполненным периодом", status => {
    const person = { ...emptyStaff(), organizationalAssignments: [{ ...fullYear, status }] };
    expect(employerDays(person, job.legalEntity, "2024-12-31")).toBeUndefined();
  });
  it("проверяет дату расчёта, учитывает границы и отработанные дни завершённых назначений", () => {
    const person = { ...emptyStaff(), organizationalAssignments: [
      { ...fullYear, status: "Сотрудничество завершено" as const },
      { ...job, id: "next", startDate: "2024-12-31" },
    ] };
    expect(employerDays(person, job.legalEntity, "2024-02-29")).toBe(60);
    expect(employerDays(person, job.legalEntity, "2025-01-01")).toBe(367);
    expect(employerDays(person, job.legalEntity, "2024-02-31")).toBeUndefined();
  });
});
