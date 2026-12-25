import { expect, it } from "vitest";
import { matchContract } from "../contracts/selection";
import { emptyContract } from "../contracts/types";
import { matchStaff, type StaffSelectionCriteria } from "../staff/selection";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { recordEntry, searchEntries } from "./index";

const docs = ["Пентест", "Тестирование на проникновение", "Penetration testing", "Pentest", "Тестирование конфигурации", "Аудит ИБ", "Анализ уязвимостей"];
const contracts = docs.map((subject, i) => ({...emptyContract(),subject,stage:"Выполнен" as const,number:String(i)}));
const indexed = contracts.map((payload,i)=>recordEntry({id:String(i),payload,title:payload.subject,archived:false,createdAt:"",updatedAt:""},"contracts"));
const criteria = { procurementTitle:"", keywords:"", legalEntity:"", department:"", position:"",status:"", minExperienceYears:0,maxHourlyRate:0,location:"",travelRequired:false, availableFrom:"",availableTo:"",validDocumentsOnly:false,disclosureOnly:false,certificateMode:"valid", certificateQuery:"CISSP" } satisfies StaffSelectionCriteria;
const cert = {...emptyStaffDocument(), name:"CISSP", expiresDate:"2028-01-01"};
const staff=[cert,cert,{...cert,expiresDate:"2022-01-01"},{...cert,name:"Курс подготовки к CISSP"}].map((doc,i)=>({...emptyStaff(),fullName:"Сотрудник "+i,documents:[doc]}));
const today="2026-03-01";
it("3. Exact nonempty sets agree despite different names, including global search", () => {
  for (const keywords of docs.slice(0,4)) {
    const ids=contracts.filter(c=>matchContract(c,{procurementTitle:"",keywords,legalEntity:"",completedOnly:true,disclosureOnly:false,minAmount:0}).score>0).map(c=>c.number);
    expect(ids).toEqual(["0","1","2","3"]);
    expect(searchEntries(indexed,keywords).filter(hit=>!("kind" in hit)||hit.kind!=="adjacent").map(h=>h.id).sort()).toEqual(ids);
  }
});
it("4. Three certificates, two current and none for external disclosure, excluding training",()=>{
  const counts=(["any","valid","valid"] as const).map((certificateMode,i)=>staff.filter(s=>matchStaff(s,{...criteria,certificateMode,disclosureOnly:i===2},today).score>0).length);
  expect(counts).toEqual([3,2,0]);
});
it("5. Strict whole-set mode is independent of certificate validity",()=>{
  const item={...staff[0],documents:[cert,{...emptyStaffDocument(),name:"Other",expiresDate:"2023-01-01"}]};
  expect(matchStaff(item,criteria,today).score).toBeGreaterThan(0);
  expect(matchStaff(item,{...criteria,validDocumentsOnly:true},today).score).toBe(0);
});
it("6. Unknown dates and rates cannot prove eligibility",()=>{
  expect(matchStaff(staff[0],criteria,today).reasons.join(" ")).not.toContain("Доступен к началу");
  expect(matchStaff(staff[0],{...criteria,maxHourlyRate:1500},today).score).toBe(0);
});
it("synthetic 122 contracts with various names at scale",()=>{
 const data=Array.from({length:122},(_,i)=>({...indexed[i%7],id:String(i)}));
 const t=performance.now();
 for(let i=0;i<50;i++)searchEntries(data,docs[i%4]);
 console.info("50×122 search, ms",(performance.now()-t).toFixed(1));
});

import { matchTerms } from "./terms";
import { suggestedExperience } from "../procurement/domain";
import { emptyProcurement } from "../procurement/types";

it("3. Suggestions use the same dictionary and only fully disclosable records",()=>{
  const visible = contracts.map((c,i)=>({id:String(i),payload:{...c,disclosureAllowed:true,discloseAmount:true,discloseSubject:true,discloseNumber:true,discloseCustomer:true}}));
  const privateRecord={id:"private",payload:{...visible[0].payload,discloseCustomer:false}};
  for (const subject of docs.slice(0,4))
    expect(suggestedExperience({...emptyProcurement(),subject},[...visible,privateRecord])).toEqual(["0","1","2","3"]);
});
it("distinguishes numbers, acronyms and parts of standards",()=>{
  for (const [q,s] of [["PT","PT аудит ИБ"],["VA","анализ уязвимостей"],["ИИ","Искусственного интеллекта"],
    ["1C","интеграция 1С"],["ИБ","информационная безопасность"],["Сбер","ООО «Сбербанк»"],["57580","ГОСТ 57580.2-2018"],
    ["57580.1","ГОСТ Р 57580.1-2017"],["12.03.2026","2026-03-12"],["№ А-12/34","А - 12 / 34"]]) {
    expect(matchTerms(q,s).kind,q+" -> "+s).toBe("exact");
  }
  for(const [q,s] of [["PT","PT Europe"],["ИИ","комиссии"],["VA","VAN"],["1С","1СХ"],["CISA","CISAX"],
    ["Иб","ибис"],["57580.1","57580.2"],["57580.1-2025","57580.1-2017"],["А-12/34","Б-12/34"],["Сбер","сбережение"]]) {
    expect(matchTerms(q,s).kind,q+" -> "+s).toBe("none");
  }
  for (const s of ["анализ защищённости","анализ уязвимостей","аудит ИБ"]) expect(matchTerms("пентест",s).kind).toBe("adjacent");
});
