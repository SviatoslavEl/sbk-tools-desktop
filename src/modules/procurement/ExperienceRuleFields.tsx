import type { Rule } from "./assessment";
import { amountNames, dateNames, taxNames } from "../contracts/evidence";
import type { SelectionRules } from "../contracts/selectionResult";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";

export function ExperienceRuleFields({
  rule,
  patch,
}: {
  rule: Rule;
  patch: (x: Partial<Rule>) => void;
}) {
  const settings: SelectionRules = {
    unit: "contract",
    amountBasis: "accepted",
    ...rule.experienceRules,
  };
  const change = (x: Partial<SelectionRules>) =>
    patch({ experienceRules: { ...settings, ...x } });
  const choice = (
    key: "unit" | "amountBasis" | "taxBase" | "dateBasis",
    label: string,
    options: Record<string, string>,
  ) => (
    <label>
      {label}
      <select
        value={settings[key] ?? ""}
        onChange={(e) => change({ [key]: e.target.value || undefined })}
      >
        {Object.entries(options).map(([v, name]) => (
          <option key={v} value={v}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <>
      {choice("unit", "Единица зачёта", {
        contract: "Договор",
        assignment: "Задание",
        project: "Проект",
        milestone: "Этап",
      })}
      {choice("amountBasis", "Основание суммы в рублях", amountNames)}
      {choice("taxBase", "Налоговая база", {
        "": "Единая у выбранных работ",
        ...taxNames,
      })}
      {choice("dateBasis", "Дата для периода", {
        "": "По умолчанию",
        ...dateNames,
      })}
      {rule.kind !== "points" && (
        <>
          <label>
            Минимум по единице, ₽
            <GroupedNumberInput
              min={0}
              value={rule.perUnit ?? ""}
              onValueChange={(v) =>
                patch({ perUnit: v ? Number(v) : undefined })
              }
            />
          </label>
          <label>
            Минимум единиц
            <GroupedNumberInput
              min={1}
              value={rule.requiredCount ?? ""}
              onValueChange={(v) =>
                patch({ requiredCount: v ? Number(v) : undefined })
              }
            />
          </label>
          <label>
            Общий минимум, ₽
            <GroupedNumberInput
              min={0}
              value={settings.totalThreshold ?? ""}
              onValueChange={(v) =>
                change({ totalThreshold: v ? Number(v) : undefined })
              }
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={!!rule.strict}
              onChange={(e) => patch({ strict: e.target.checked })}
            />
            Строго больше общего минимума
          </label>
          <label>
            С{" "}
            <input
              type="date"
              value={rule.periodFrom ?? ""}
              onChange={(e) => patch({ periodFrom: e.target.value })}
            />
          </label>
          <label>
            По{" "}
            <input
              type="date"
              value={rule.periodTo ?? ""}
              onChange={(e) => patch({ periodTo: e.target.value })}
            />
          </label>
        </>
      )}
      <label>
        Максимум по единице, ₽
        <GroupedNumberInput
          min={0}
          value={settings.maxAmount ?? ""}
          onValueChange={(v) =>
            change({ maxAmount: v ? Number(v) : undefined })
          }
        />
      </label>
      {(
        [
          ["strict", "Строго выше минимума по единице"],
          ["strictMax", "Строго ниже максимума"],
          ["requirePayment", "Требовать оплату"],
          ["requireAssignment", "Требовать задание"],
          ["requireReview", "Требовать отзыв"],
        ] as const
      ).map(([k, label]) => (
        <label key={k} className="checkbox-row">
          <input
            type="checkbox"
            checked={!!settings[k]}
            onChange={(e) => change({ [k]: e.target.checked })}
          />
          {label}
        </label>
      ))}
      <small>
        Выберите снимки договоров ниже. Значения и даты берутся из выбранных
        работ.
      </small>
    </>
  );
}
