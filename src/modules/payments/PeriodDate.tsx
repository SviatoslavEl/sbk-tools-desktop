import { isDate } from "./calendar";
import { dateText } from "./selection";

type Props = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  timeZone?: string;
};

export function PeriodDate({ label, value, onChange, timeZone }: Props) {
  // В Windows порядок полей при вводе задаёт региональный формат системы.
  // Оставляем один нативный редактор и его календарь даже при неполном вводе.
  const hint = "При вводе даты порядок дня, месяца и года зависит от настроек системы.";
  return (
    <label className="pay-period-date" title={timeZone ? `Часовой пояс расчёта · ${timeZone}\n${hint}` : hint}>
      {label}
      <input type="date" lang="ru-RU" value={value} onChange={(e) => onChange(e.target.value)} />
      {isDate(value) && <span aria-hidden="true">{dateText(value)}</span>}
    </label>
  );
}
