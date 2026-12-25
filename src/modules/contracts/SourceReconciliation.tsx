import { paymentFieldLocked } from "./paymentGuard";
import { invoke } from "../../lib/networkDiagnostics";
import { ReadAttachment } from "./RegistryReadCard";
import { normalizeCompanyName, type CompanyCard } from "./companies";
import { useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { parseCsv } from "../../lib/csv";
import { chooseOpenPath, chooseOpenPaths } from "../../lib/files";
import { copyAttachment, deleteAttachment, listRecords, readTextFile, readXlsx, type StoredRecord } from "../../lib/storage";
import { emptyContract, emptyContractDocument, type ContractData, type ContractDocument } from "./types";
import { parseContractCurrency } from "./contractAmount";
import { localDate } from "../procurement/sources";
import { parseSubmissionPrice } from "../procurement/submissionWorker";

const labels={externalId:"Идентификатор",number:"Номер",date:"Дата",subject:"Предмет",customer:"Заказчик",customerInn:"ИНН заказчика",performingLegalEntity:"Исполнитель",performerInn:"ИНН исполнителя",assignmentId:"Задание",frameId:"Рамочный договор",milestoneId:"Этап",adjustedAmount:"Сумма по ДС",amount:"Сумма",paidAmount:"Оплачено",currency:"Валюта",file:"Файл"};
type Field=keyof typeof labels;
const fields=Object.keys(labels) as Field[];
type Entry=Partial<Record<Field,string>>;
type Row=StoredRecord<ContractData>;
type Origin=ContractData&{source1C?:{id:string;by:string;at:string;method:string;fields:string[]}};
const clean=(s?:string)=>(s||"").toLowerCase().replace(/ё/g,"е").replace(/\s+/g," ").trim();
export function sourceMatches(rows:Row[],entry:Entry){
  const found=rows.filter(r=>entry.externalId&&(r.payload as Origin).source1C?.id===entry.externalId);
  if(found.length)return found;
  // Keep conflicting versions visible for explicit review, never merge by name alone.
  const possible=rows.filter(r=>!!entry.number && clean(r.payload.number)===clean(entry.number) &&
    (!entry.assignmentId||!r.payload.assignmentId||entry.assignmentId===r.payload.assignmentId));
  return possible.sort((a,b)=>similarity(b,entry)-similarity(a,entry));
}
function similarity({payload:c}:Row,e:Entry){
  return [e.date&&localDate(e.date)===c.date,e.customer&&clean(e.customer)===clean(c.customer),
    e.performingLegalEntity&&clean(e.performingLegalEntity)===clean(c.performingLegalEntity),
    e.subject&&clean(e.subject)===clean(c.subject),e.amount&&parseSubmissionPrice(e.amount)===Math.round(c.amount*100),
    e.assignmentId&&e.assignmentId===c.assignmentId].filter(Boolean).length;
}
export function reconcileContract(base:Origin, entry:Entry, picked:Field[],by:string,companies:CompanyCard[]=[]){
  const next={...base};
  if(!by.trim())throw new Error("Укажите проверившего.");
  for(const key of picked){
    const val=entry[key]?.trim();
    if(!val||key==="file"||key==="externalId"||key==="customerInn"||key==="performerInn")continue;
    if(paymentFieldLocked(base,key)) throw new Error("Поле «"+labels[key]+"» связано с графиком. Для сверки откройте «Контроль оплат».");
    if(key==="amount"||key==="adjustedAmount"||key==="paidAmount"){
      const cents=/^0(?:[.,]0{1,2})?$/.test(val)?0:parseSubmissionPrice(val);
      if(cents==null)throw new Error("Проверьте сумму в выгрузке.");
      next[key]=cents/100;
      if(key!=="paidAmount"&&next[key]!==base[key])next.checkedAmount=false;
    }else if(key==="date"){
      const date=localDate(val);
      if(!date)throw new Error("Дата не распознана.");
      next.date=date;
    }else{
      if(key==="customer"||key==="performingLegalEntity"){
        const target=key==="customer"?"customerCompanyId":"performingLegalEntityId";
        const inn=(key==="customer"?entry.customerInn:entry.performerInn)?.replace(/\s/g,"");
        const related=companies.find(c=>c.id===base[target]);
        if(base[target]){
          if((inn&&related?.inn!==inn)||!(normalizeCompanyName(val)===normalizeCompanyName(base[key])||related?.nameHistory?.some(h=>normalizeCompanyName(h.name)===normalizeCompanyName(val)))){
            throw new Error("Изменение компании требует отдельной проверки. Сохраните привязку или исправьте её в карточке договора.");
          }
          continue;
        }
        if(inn){
          const candidates=companies.filter(c=>c.inn===inn&&!c.archived&&!c.accessDenied);
          if(candidates.length!==1)throw new Error("Сначала проверьте ИНН и создайте или уточните компанию в справочнике.");
          const company=candidates[0];
          if(normalizeCompanyName(company.name)!==normalizeCompanyName(val)&&!company.nameHistory?.some(h=>normalizeCompanyName(h.name)===normalizeCompanyName(val)))throw new Error("ИНН и наименование относятся к разным компаниям.");
          next[target]=company.id;next[key]=company.name;continue;
        }
      }
      if(key==="currency"){
        const code=parseContractCurrency(entry.amount??"",val);
        if(!code)throw new Error("Уточните исходную валюту договора и суммы.");
        if(code!==base.currency){
          next.checkedAmount=false;
          next.fxRate=next.fxDate=next.fxSource=next.fxUnits=next.fxDirection=undefined;
        }
        next.currency=code;
        continue;
      }
      next[key]=val;
    }
  }
  if(!next.number||!next.subject||!next.customer||!next.date)throw new Error("Уточните номер, дату, предмет и заказчика.");
  if(next.source1C?.id&&entry.externalId&&next.source1C.id!==entry.externalId)throw new Error("Другая запись источника. Уточните сопоставление.");
  next.source1C={id:entry.externalId||base.source1C?.id||"",by:by.trim(),at:new Date().toISOString(),method:"Выгрузка 1С",fields:picked};
  return next;
}
export async function readSourceTable(path:string,reader={readTextFile,readXlsx}){
  return /\.csv$/i.test(path)?parseCsv(await reader.readTextFile(path)):(await reader.readXlsx(path)).rows;
}
type Save=(item:ContractData,id?:string,expectedUpdatedAt?:string)=>Promise<unknown>;
type Input={rec?:Row;entry:Entry;picked:Field[];by:string;files:string[];kind:ContractDocument["type"];save:Save;companies:CompanyCard[]};
const storage={
  list:()=>listRecords<Origin>("contract-experience",true),
  copy:(path:string,id:string)=>copyAttachment(path,"contract-experience",id),
  discard:deleteAttachment,
};
export async function applySource({rec,entry,picked,by,files,kind,save,companies}:Input,io=storage){
  const fresh=await io.list();
  const candidates=sourceMatches(fresh,entry);
  if(rec&&!fresh.some(r=>r.id===rec.id&&!r.archived&&r.updatedAt===rec.updatedAt))throw new Error("Карточка изменилась. Обновите список и повторите сверку.");
  if(candidates.length&&(!rec||!candidates.some(r=>r.id===rec.id)))throw new Error("В реестре или архиве есть совпадения. Выберите существующую карточку.");
  const base:Origin=rec?.payload??{...emptyContract(),currency:"",date:""};
  const next=reconcileContract(base,entry,picked,by,companies);
  const target=rec?.id??crypto.randomUUID();
  const added:string[]=[];
  next.documents=[...(base.documents??[])];
  try{
    for(const path of files){
      const file=await io.copy(path,target);
      added.push(file.relativePath);
      if(!file.sha256)throw new Error("Не удалось получить контрольную сумму файла.");
      if(next.documents.some(d=>d.sha256===file.sha256)){
        await io.discard(file.relativePath);added.pop();continue;
      }
      next.documents.push({...emptyContractDocument(),...file,name:file.fileName,type:kind,source:"Выгрузка 1С",assignmentId:next.assignmentId,milestoneId:next.milestoneId});
    }
    const {source1C:prior,...before}=base;
    const {source1C:review,...after}=next;
    if(rec&&prior?.id===review?.id&&JSON.stringify(before)===JSON.stringify(after))return false;
    await save(next,target,rec?.updatedAt??"");
    return true;
  }catch(e){
    await Promise.allSettled(added.map(path=>io.discard(path)));
    throw e;
  }
}
export function SourceReconciliation({records,save,reload,companies}:{records:Row[];save:Save;reload:()=>unknown;companies:CompanyCard[]}){
  const pending=useRef(false);
  const [available,setAvailable]=useState<string[]>([]),[filter,setFilter]=useState("");
  const [dialog,show]=useState(false),[rows,setRows]=useState<string[][]>([]),[map,setMap]=useState<Partial<Record<Field,number>>>({});
  const [index,select]=useState(1),[id,setId]=useState(""),[picked,tick]=useState<Field[]>([]),[by,author]=useState("");
  const [files,paths]=useState<string[]>([]),[busy,wait]=useState(false),[info,tell]=useState("");
  const [kind,choose]=useState<ContractDocument["type"]>("Иное");
  const entry:Entry=Object.fromEntries(fields.map(k=>[k,rows[index]?.[map[k]??-1]?.trim()||""]));
  const options=sourceMatches(records,entry);
  const rec=records.find(r=>r.id===id);
  const base:Origin=rec?.payload??{...emptyContract(),currency:"",date:""};
  const clear=()=>{tick([]);setId("");paths([]);tell("")};
  const load=async()=>{
    try{
      const path=await chooseOpenPath("Выгрузка из 1С",["csv","xlsx"]);if(!path)return;
      const data=await readSourceTable(path);
      if(data.length<2)throw new Error("Нужны заголовки и хотя бы одна строка.");
      setRows(data);select(1);clear();setAvailable([]);setFilter("");
      setMap(Object.fromEntries(fields.map(k=>[k,data[0].findIndex(h=>clean(h)===clean(labels[k])||(k==="externalId"&&/^(id|guid|уид|ссылка)$/iu.test(h)))])));
    }catch(e){tell(String(e))}
  };
  const pickFiles=async(folder:boolean)=>{
    if(pending.current)return;
    pending.current=true; wait(true); tell("");
    try{
      const data=folder?await invoke<string[]|null>("choose_contract_source_folder"):await chooseOpenPaths("Сверенные документы",["pdf","docx","xlsx","png","jpg","jpeg","tif","tiff"]);
      if(data?.length){setAvailable(data);paths(folder?[]:data);setFilter("");}
      else if(folder&&data)tell("В папке нет поддерживаемых файлов.");
    }catch(e){tell(String(e))}finally{pending.current=false;wait(false)}
  };
  const display=available.filter(f=>clean(f).includes(clean(filter)));
  const apply=async()=>{
    if(pending.current)return;
    pending.current=true;wait(true);tell("");
    try{
      if(!rec&&id!=="+")throw new Error("Повторно выберите карточку.");
      const changed=await applySource({rec,entry,picked,by,files,kind,save,companies});
      if(!changed){tell("Изменений нет.");return;}
      clear();tell("Сохранено только в СБК. Источник остался без изменений.");
      await reload();
    }catch(e){tell(String(e))}
    finally{wait(false);pending.current=false}
  };
  return <><button type="button" className="secondary small" onClick={()=>show(true)}>Сверка с 1С</button>
    {dialog&&<Dialog title="Сверка с выгрузкой 1С" width="1040px" onClose={()=>show(false)} closeDisabled={busy}>
      <div className="dialog-body"><p>Чтение локальных XLSX и CSV. Прямое подключение отключено. Пустые значения не заменяют ваши данные.</p>
      <fieldset disabled={busy} className="source-review">
      <button type="button" className="secondary" onClick={()=>void load()}>Выбрать выгрузку</button>
      {rows.length>1&&<>
      <label>Строка<select value={index} onChange={e=>{select(+e.target.value);clear()}}>{rows.slice(1).map((row,i)=><option key={i} value={i+1}>{i+2}. {row.slice(0,4).join(" · ")}</option>)}</select></label>
      <label>Совпадения · {options.length}<select value={id} onChange={e=>{setId(e.target.value);tick([])}}>
        <option value="">Выберите карточку</option>{!options.length&&<option value="+">Создать после проверки</option>}
        {(options.length?options:records).map(r=><option key={r.id} value={r.id}>{r.payload.number} · {r.payload.customer} · {r.payload.subject}</option>)}</select></label>
      <div style={{overflow:"auto",maxHeight:"38vh"}}><table><thead><tr><th>Источник</th><th>Сейчас в СБК</th><th>Найдено в 1С</th><th>Предложение</th></tr></thead><tbody>
      {fields.map(k=>{
        const current=k==="externalId"?base.source1C?.id:k==="file"?"":k==="customerInn"||k==="performerInn"?companies.find(c=>c.id===(k==="customerInn"?base.customerCompanyId:base.performingLegalEntityId))?.inn:base[k];
        return <tr key={k}><td>{labels[k]}<select aria-label={labels[k]} value={map[k]??-1} onChange={e=>{clear();setMap({...map,[k]:+e.target.value})}}><option value="-1">Не задано</option>{rows[0].map((h,i)=><option key={i} value={i}>{h}</option>)}</select></td>
          <td>{rec?current:"—"}</td><td>{entry[k]}</td><td>{entry[k]&&k!=="file"&&k!=="externalId"&&k!=="customerInn"&&k!=="performerInn"&&(paymentFieldLocked(base,k)?<span>Ведётся в контроле оплат</span>:<label className="checkbox-row"><input type="checkbox" checked={picked.includes(k)} onChange={e=>tick(e.target.checked?[...picked,k]:picked.filter(t=>t!==k))}/>{rec&&current&&String(current)!==entry[k]?"Конфликт · заменить":"Принять"}</label>)}</td></tr>
      })}</tbody></table></div>
      {rec&&<details><summary>Текущие вложения и версия сверки</summary>
        {base.source1C&&<p>{base.source1C.by} · {base.source1C.at} · {base.source1C.method}</p>}
        {(base.documents??[]).map(d=><ReadAttachment key={d.id} {...d}/>)}</details>}
      <label>Вид вложений<select value={kind} onChange={e=>choose(e.target.value as ContractDocument["type"])}>{["Договор","ТЗ","Спецификация","Акт","УПД","Платёж","Допсоглашение","Приложение","Иное"].map(v=><option key={v}>{v}</option>)}</select></label>
      <div className="button-row">
        <button type="button" className="secondary" onClick={()=>void pickFiles(false)}>Выбрать файлы · {files.length}</button>
        <button type="button" className="secondary" onClick={()=>void pickFiles(true)}>Папка документов</button>
      </div>
      {available.length>0&&<>
        <label>Поиск в папке<input type="search" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
        <small>Найдено {display.length}. Выбрано во всех результатах {files.length}. Сверьте нужные версии. Подписание и раскрытие подтверждаются отдельно.</small>
        <div className="source-files">{display.slice(0,200).map(f=><label key={f} className="checkbox-row">
          <input type="checkbox" checked={files.includes(f)} onChange={e=>paths(e.target.checked?[...files,f]:files.filter(a=>a!==f))}/>{f}
        </label>)}{display.length>200&&<small>Показаны первые 200 файлов. Уточните поиск.</small>}</div>
      </>}
      <label>Кто проверил<input value={by} onChange={e=>author(e.target.value)}/></label>
      <button type="button" className="primary" disabled={!by.trim()||!id||(!files.length&&!picked.length)} onClick={()=>void apply()}>Подтвердить в СБК</button>
      </>}</fieldset>{busy&&<p role="status">Подготовка сверки…</p>}{info&&<p role="status">{info}</p>}</div>
    </Dialog>}
  </>;
}
