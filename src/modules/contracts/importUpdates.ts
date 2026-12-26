import type { StoredRecord } from "../../lib/storage";
import type { ContractData } from "./types";

type Contract = StoredRecord<ContractData>;
type Identity = Pick<ContractData, "number" | "performingLegalEntity" | "customer" | "date">
  & Partial<Pick<ContractData, "performingLegalEntityId" | "customerCompanyId">>;
const normalized = (value: string) => value.trim().toLocaleLowerCase("ru-RU");

export function contractImportKey(item: ContractData) {
  return JSON.stringify([normalized(item.number), normalized(item.customer), item.date, normalized(item.subject)]);
}

// Customer and date can themselves be updated. Use them only to resolve ties.
export function contractUpdateLookup(records: readonly Contract[]) {
  const byNumber = new Map<string, Contract[]>();
  for (const record of records) {
    if (record.archived) continue;
    const key = normalized(record.payload.number);
    const group = byNumber.get(key);
    if (group) group.push(record);
    else byNumber.set(key, [record]);
  }
  return (item: Identity): { record: Contract } | { issue: string } => {
    const number = normalized(item.number);
    if (!number) return { issue: "Не заполнено: Номер договора" };
    let matches = byNumber.get(number) ?? [];
    const performer = normalized(item.performingLegalEntity);
    if (item.performingLegalEntityId)
      matches = matches.filter(r => r.payload.performingLegalEntityId === item.performingLegalEntityId);
    else if (performer) matches = matches.filter(r => normalized(r.payload.performingLegalEntity) === performer);
    const customer = normalized(item.customer);
    if (matches.length > 1 && item.customerCompanyId)
      matches = matches.filter(r => r.payload.customerCompanyId === item.customerCompanyId);
    else if (matches.length > 1 && customer) matches = matches.filter(r => normalized(r.payload.customer) === customer);
    if (matches.length > 1 && item.date) matches = matches.filter(r => r.payload.date === item.date);
    if (!matches.length) return { issue: "Договор не найден. Проверьте номер и юрлицо-исполнителя." };
    if (matches.length > 1) return { issue: "Найдено несколько договоров. Уточните исполнителя, заказчика или дату договора." };
    return { record: matches[0] };
  };
}

export type ContractImportUpdate = {
  id: string;
  payload: ContractData;
  preview?: { source: Identity; updatedAt: string };
};
