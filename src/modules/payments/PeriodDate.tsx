import { DateFilter } from "../../components/DateFilter";

type Props = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  timeZone?: string;
};

export function PeriodDate({ timeZone, ...props }: Props) {
  return <DateFilter {...props} className="pay-period-date"
    context={timeZone ? `Часовой пояс расчёта · ${timeZone}` : undefined} />;
}
