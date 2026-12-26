import type { ProcurementData, ProcurementRequirement } from "./types";
import type { Rule } from "./assessment";
import {staffEndNeedsReview, type StaffProof} from "./staffProof";
import { currentStaffDocuments, type StaffData, type StaffDocument } from "../staff/types";
import { credentialCodes } from "../staff/selection";

type Props={item:ProcurementData; row:ProcurementRequirement; patch:(u:Partial<Rule>)=>void};
const kinds: Record<StaffDocument["category"],string> = {
  certificate:"Профессиональный сертификат", education:"Диплом", contract:"Документ о трудовых отношениях", permit:"Допуск", other:"Другой документ",
};

export function StaffProofFields({item,row,patch}:Props) {
  const codes=credentialCodes(row.text);
  const proof:StaffProof=row.rule?.staffProof??{
    linkId:"",personId:"",assignmentId:"",documentId:"",sha256:"",kind:"certificate",
    qualification:codes.join(" "),issuer:"",staffOnly:false,throughEnd:false,
  };
  const links=item.team.filter(l=>l.sourceModule==="staff");
  const link=links.find(l=>l.id===proof.linkId && l.sourceId===proof.personId);
  const person=link?.snapshot as Partial<StaffData>|undefined;
  const kind=codes.length?"certificate":proof.kind||"certificate";
  const docs=currentStaffDocuments(person?.documents).filter(d=>d.category===kind);
  const selectedDoc=docs.find(d=>d.id===proof.documentId&&d.sha256===proof.sha256);
  const change=(fields:Partial<StaffProof>)=>{
    const next={...proof,...fields};
    patch({staffProof:next,proofIds:next.linkId?[next.linkId]:[]});
  };
  return <section className="form-grid" aria-label="Основание по сотруднику">
    <label>Сотрудник из снимка заявки
      <select value={link?.id||""} onChange={e=>{
        const selected=links.find(l=>l.id===e.target.value);
        change({linkId:selected?.id||"", personId:selected?.sourceId||"", assignmentId:"",documentId:"",sha256:""});
      }}>
        <option value="">{links.length?"Выберите сотрудника":"Добавьте сотрудника в команду"}</option>
        {links.map(l=><option key={l.id} value={l.id}>{l.title} · {l.capturedAt.slice(0,10)}</option>)}
      </select>
    </label>
    <label>Назначение
      <select value={proof.assignmentId} onChange={e=>change({assignmentId:e.target.value})}>
        <option value="">Выберите место работы</option>
        {(person?.organizationalAssignments||[]).map(j=><option key={j.id} value={j.id}>
          {j.legalEntity} · {j.position} · {j.engagementType} · {j.startDate||"Нет даты начала"}
        </option>)}
      </select>
    </label>
    <label>Вид документа
      <select disabled={!!codes.length} value={kind} onChange={e=>change({kind:e.target.value as StaffDocument["category"],qualification:"",documentId:"",sha256:"",issuer:""})}>
        {Object.entries(kinds).map(([v,label])=><option key={v} value={v}>{label}</option>)}
      </select>
    </label>
    <label>Квалификация или название по условию
      <input value={proof.qualification} onChange={e=>change({qualification:e.target.value})}/>
    </label>
    {kind==="certificate"&&<label>Эмитент по условию, если указан
      <input value={proof.issuer} onChange={e=>change({issuer:e.target.value})}/>
    </label>}
    <label>Документ и версия
      <select value={selectedDoc?.id||""} onChange={e=>{
        const d=docs.find(doc=>doc.id===e.target.value);
        change({documentId:d?.id||"",sha256:d?.sha256||""});
      }}>
        <option value="">Выберите версию</option>
        {docs.map(d=><option key={d.id} value={d.id}>{d.name||d.type} · {d.issuer||"Эмитент не указан"} · {d.seriesNumber||"Без номера"} · {d.unlimited?"Бессрочно":d.expiresDate||"Нет срока"} · {d.sha256?.slice(0,10)||"Нет файла"}</option>)}
      </select>
    </label>
    <label className="checkbox-row"><input type="checkbox" checked={proof.staffOnly} onChange={e=>change({staffOnly:e.target.checked})}/>Только штат участника</label>
    <label className="checkbox-row"><input type="checkbox" checked={proof.throughEnd} onChange={e=>change({throughEnd:e.target.checked,reviewedEndText:undefined})}/>Должен действовать до окончания работ</label>
    {!proof.throughEnd && staffEndNeedsReview(row.text) && <label className="checkbox-row wide">
      <input type="checkbox" checked={proof.reviewedEndText===row.text}
        onChange={e=>change({reviewedEndText:e.target.checked?row.text:undefined})}/>
      В тексте упомянут срок работ. Сверено с источником, для этого документа достаточно контрольной даты
    </label>}
    {selectedDoc&&<small className="wide">Сверка · {selectedDoc.verifiedOn||"Нет даты"} · {selectedDoc.verificationSource||"Нет источника"} · {selectedDoc.disclosureBlocked||!person?.disclosureAllowed?"Передача запрещена":"Передача разрешена"}</small>}
  </section>;
}
