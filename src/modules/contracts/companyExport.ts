import type { SpreadsheetData } from "../../lib/storage";
import type { CompanyCard } from "./companies";

export const companyColumnLabels = {
  shortName: "Краткое наименование", name: "Полное наименование", inn: "ИНН", kpp: "КПП",
  ogrn: "ОГРН", address: "Адрес", scope: "Тип компании", source: "Источник", relations: "Связанные организации",
  createdAt: "Создана", updatedAt: "Изменена", id: "ID карточки",
  contact: "Рабочие контакты", makers: "Лица, принимающие решения", phone: "Телефон", email: "Электронная почта",
};
export type CompanyColumn = keyof typeof companyColumnLabels;
export const defaultCompanyColumns = ["shortName","name","inn","kpp","ogrn","address","scope"] as const;
export const personalColumns: CompanyColumn[] = ["contact", "makers", "phone", "email"];
export function mayReadCompany(c: CompanyCard) { return !c.accessDenied; }
export function mayExportCompanyField(c: CompanyCard, field: CompanyColumn, editor: boolean) {
  if (!mayReadCompany(c) || c.exportForbidden || c.restrictedFields?.includes(field)) return false;
  if (personalColumns.includes(field) && (!editor || c.restrictedFields?.includes("contacts"))) return false;
  return true;
}
export function companyExportSets(all: readonly CompanyCard[], filtered: readonly CompanyCard[], marks: ReadonlySet<string>, archived: boolean) {
  const available = all.filter(c=>mayReadCompany(c) && !c.exportForbidden && c.archived===archived);
  const byId = new Map(available.map(c=>[c.id,c]));
  if (available.length!==byId.size || byId.has("")) return {all:[],filtered:[],selected:[]};
  const shown = filtered.flatMap(c=>byId.get(c.id) ?? []);
  // A refresh can move a checked company out of the current filter. Match
  // the registry's counter across all filtered pages, including after edits.
  return {all:available, filtered:shown, selected:shown.filter(c=>marks.has(c.id))};
}
export function companySpreadsheet(companies: readonly CompanyCard[], directory: readonly CompanyCard[], fields: readonly CompanyColumn[], editor: boolean): SpreadsheetData {
  const byId=new Map(directory.map(c=>[c.id,c]));
  const columns=[...new Set(fields)].filter(c=>editor||!personalColumns.includes(c));
  if(!columns.length) throw Error("Нет доступных столбцов для выгрузки.");
  const dateColumns=columns.flatMap((c,i)=>c==="createdAt"||c==="updatedAt"?[i]:[]);
  const lines=(values:string[])=>values.filter(Boolean).join("\n");
  const rows=companies.filter(c=>mayReadCompany(c)&&!c.exportForbidden).flatMap(c=>{
    const contacts=columns.some(key=>["makers","phone","email"].includes(key)&&mayExportCompanyField(c,key,editor));
    const people=contacts && c.decisionMakers?.length ? c.decisionMakers : [undefined];
    return people.map(person=>columns.map(key=>{
    if(!mayExportCompanyField(c,key,editor)) return "";
    switch(key){
      case "scope":return c.scope==="external"?"Внешняя":"Внутренняя";
      case "source":return c.source==="contracts"?"Договоры":"Вручную";
      case "relations":return lines(c.affiliations.map(a=>{
        const target = byId.get(a.targetCompanyId);
        return target && mayExportCompanyField(target,"name",editor) ? a.type+" · "+target.name : "";
      }));
      case "createdAt":case "updatedAt":return c[key]?.slice(0,10) ?? "";
      case "makers":return person ? [person.fullName,person.position,person.department].filter(Boolean).join(" · ") : "";
      case "phone":case "email":return person?.[key] ?? "";
      default:return c[key] ?? "";
    }
    }));
  });
  return {sheetName:"Контрагенты",rows:[columns.map(c=>companyColumnLabels[c]),...rows],dateColumns};
}

export async function exportCompanyFile(request: {
  selected: CompanyCard[]; columns: CompanyColumn[]; editor: boolean; directory: CompanyCard[];
  choose:()=>Promise<string|null>;
  fresh:()=>Promise<{companies:CompanyCard[]; editor:boolean}>;
  write:(path:string,data:SpreadsheetData)=>Promise<void>;
}){
  const path=await request.choose();
  if(!path) return null;
  if(!/\.xlsx$/i.test(path)) throw Error("Укажите расширение .xlsx.");
  const {companies,editor}=await request.fresh();
  if(!editor && request.columns.some(c=>personalColumns.includes(c))) throw Error("Доступ к контактам изменился. Уберите персональные столбцы.");
  const current=new Map(companies.map(c=>[c.id,c]));
  const changed="Справочник или доступ изменились. Обновите список и проверьте выбор.";
  const latest=request.selected.map(c=>{
    const row=current.get(c.id);
    if(!row||row.archived!==c.archived||!mayReadCompany(row)||row.exportForbidden) throw Error(changed);
    return row;
  });
  const result=companySpreadsheet(latest,companies,request.columns,editor && request.editor);
  const shown=companySpreadsheet(request.selected,request.directory,request.columns,request.editor);
  if(JSON.stringify(shown)!==JSON.stringify(result)||result.rows.length<2) throw Error(changed);
  await request.write(path,result);
  return {path,count:latest.length};
}
