import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import type { ContractData, ContractDocument } from "./types";
import { acceptanceDate, canDiscloseContract, contractEvidence, checkedDocument, experienceAmount, type ExperienceRules } from "./evidence";

export function EvidenceBadge({item,rules}:{item:ContractData;rules?:ExperienceRules}) {
  const x=contractEvidence(item,rules);
  return <details className="experience-status" onDoubleClick={e=>e.stopPropagation()}>
    <summary className={x.ready?"success":"warning"}>{x.status}</summary>
    {x.reasons.map(reason=><small key={reason}>{reason}</small>)}
    <small>Принято по актам · {x.acceptedAmount?.toLocaleString("ru-RU")??"нет подтверждения"}</small>
    <small>Оплата · {x.paid?"подтверждена":"требует проверки"}</small>
  </details>;
}
export function EvidenceFields({item:c,update}:{item: ContractData; update:<K extends keyof ContractData>(k:K,v:ContractData[K])=>void}) {
  return <details className="experience-panel">
    <summary>Рамочный договор, задания и подтверждения</summary>
    <p>Укажите один номер рамки для связанных работ, отдельный номер задания и этапа для каждой части. Лимит рамки в расчёт не входит.</p>
    <div className="form-grid">
      {([["frameId","Код рамочного договора"],["assignmentId","Задание / ТЗ"],["projectId","Проект"],["milestoneId","Этап"],["useInBids","Использование в заявках"]] as const).map(([field,label])=><label key={field}>{label}<input value={c[field]??""} onChange={e=>update(field,e.target.value)} /></label>)}
      {([["frameLimit","Лимит рамки"],["adjustedAmount","Цена с учётом ДС"],["eligibleAmount","Стоимость подходящих работ"]] as const).map(([key,label])=><label key={key}>{label}<GroupedNumberInput min={0} step=".01" value={c[key]??""} onValueChange={v=>update(key,v===""?undefined:Number(v))}/></label>)}
      <label>Валюта<input maxLength={3} value={c.currency??""} placeholder="RUB" onChange={e=>update("currency",e.target.value.toUpperCase())} /></label>
      <label>База цены<select value={c.taxBase??""} onChange={e=>update("taxBase",e.target.value as ContractData["taxBase"]||undefined)}>
        <option value="">Не уточнена</option><option value="gross">С НДС</option><option value="net">Без НДС</option>
      </select></label>
      {c.currency&&c.currency!=="RUB"&&<>
        <label>Рублей за единицу<GroupedNumberInput value={c.fxRate??""} min={0} step="0.000001" onValueChange={v=>update("fxRate",v?Number(v):undefined)}/></label>
        <label>Дата курса<input type="date" value={c.fxDate??""} onChange={e=>update("fxDate",e.target.value)}/></label>
        <label>Источник курса<input value={c.fxSource??""} onChange={e=>update("fxSource",e.target.value)}/></label>
      </>}
      <label className="checkbox-row"><input type="checkbox" checked={!!c.checkedAmount} onChange={e=>update("checkedAmount",e.target.checked)}/> Сумма сверена с оригиналом</label>
    </div>
    <strong>Дополнительно нужны</strong>
    <div className="button-row">
      {["ТЗ","Спецификация","Приложение","Допсоглашение","Отзыв"].map(type=><label key={type} className="checkbox-row">
        <input type="checkbox" checked={!!c.requiredDocuments?.includes(type)} onChange={e=>update("requiredDocuments",e.target.checked?[...(c.requiredDocuments??[]),type]:c.requiredDocuments?.filter(t=>t!==type))}/>{type}
      </label>)}
    </div>
    <EvidenceBadge item={c}/>
  </details>;
}
export function DocumentEvidenceFields({item:d,update}:{item:ContractDocument;update:(v:Partial<ContractDocument>)=>void}) {
  const monetary=["Акт","УПД","Платёж"].includes(d.type);
  return <>
    <label>Источник / пункт<input value={d.source??""} onChange={e=>update({source:e.target.value})}/></label>
    <label>Номер задания<input value={d.assignmentId??""} onChange={e=>update({assignmentId:e.target.value})}/></label>
    <label>Этап<input value={d.milestoneId??""} onChange={e=>update({milestoneId:e.target.value})}/></label>
    <label>Сторона подписания<select value={d.signedBy??""} onChange={e=>update({signedBy:e.target.value as ContractDocument["signedBy"]||undefined})}>
      <option value="">Не подтверждена</option><option value="customer">Заказчик</option><option value="performer">Исполнитель</option><option value="both">Обе стороны</option>
    </select></label>
    <label>Основание проверки<select value={d.signature??""} onChange={e=>update({signature:e.target.value as ContractDocument["signature"]||undefined})}>
      <option value="">Не проверено</option><option value="scan">Отметка на скане</option><option value="edo">Сведения ЭДО</option><option value="verified">Подпись проверена отдельно</option>
    </select></label>
    {monetary&&<>
      <label>Дата документа<input type="date" value={d.actDate??""} onChange={e=>update({actDate:e.target.value})}/></label>
      <label>Подтверждённая сумма<GroupedNumberInput min={0} step="0.01" value={d.coveredAmount??""} onValueChange={v=>update({coveredAmount:v?Number(v):undefined})}/></label>
    </>}
    <label>Дата проверки файла<input type="date" value={d.verifiedAt??""} disabled={!d.sha256} onChange={e=>update({verifiedAt:e.target.value,checkedHash:e.target.value?d.sha256:undefined,releaseApproved:false})}/><small>Укажите после ручной сверки. Отметка на скане не подтверждает приёмку.</small></label>
    <label className="checkbox-row"><input type="checkbox" checked={!!d.releaseApproved&&checkedDocument(d)} disabled={!checkedDocument(d)} onChange={e=>update({releaseApproved:e.target.checked})}/> Разрешена передача этой версии файла</label>
  </>;
}

export const initialFilters={dateBasis:"endDate",from:"",to:"",industry:"",serviceType:"",contractRole:"",min:"",max:"",acts:"",permission:"",review:"",used:"",ready:""};
export type Filters=typeof initialFilters;
export function matchEvidenceFilters(c:ContractData,f:Filters) {
  const date=f.dateBasis==="date"?c.date:f.dateBasis==="act"?acceptanceDate(c):c.endDate;
  if((f.from&&(!date||date<f.from))||(f.to&&(!date||date>f.to)))return false;
  if(f.min||f.max){
    const value=experienceAmount(c,"full");
    if(value===null||f.min&&value<Math.round(Number(f.min)*100)||f.max&&value>Math.round(Number(f.max)*100))return false;
  }
  if((f.industry&&c.industry!==f.industry)||(f.serviceType&&c.serviceType!==f.serviceType)||(f.contractRole&&c.contractRole!==f.contractRole))return false;
  if((f.permission&&canDiscloseContract(c)!==(f.permission==="yes"))||(f.review&&!!c.reviewAvailable!==(f.review==="yes"))||(f.used&&!!c.useInBids?.trim()!==(f.used==="yes"))) return false;
  if(f.acts&&contractEvidence(c).accepted!==(f.acts==="yes"))return false;
  return !f.ready||f.ready===contractEvidence(c).status;
}
export function ExperienceFilters({value:f,change,options,onReset}:{value:Filters;change:(v:Filters)=>void;options:{industry:string[];serviceType:string[];contractRole:string[]};onReset:()=>void}) {
  const labels={from:"С",to:"По",industry:"Отрасль",serviceType:"Услуга",contractRole:"Роль",min:"Стоимость от",max:"Стоимость до",acts:"Приёмка подтверждена",permission:"Раскрытие разрешено",review:"Отзыв",used:"Использован ранее",ready:"Готовность"};
  const active=(Object.keys(labels) as (keyof typeof labels)[]).filter(key=>f[key]);
  const invalid=(f.from&&f.to&&f.from>f.to)||(f.min&&f.max&&Number(f.min)>Number(f.max));
  const optionsByKey={...options,acts:["yes","no"],permission:["yes","no"],review:["yes","no"],used:["yes","no"],ready:["Готов","Нужен документ","Нужна проверка","Нельзя раскрывать","Не подходит"]};
  function period(months:number){
    const now=new Date();
    const first=new Date(Date.UTC(now.getFullYear(),now.getMonth()-months,1));
    const maxDay=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate();
    first.setUTCDate(Math.min(now.getDate(),maxDay));
    change({...f,from:first.toISOString().slice(0,10),to:new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10)});
  }
  const caption=(v:string)=>v==="yes"?"Да":v==="no"?"Нет":v;
  return <section className="experience-filters">
    <div className="button-row">
      <select aria-label="Основание даты" value={f.dateBasis} onChange={e=>change({...f,dateBasis:e.target.value})}>
        <option value="endDate">Окончание работ</option><option value="date">Заключение</option><option value="act">Подписание акта</option>
      </select>
      {[12,24,36].map(n=><button type="button" className="secondary small" key={n} onClick={()=>period(n)}>{n} мес.</button>)}
      <details className="experience-more"><summary>Фильтры ({active.length})</summary>
        <div className="form-grid">
          {(["from","to"] as const).map(key=><label key={key}>{labels[key]}<input type="date" value={f[key]} onChange={e=>change({...f,[key]:e.target.value})}/></label>)}
          {(["min","max"] as const).map(key=><label key={key}>{labels[key]}, ₽<GroupedNumberInput value={f[key]} min={0} step="0.01" onValueChange={v=>change({...f,[key]:v})}/></label>)}
          {(Object.keys(optionsByKey) as (keyof typeof optionsByKey)[]).map(key=><label key={key}>{labels[key]}<select value={f[key]} onChange={e=>change({...f,[key]:e.target.value})}>
            <option value="">Все</option>{optionsByKey[key].map(v=><option key={v} value={v}>{caption(v)}</option>)}
          </select></label>)}
        </div>
      </details>
      {active.map(key=><button type="button" className="secondary small" key={key} onClick={()=>change({...f,[key]:""})}>{labels[key]} · {caption(f[key])} ×</button>)}
      <button type="button" className="secondary small" onClick={onReset}>Сбросить все</button>
    </div>
    {invalid&&<p role="alert" className="field-error">Нижняя граница больше верхней. Проверьте сумму или даты.</p>}
  </section>;
}
