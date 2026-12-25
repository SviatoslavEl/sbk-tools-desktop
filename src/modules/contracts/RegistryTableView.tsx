import { RegistryIcon } from "./RegistryIcon";
import { useState, type ReactNode } from "react";

export interface RegistryColumn { key: string; label: string; compact: boolean }
export function normalizeRegistryColumns(value: unknown, columns: RegistryColumn[]): string[] {
  const selected = Array.isArray(value) ? value.filter((key): key is string => typeof key === "string" && columns.some((column) => column.key === key)) : columns.filter((column) => column.compact).map((column) => column.key);
  // The first identifier column is always present, including invalid/old preferences.
  return [...new Set([columns[0].key, ...selected])];
}

export function useRegistryColumns(name: "contracts" | "staff" | "procurement", columns: RegistryColumn[], initial: string[] | null = null) {
  const storageKey = `sbk-registry-columns-${name}-v1`;
  const [selected, setSelected] = useState(() => {
    try { return normalizeRegistryColumns(JSON.parse(localStorage.getItem(storageKey) || "null") ?? initial, columns); }
    catch { return normalizeRegistryColumns(initial, columns); }
  });
  const update = (value: string[]) => {
    const next = normalizeRegistryColumns(value, columns);
    setSelected(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* In-memory choice still works when local storage is unavailable. */ }
  };
  return { selected, update, visible: (key: string) => selected.includes(key) };
}

export function RegistryTableView({ columns, selected, onChange, count, cacheNotice = "", resetWidths }: { columns: RegistryColumn[]; selected: string[]; onChange: (keys: string[]) => void; count: number; cacheNotice?: string; resetWidths?: ReactNode }) {
  const compact = columns.every(column => selected.includes(column.key) === column.compact);
  return <div className="registry-display-options" data-workspace-viewer-allowed>
    <strong role="status">Найдено: {count}</strong>
    {cacheNotice && <small role="status" title={cacheNotice}>{cacheNotice}</small>}
    <button className="secondary small registry-preset" aria-pressed={compact} type="button" onClick={() => onChange(columns.filter((column) => column.compact).map((column) => column.key))}>Кратко</button>
    <button className="secondary small registry-preset" aria-pressed={columns.length===selected.length} type="button" onClick={() => onChange(columns.map((column) => column.key))}>Подробно</button>
    {resetWidths}
    <details><summary><RegistryIcon name="columns"/>Столбцы ({selected.length})</summary><div className="column-options">{columns.map((column, index) => <label className="checkbox-row" key={column.key}><input type="checkbox" disabled={index === 0} checked={selected.includes(column.key)} onChange={(event) => onChange(event.target.checked ? [...selected, column.key] : selected.filter((key) => key !== column.key))} />{column.label}</label>)}</div></details>
  </div>;
}
