import { useMemo, useState } from "react";
import type { StoredRecord } from "../../lib/storage";
import { candidateGaps, certificateRows, uniqueCounts, type CertFilter, buildRoster, type Role } from "./team";
import type { StaffData } from "./types";
import { normalizeTerms } from "../search/terms";
import { staffWarnings } from "./selection";

type Employee = StoredRecord<StaffData>;
type Props = {records:Employee[]; legalEntity:string; query:string; onOpen:(record:Employee)=>void};
const show=(s?:string)=>s?s.split("-").reverse().join("."):"—";
const labelOf=(name:string,type:string)=>normalizeTerms(name||type)||"без названия";
export function CertificateRegistry({records,legalEntity,query,onOpen}:Props) {
  const [day,setDay]=useState(new Date().toLocaleDateString("sv-SE"));
  const [group,selectGroup]=useState<CertFilter>("all");
  const [kind,pick]=useState("");
  const raw=useMemo(()=>certificateRows(records,query,legalEntity,day),[records,query,legalEntity,day]);
  const names=Array.from(new Map(raw.map(({document:d})=>[labelOf(d.name,d.type),d.name||d.type])).entries()).sort((a,b)=>a[1].localeCompare(b[1],"ru"));
  const all=raw.filter(({document:d})=>!kind||labelOf(d.name,d.type)===kind);
  const selected=all.filter(r=>r.groups[group]);
  return <section className="surface staff-certs" aria-label="Реестр сертификатов">
    <div className="staff-controls">
      <label>На дату<input type="date" value={day} onChange={e=>setDay(e.target.value)}/></label>
      <label>Вид сертификата<select value={kind} onChange={e=>{pick(e.target.value);selectGroup("all");}}>
        <option value="">Все виды</option>{names.map(([key,name])=><option key={key} value={key}>{name}</option>)}
      </select></label>
      <small>Числа показывают уникальных владельцев. Для готовности нужны действующий сертификат, проверка, файл, назначение и разрешение.</small>
    </div>
    <div className="staff-controls">{uniqueCounts(all).map(({group:g,label,count})=>
      <button key={g} type="button" className={g===group?"primary small":"secondary small"} aria-pressed={g===group} onClick={()=>selectGroup(g)}>{label} · {count}</button>)}</div>
    {!selected.length?<p role="status">{raw.length?"Совпадения скрыты условиями.":"Нет профессиональных сертификатов. Курсы и упоминания в резюме не учитываются."}
      {raw.length>0&&<button type="button" className="secondary small" onClick={()=>{pick("");selectGroup("all");}}>Показать все виды</button>}</p>:
      <div className="table-scroll" tabIndex={0}><table>
        <thead><tr>{["Сертификат и владелец","Юрлицо и основание","Эмитент и номер","Выдан · действует до","Проверка и источник","Файл и разрешение"].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{selected.map(({record,document:d,groups,jobs})=><tr key={record.id+":"+d.id}>
          <td><button className="secondary small" type="button" onClick={()=>onOpen(record)}>{d.name||d.type}</button><small>{record.payload.fullName}</small>{d.renewalOf&&<small>Продление · {record.payload.documents.find(p=>p.id===d.renewalOf)?.seriesNumber||"предыдущий документ"}</small>}</td>
          <td>{jobs.map(j=><small key={j.id}>{j.legalEntity||"Не указано"} · {j.engagementType} · {j.status}</small>)}</td>
          <td>{d.issuer||"Не указан"}<small>{d.seriesNumber||"Нет номера"}</small></td>
          <td>{show(d.issuedDate)}<small>{d.unlimited?"Бессрочный":d.expiresDate?"до "+show(d.expiresDate):"Срок неизвестен"}</small><small>{groups.valid?"Действует":"Действие не подтверждено"}</small></td>
          <td>{show(d.verifiedOn)}<small>{d.verificationSource||"Проверка не указана"}</small></td>
          <td>{groups.file?d.fileName||"Приложен":"Нет файла"}<small>{groups.restricted?"Нельзя раскрывать":groups.ready?"Готов":"Требуется проверка"}</small></td>
        </tr>)}</tbody>
      </table></div>}
  </section>;
}
const newRole=():Role=>({title:"",count:1,certificates:[],staffOnly:true});
export function TeamBuilder({records,legalEntity}:{records:Employee[];legalEntity:string}) {
  const [roles,setRoles]=useState<Role[]>([newRole()]);
  const [date,setDate]=useState(new Date().toLocaleDateString("sv-SE"));
  const [combine,setCombine]=useState(false);
  const [responsible,setResponsible]=useState("");
  const change=(i:number,patch:Partial<Role>)=>setRoles(rows=>rows.map((r,j)=>i===j?{...r,...patch}:r));
  const rules={date,legalEntity,combine,requiresFile:true};
  const seats=buildRoster(records,roles,rules);
  const name=(id:string)=>records.find(r=>r.id===id)?.payload.fullName||"—";
  return <details className="staff-team">
    <summary>Состав по ролям · {seats.filter(s=>s.primary).length} из {seats.length} позиций</summary>
    <p>Проверяем все карточки на выбранную дату. Юрлицо берём из фильтра выше. Найм до срока требует отдельного подтверждения, к действующему штату его не относим.</p>
    <div className="staff-controls">
      <label>Контрольная дата<input type="date" value={date} onChange={e=>setDate(e.target.value)}/></label>
      <label>Кто проверит документы и найм<input value={responsible} onChange={e=>setResponsible(e.target.value)}/></label>
      <label className="checkbox-row"><input type="checkbox" checked={combine} onChange={e=>setCombine(e.target.checked)}/>Разрешено совмещать разные роли</label>
    </div>
    {roles.map((role,i)=><div className="staff-controls" key={i}>
      <label>Роль<input value={role.title} onChange={e=>change(i,{title:e.target.value})}/></label>
      <label>Человек<input type="number" min={1} max={200} value={role.count} onChange={e=>change(i,{count:Math.trunc(Math.min(200,Math.max(1,Number(e.target.value))))})}/></label>
      <label>Сертификаты через запятую<input value={role.certificates.join(",")} onChange={e=>change(i,{certificates:e.target.value.split(",")})}/></label>
      <label>Логика<select value={role.any?"or":"and"} onChange={e=>change(i,{any:e.target.value==="or"})}><option value="and">И</option><option value="or">ИЛИ</option></select></label>
      <label>Мин. стаж<input type="number" min={0} step="0.5" value={role.minYears??0} onChange={e=>change(i,{minYears:Math.max(0,Number(e.target.value))})}/></label>
      <label className="checkbox-row"><input type="checkbox" checked={role.staffOnly} onChange={e=>change(i,{staffOnly:e.target.checked})}/>Только штат</label>
      <button type="button" className="secondary small" onClick={()=>setRoles(roles.filter((_,j)=>j!==i))}>Убрать роль</button>
    </div>)}
    <button type="button" className="secondary small" onClick={()=>setRoles([...roles,newRole()])}>Добавить роль</button>
    <ol>{seats.map((s,i)=><li key={i}><strong>{s.role||"Роль"} · {s.primary?name(s.primary):"Открыта"}</strong>
      {s.primary&&<small>{staffWarnings(records.find(r=>r.id===s.primary)!.payload,date).join(" · ")}</small>}
      {s.reserve.length>0&&<small>Резерв · {s.reserve.map(name).join(", ")}</small>}
      {s.missing.length>0&&<small>{s.missing.join(" · ")}. До {show(date)} · {responsible||"Назначьте ответственного"}</small>}
    </li>)}</ol>
    {legalEntity&&roles.some(r=>r.staffOnly)&&<details><summary>Кого можно проверить для трудоустройства</summary>
      {roles.filter(r=>r.staffOnly).map((role,i)=><p key={i}>{role.title||"Роль"} · {records.filter(({payload:p})=>!candidateGaps(p,{...role,staffOnly:false},rules).length && candidateGaps(p,role,rules).length>0).map(r=>r.payload.fullName).join(", ")||"Нет подтверждённых кандидатов"}</p>)}
      <small>Уточните, допустим ли найм до подачи или к началу работ. Нужны трудовой договор, дата оформления и документ о трудовых отношениях.</small>
    </details>}
  </details>;
}
