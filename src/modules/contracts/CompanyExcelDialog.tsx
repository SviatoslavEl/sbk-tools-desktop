import { useEffect, useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { chooseSavePath } from "../../lib/files";
import { invoke } from "../../lib/networkDiagnostics";
import { getWorkspaceInfo, writeXlsx } from "../../lib/storage";
import { useWorkspaceAccess } from "../../lib/workspaceAccess";
import type { CompanyCard } from "./companies";
import { companyColumnLabels, defaultCompanyColumns, exportCompanyFile, personalColumns, type CompanyColumn, type companyExportSets } from "./companyExport";

const modes = { filtered:"Текущая выборка", all:"Весь список", selected:"Только отмеченные" };
export function CompanyExcelDialog({ sets, companies, archived, fresh, onClose }: {
  sets: ReturnType<typeof companyExportSets>; companies:CompanyCard[]; archived:boolean;
  fresh:()=>Promise<CompanyCard[]>; onClose:()=>void;
}) {
  const {editor}=useWorkspaceAccess();
  const [mode,setMode]=useState<keyof typeof modes>("filtered");
  const [chosen,setColumns]=useState<CompanyColumn[]>([...defaultCompanyColumns]);
  const columns = editor ? chosen : chosen.filter(key => !personalColumns.includes(key));
  useEffect(() => {
    // Permission might return while this dialog remains open. Personal data
    // must be checked explicitly again after the loss of editor access.
    if (!editor) setColumns(previous => previous.filter(key => !personalColumns.includes(key)));
  }, [editor]);
  const [error,setError]=useState("");
  const [receipt,setReceipt]=useState<{path:string;count:number}|null>(null);
  const [busy,setBusy]=useState(false);
  const pending=useRef(false);
  async function save(){
    if(pending.current) return;
    pending.current=true;
    setBusy(true);setError("");
    try {
      const now=new Date();
      const stamp=new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);
      setReceipt(await exportCompanyFile({
        selected:sets[mode],columns,editor,directory:companies,
        choose:()=>chooseSavePath("Выгрузить в Excel","Контрагенты_"+stamp+".xlsx",["xlsx"]),
        fresh:async()=>({companies:await fresh(),editor:(await getWorkspaceInfo()).editor}),write:writeXlsx
      }));
    } catch(reason){ setError(String(reason)); }
    finally {pending.current=false;setBusy(false);}
  }
  return <Dialog title="Контрагенты в Excel" description={archived?"Только архивные карточки":"Только действующие карточки"} closeDisabled={busy} onClose={onClose}>
    <div className="dialog-body company-export" data-workspace-viewer-allowed>
      {receipt?<div role="status"><strong>Выгружено компаний · {receipt.count}</strong><p>{receipt.path}</p></div>:<>
        <fieldset disabled={busy}><legend>Какие карточки выгрузить</legend>
          {(Object.keys(modes) as (keyof typeof modes)[]).map(key=><label className="checkbox-row" key={key}>
            <input type="radio" name="scope-export-companies" checked={mode===key} disabled={!sets[key].length} onChange={()=>setMode(key)} />
            {modes[key]} ({sets[key].length})
          </label>)}
          <small>Все страницы в порядке сортировки. Закрытые карточки и поля исключены.</small>
        </fieldset>
        <fieldset disabled={busy}><legend>Столбцы</legend>
          <div className="company-export-fields">{(Object.keys(companyColumnLabels) as CompanyColumn[]).map(key=><label key={key} className="checkbox-row">
            <input type="checkbox" checked={columns.includes(key)} disabled={!editor&&personalColumns.includes(key)}
              onChange={e=>setColumns(e.target.checked?[...columns,key]:columns.filter(c=>c!==key))} />
            {companyColumnLabels[key]}
          </label>)}</div>
          <small>Контакты доступны редактору по явному выбору. Для каждого лица будет создана отдельная строка.</small>
        </fieldset>
      </>}
      {error&&<p className="notice error" role="alert">{error}</p>}
    </div>
    <footer className="dialog-actions" data-workspace-viewer-allowed>
      <button className="secondary" type="button" disabled={busy} onClick={onClose}>{receipt?"Закрыть":"Отмена"}</button>
      {receipt?<button className="primary" type="button" onClick={()=>void invoke("reveal_exported_xlsx",{path:receipt.path}).catch(e=>setError(String(e)))}>Открыть папку</button>
        :<button className="primary" type="button" disabled={busy||!sets[mode].length||!columns.length} onClick={()=>void save()}>{busy?"Сохраняем…":"Сохранить XLSX"}</button>}
    </footer>
  </Dialog>;
}
