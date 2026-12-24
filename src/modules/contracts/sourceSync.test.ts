import {describe,expect,it,vi} from "vitest";
import { readSourceTable, reconcileContract, sourceMatches } from "./SourceReconciliation";
import { emptyContract } from "./types";
const base={...emptyContract(),customer:"ООО Альфа",customerCompanyId:"C1",performingLegalEntity:"ООО Исполнитель",performingLegalEntityId:"P1",amount:1234.56,checkedAmount:true,number:"12",date:"2025-01-03",subject:"Аудит",notes:"ручной текст"};
const row={id:"r",createdAt:"a",updatedAt:"b",title:"12",archived:false,payload:base};
const source={externalId:"A",customer:"ООО Альфа",number:"12",date:"03.01.2025",amount:"1 234,56",assignmentId:"task-3",subject:"Аудит"};
describe("15. Односторонняя сверка из 1С",()=>{
  it("не меняет подтверждение при повторном применении исходной суммы",()=>{
    const result=reconcileContract(base,source,["customer","amount"],"Проверяющий");
    expect(result).toMatchObject({checkedAmount:true,customerCompanyId:"C1",performingLegalEntityId:"P1",notes:"ручной текст"});
    expect(sourceMatches([{...row,payload:result}],{...source,number:"999"})).toHaveLength(1);
    expect(()=>reconcileContract(result,{...source,externalId:"B"},["number"],"Проверяющий")).toThrow(/Другая запись/);
  });
  it("показывает совпадение при расхождении дат и наименований",()=>{
    expect(sourceMatches([row],{number:"12",date:"10.10.2020",customer:"ООО Бета"})).toHaveLength(1);
    expect(sourceMatches([row,{...row,id:"r2"}],{number:"12"})).toHaveLength(2);
  });
  it("в журнале источника только чтение",async()=>{
    const calls:string[]=[];
    const reader={readTextFile:vi.fn(async(path:string)=>{calls.push("read "+path);return "Номер;Сумма\n12;1234";}),readXlsx:vi.fn(async(path:string)=>{calls.push("read "+path);return {sheetName:"Договоры",rows:[["Номер","Сумма"],["12","1234"]]}})};
    expect(await readSourceTable("a.csv",reader)).toEqual(await readSourceTable("a.xlsx",reader));
    expect(calls).toEqual(["read a.csv","read a.xlsx"]);
  });
});

import { applySource } from "./SourceReconciliation";
import { emptyCompany } from "./companies";

describe("Подтверждение сверки в СБК",()=>{
  const io=()=>({
    list:vi.fn(async()=>[] as (typeof row)[]),
    copy:vi.fn(async(_path:string,id:string)=>({relativePath:"attachment-staging/contract-experience/"+id+"/a.pdf",fileName:"a.pdf",sizeBytes:4,sha256:"a".repeat(64),mimeType:"application/pdf"})),
    discard:vi.fn(async(_path:string)=>{}),
  });
  const input=()=>({entry:source,picked:["number","customer","date","subject","amount","assignmentId"] as (keyof typeof source)[],by:"Автор",files:["a.pdf"],kind:"Акт" as const,save:vi.fn(async(..._args:unknown[])=>{}),companies:[]});
  it("совпадают ID карточки и файлов, повторное применение не добавляет строки",async()=>{
    const api=io(), request=input();
    await expect(applySource(request,api)).resolves.toBe(true);
    const [payload,id,version]=request.save.mock.calls[0];
    expect(id).toBeTruthy();expect(version).toBe("");
    expect(api.copy).toHaveBeenCalledWith("a.pdf",id);
    expect(payload).toMatchObject({source1C:{by:"Автор",id:"A"},documents:[{type:"Акт",assignmentId:"task-3"}]});
    const rec={...row,payload:payload as typeof base,id:String(id)};
    api.list.mockResolvedValue([rec]);request.save.mockClear();
    await expect(applySource({...request,rec},api)).resolves.toBe(false);
    expect(api.discard).toHaveBeenCalledOnce();
    expect(request.save).not.toHaveBeenCalled();
    await expect(applySource(request,api)).rejects.toThrow(/совпадения/);
    api.list.mockResolvedValue([{...rec,updatedAt:"now"}]);
    await expect(applySource({...request,rec},api)).rejects.toThrow(/изменилась/);
    expect(request.save).not.toHaveBeenCalled();
  });
  it("привязка по ИНН и история названий, конфликт блокирует замену",()=>{
    const company={...emptyCompany(undefined,"C1"),name:"Новая Альфа",inn:"1234567890",nameHistory:[{name:"ООО Альфа"}]};
    const result=reconcileContract({...base,customer:"Новая Альфа"},{...source,customerInn:company.inn},["customer"],"Тест",[company]);
    expect(result.customerCompanyId).toBe("C1");expect(result.customer).toBe("Новая Альфа");
    expect(()=>reconcileContract(base,{customer:"Другая"},["customer"],"Тест",[company])).toThrow(/компании/);
  });
  it("отказ сохранения удаляет только временное вложение",async()=>{
    const api=io(), request=input();request.save.mockRejectedValue(new Error("Конфликт"));
    await expect(applySource(request,api)).rejects.toThrow("Конфликт");
    expect(api.discard).toHaveBeenCalledWith(expect.stringMatching(/^attachment-staging\//));
  });
});
