import type { SearchEntry } from "./index";
import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";

type Ref={relativePath:string; fileName:string; sha256:string; module:string};
type Target={entry:SearchEntry; ref:Ref};
type Extraction={sha256:string; unchanged?:boolean; extractedText?:string; warnings?:string[]; fragments?:Array<{text:string;page?:number;locator?:string}>};
export type IndexProgress={total:number;processed:number; skipped:Record<string,number>;incomplete:number};
export const initialProgress:IndexProgress={total:0,processed:0,incomplete:0,skipped:{}};
export const documentBudget=8*1024*1024;
// File references never become fields, snippets, diagnostics, draft material or persisted search state.
const sources = new WeakMap<SearchEntry,Ref[]>();
const moduleOf=(tool:SearchEntry["tool"])=>tool==="contracts"||tool==="counterparties"?"contract-experience":tool==="proposals"?"commercial-proposals":tool;
export function bindSources(entry:SearchEntry, payload:unknown):SearchEntry {
  const data=payload as {documents?:Partial<Ref>[];documentVersions?:Partial<Ref>[];authorizedSigners?:Array<{document?:Partial<Ref>}>}|undefined;
  const refs:Ref[]=[];
  const files=[...Array.isArray(data?.documents)?data.documents:[],...Array.isArray(data?.documentVersions)?data.documentVersions:[],
    ...(Array.isArray(data?.authorizedSigners)?data.authorizedSigners.map(a=>a?.document):[])];
  for(const d of files){
    if(!d?.relativePath&&!d?.fileName)continue;
    refs.push({relativePath:String(d.relativePath??""),fileName:String(d.fileName??"Документ").split(/[\\/]/u).pop()||"Документ",sha256:String(d.sha256??""),module:moduleOf(entry.tool)});
  }
  if(refs.length)sources.set(entry,refs);
  return entry;
}
export function targets(entries:SearchEntry[],archived:boolean) {
  return entries.filter(e=>archived||!e.archived).flatMap(entry=>(sources.get(entry)??[]).map(ref=>({entry,ref})));
}
export type IndexCache=Map<string,Extraction>;
export async function scanSources(items:Target[],signal:AbortSignal,progress:(value:IndexProgress)=>void,
  cache:IndexCache=new Map(),fetcher=invoke) {
  const status:IndexProgress={...initialProgress,total:items.length,skipped:{}};
  const skip=(reason:string)=>{status.skipped[reason]=(status.skipped[reason]??0)+1;};
  const contents=new Map<SearchEntry,string[]>();
  let total=0;
  const active=()=>!signal.aborted&&!networkAccessIsPaused();
  for(const {entry,ref} of items) {
    if(!active())break;
    const jobId=crypto.randomUUID();
    const cancel=()=>{void fetcher("scanner_cancel",{jobId}).catch(()=>undefined);};
    try {
      if(!ref.relativePath.startsWith("attachments/"+ref.module+"/")||ref.relativePath.split("/").some(part=>!part||part==="."||part===".."||/[\\:\0]/.test(part))||!/^[a-f0-9]{64}$/i.test(ref.sha256)){skip("Не проверена ссылка или контрольная сумма");continue;}
      if(!/\.(?:pdf|docx?|xlsx|png|jpe?g)$/i.test(ref.relativePath)){skip("Неподдерживаемый тип");continue;}
      if(total>=documentBudget){skip("Достигнут предел текстового индекса");continue;}
      const current=cache.get(ref.sha256);
      signal.addEventListener("abort",cancel,{once:true});
      const result=await fetcher<Extraction>("scanner_run",{jobId,operation:"extract",config:{protocolVersion:2,searchOcr:true,searchAttachment:ref.relativePath,
        ...(current?{knownSha256:current.sha256}:{})}});
      if(!active())break;
      if(result.sha256!==ref.sha256||result.unchanged&&!current){skip("Вложение изменено");continue;}
      const doc=result.unchanged?current!:result;
      const fields=(doc.fragments?.length?doc.fragments:[{text:doc.extractedText??""}]).flatMap(f=>f.text.trim()?["["+ref.fileName+" · "+(f.locator|| (f.page?"стр. "+f.page:"текст"))+"] "+f.text]:[]);
      if(!fields.length){skip("Нет распознанного текста");continue;}
      const bytes=fields.reduce((n,f)=>n+f.length*2,0);
      if(bytes+total>documentBudget){skip("Достигнут предел текстового индекса");continue;}
      total+=bytes;
      if(doc.warnings?.length)status.incomplete++;
      if(!current)cache.set(ref.sha256,{...doc,extractedText:doc.fragments?.length?undefined:doc.extractedText});
      const previous=contents.get(entry)??[];
      for (const f of fields)previous.push(f);
      contents.set(entry,previous);
    } catch { if(active())skip("Ошибка чтения, закрытый или повреждённый файл"); }
    finally{
      signal.removeEventListener("abort",cancel);
      if(active())progress({...status,processed:++status.processed,skipped:{...status.skipped}});
    }
  }
  if(!active())return null;
  return contents;
}
export const withDocumentFields=(entries:SearchEntry[],contents:Map<SearchEntry,string[]>)=>entries.map(e=>{
  const added=contents.get(e);
  if(!added)return e;
  const copy={...e,fields:[...new Set([...added,...e.fields])]};
  const existing=sources.get(e);
  if(existing)sources.set(copy,existing);
  return copy;
});
