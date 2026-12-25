import { describe, expect, it } from "vitest";
import { emptyContract, type ContractData } from "./types";
import { emptyCompany } from "./companies";
import { groupExperience, contractEvidence, canDiscloseDocument } from "./evidence";
import { companyExportSets, companySpreadsheet, defaultCompanyColumns } from "./companyExport";

const sample = (id:string,amount:number) => ({ id, payload: { ...emptyContract(), number:"M-7", subject:"Проверка", date:"2025-01-21", performingLegalEntityId:"p1",customerCompanyId:"c1", frameId:"f1", assignmentId:id,amount } });
describe("Тесты приёмки реестров",()=>{
 it("7. Сумма без повтора рамки и дублей заданий",()=>{
    const records=[sample("work-1",5514400),sample("work-2",3180000),sample("work-3",120000)];
    expect(groupExperience(records,"contract")).toMatchObject({count:1,total:8814400});
    expect(groupExperience(records,"assignment")).toMatchObject({count:3,total:8814400});
    expect(groupExperience([...records,records[0]],"assignment")).toMatchObject({count:3,total:8814400});
    expect(groupExperience(records.slice(1,2),"contract")).toMatchObject({count:1,total:3180000});
    expect(groupExperience(records.map((row,i)=>({...row,payload:{...row.payload,performingLegalEntityId:i>0?"x":"y"}})),"contract").count).toBe(2);
 });
 it("8. Подпись исполнителя, неполное покрытие или запись без файла не подтверждают полную приёмку",()=>{
    const item:ContractData={...sample('T',300).payload,stage:"Выполнен",paymentStatus:"Полностью оплачено",actsStatus:"Подписаны полностью",paidAmount:300};
    const document={id:"a",type:"Акт" as const,name:"Акт",comment:"",relativePath:"attachments/a.pdf",sha256:"b".repeat(64),checkedHash:"b".repeat(64),verifiedAt:"2026-01-02",signedBy:"customer" as const,assignmentId:"T",coveredAmount:150,signature:"edo" as const};
    expect(contractEvidence({...item,documents:[document]})).toMatchObject({accepted:false,paid:false,acceptedAmount:150});
    expect(contractEvidence({...item,documents:[{...document,coveredAmount:300}]}).accepted).toBe(true);
    for(const override of [{signedBy:"performer" as const},{relativePath:undefined},{assignmentId:"X"},{checkedHash:""}]){
      expect(contractEvidence({...item,documents:[{...document,coveredAmount:300,...override}]}).accepted).toBe(false);
    }
    expect(canDiscloseDocument({...item,disclosureAllowed:true,discloseFiles:true},{...document,releaseApproved:true,sha256:"c".repeat(64)})).toBe(false);
 });
 const companies=Array.from({length:7},(_,i)=>({...emptyCompany("2026-05-04","c"+i),name:i<2?"Двойник":"Компания "+i,shortName:i===1?"=1+1":"",inn:"000000000"+i,kpp:"001234567",ogrn:"0000000000000",archived:i===5,accessDenied:i===6,scope:i<3?"external" as const:"internal" as const,contact:"+000",decisionMakers:[{id:"a",fullName:"Тест",department:"",position:"",phone:"+001",email:"",notes:"",isPrimary:false},{id:"b",fullName:"Пример",department:"",position:"",phone:"+002",email:"",notes:"",isPrimary:false}]}));
 it("12. Выгрузка справочника в трёх режимах с разных страниц",()=>{
   const sets=companyExportSets(companies,companies.slice(0,3),new Set(["c0","c2","c5","c6"]),false);
   expect(sets.all.map(x=>x.id)).toEqual(["c0","c1","c2","c3","c4"]);
   expect(sets.filtered.map(x=>x.id)).toEqual(["c0","c1","c2"]);
   expect(sets.selected.map(x=>x.id)).toEqual(["c0","c2"]);
   expect(companyExportSets(companies,companies,new Set(),true).all.map(x=>x.id)).toEqual(["c5"]);
 });
 it("13. Права, типы значений и несколько контактов",()=>{
   const columns=[...defaultCompanyColumns,"createdAt","phone","makers"] as const;
   const sheet=companySpreadsheet(companies.slice(0,2),companies,columns,true);
   expect(sheet.rows).toHaveLength(5);
   expect(sheet.rows[3]).toContain("=1+1");
   expect(sheet.rows[1].slice(-2)).toEqual(["+001","Тест"]);
   expect(sheet.rows[2].slice(-2)).toEqual(["+002","Пример"]);
   expect(sheet.rows[1]).toContain("0000000000");
   expect(sheet.rows[1]).toContain("2026-05-04");
   expect(JSON.stringify(companySpreadsheet(companies.slice(0,2),companies,columns,false))).not.toContain("+001");
   expect(JSON.stringify(companySpreadsheet([{...companies[0],restrictedFields:["inn","phone"]}],companies,columns,true))).not.toMatch(/"0000000000"|\+001/);
 });
});

import { vi } from "vitest";
import { normalizeCompanyDirectory } from "./companies";
import { exportCompanyFile } from "./companyExport";
import { eligibleLicense, experienceAmount, reachesThreshold } from "./evidence";

describe("Контроль разрешений, отмены и группировки",()=>{
 it("13. Отмена, отказ записи и отзыв разрешения сохраняют выбор и старый файл",async()=>{
   let existing="изначально";
   const company={...emptyCompany(),name:"Тест",contact:"+700",inn:"001"};
   const selected=[company];
   const before=JSON.stringify(selected);
   const request={selected,directory:selected,editor:true,columns:[...defaultCompanyColumns],
     fresh:vi.fn(async()=>({editor:true,companies:selected})),
     choose:vi.fn(async():Promise<string|null>=>null),
     write:vi.fn(async()=>{existing="заменён"})};
   await expect(exportCompanyFile(request)).resolves.toBeNull();
   expect(request.fresh).not.toHaveBeenCalled();
   request.choose.mockResolvedValue("old.xlsx");
   request.fresh.mockResolvedValueOnce({editor:true,companies:[{...company,accessDenied:true}]});
   await expect(exportCompanyFile(request)).rejects.toThrow(/изменились/);
   expect(request.write).not.toHaveBeenCalled();
   request.write.mockRejectedValueOnce(new Error("Занят"));
   await expect(exportCompanyFile(request)).rejects.toThrow(/Занят/);
   expect(existing).toBe("изначально");expect(JSON.stringify(selected)).toBe(before);
 });
 it("Одноимённые организации без ИНН не сливаются, чужая лицензия не присваивается",()=>{
   const doc={type:"Лицензия" as const,name:"Допуск",id:"L",ownerId:"own",licenseScope:"Обследование",clauses:["1","3"],relativePath:"file.pdf",fileName:"file.pdf",sha256:"a".repeat(64),checkedHash:"a".repeat(64),sizeBytes:10,mimeType:"application/pdf",issuedAt:"2024-01-01",expiresAt:"2026-01-01",number:"1",notes:""};
   const own={...emptyCompany(undefined,"own"),name:"Название",documents:[doc]};
   const other={...own,id:"other"};
   expect(normalizeCompanyDirectory({schemaVersion:3,companies:[own,other]}).companies).toHaveLength(2);
   expect(eligibleLicense(own,"own","Обследование",["3"],"2025-01-01")).toBe(true);
   expect(eligibleLicense(other,"other","Обследование",["3"],"2025-01-01")).toBe(false);
   expect(eligibleLicense(own,"own","Обследование",["2"],"2025-01-01")).toBe(false);
 });
 it("Лимит, рамка и стоимость задания не удваиваются при наличии этапов",()=>{
   const parent=sample("master",1200);parent.payload.assignmentId="";
   const task=sample("A",1200);
   const steps=[1,2].map(n=>({id:"s"+n,payload:{...task.payload,milestoneId:String(n),amount:600}}));
   const all=[parent,task,...steps];
   expect(groupExperience(all,"assignment")).toMatchObject({count:1,total:1200});
   expect(groupExperience(all,"contract")).toMatchObject({count:1,total:1200});
   expect(groupExperience(all,"milestone")).toMatchObject({count:2,total:1200});
   expect(reachesThreshold(1200,1200)).toBe(true);expect(reachesThreshold(1200,1200,true)).toBe(false);
   expect(experienceAmount({...task.payload,currency:"USD",fxRate:2})).toBeNull();
   expect(experienceAmount({...task.payload,currency:"USD",fxRate:2,fxDate:"2025-01-01",fxSource:"Тест"})).toBe(240000);
 });
});

import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {DocumentEvidenceFields,ExperienceFilters,initialFilters} from "./ExperienceControls";

describe("Интерфейс проверки опыта",()=>{
  it("даёт явный выбор подписанта, версии и основания даты",()=>{
    const fields=renderToStaticMarkup(createElement(DocumentEvidenceFields,{
      item:{id:"a",name:"Тест",type:"Акт",comment:""},update:()=>{}
    }));
    expect(fields).toContain("Подтверждённая сумма");
    expect(fields).toContain("Сторона подписания");
    expect(fields).toContain("Сведения ЭДО");
    expect(fields).toContain("disabled");
    const filters=renderToStaticMarkup(createElement(ExperienceFilters,{
      value:{...initialFilters,from:"2026-03-01",to:"2025-03-01"},
      change:()=>{},onReset:()=>{},options:{industry:[],serviceType:[],contractRole:[]}
    }));
    expect(filters).toContain("Нижняя граница больше верхней");
    expect(filters).toContain("Подписание акта");
    expect(filters).toContain("36 мес.");
  });
});
