import type { ReactNode } from "react";
import { dateText, isDate } from "../lib/calendarDate";
import "./date-filter.css";

type Props = {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  context?: string;
};

export function DateFilter({ label, value, onChange, className = "", context }: Props) {
  // В Windows порядок полей при вводе задаёт региональный формат системы.
  // Оставляем один нативный редактор и его календарь даже при неполном вводе.
  const hint = "При вводе даты порядок дня, месяца и года зависит от настроек системы.";
  return (
    <label className={`date-filter ${className}`.trim()} title={context ? `${context}\n${hint}` : hint}>
      {label}
      <input type="date" lang="ru-RU" value={value} onChange={(e) => onChange(e.target.value)} />
      {isDate(value) && <span aria-hidden="true">{dateText(value)}</span>}
    </label>
  );
}
