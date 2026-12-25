import { useEffect, useState } from "react";
import { saveChartPdf, type ChartPdfPanel, type ChartPdfReport } from "../../lib/chartPdf";
import { competitorComparablePrice, type priceScenarios } from "./engine";
import type { CalculationResult, CalculatorData } from "./types";

type ChartTab = "structure" | "scenario" | "competitors";
interface ChartSnapshot {
  data: CalculatorData;
  result: CalculationResult;
  active: ChartTab;
  structure: { label: string; value: number; className: string }[];
  scenarios: ReturnType<typeof priceScenarios>;
}

const rubles = new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (value: number | null) => (value === null ? "—" : rubles.format(value) + " ₽");
const colors: Record<string, string> = {
  cost: "#5146de",
  expense: "#f39b29",
  overhead: "#7960e5",
  profit: "#108e80",
  loss: "#db335a",
};
const fileNames: Record<ChartTab, string> = {
  structure: "Структура",
  scenario: "Цена-и-прибыль",
  competitors: "Конкуренты",
};

export function comparedPrices(data: CalculatorData, result: CalculationResult) {
  return [
    ...data.competitors.map((item) => ({
      name: item.name,
      value: competitorComparablePrice(item, data.comparisonBasis),
    })),
    { name: "Наше предложение", value: data.comparisonBasis === "net" ? result.priceNet : result.priceGross },
  ].sort((a, b) => b.value - a.value);
}

// Only the open chart belongs here. Prices entered for competitors must never
// leak into a structure or scenario export.
export function calculatorChartReport({ active, data, result, structure, scenarios }: ChartSnapshot): ChartPdfReport {
  if (!result.valid) throw new Error("Сначала исправьте данные расчёта.");
  const report: ChartPdfReport = {
    title: "Калькулятор",
    subtitle: data.name.trim() || "Расчёт цены",
    filters: ["Для внутреннего использования", "НДС " + data.priceVatRate + "%"],
    panels: [],
  };
  const common = { format: money, unit: "money" as const };
  let panel: ChartPdfPanel;
  if (active === "competitors") {
    const basis = { gross: "Цены с НДС", net: "Цены без НДС", adjusted: "Цены с НДС с учётом корректировок" }[
      data.comparisonBasis
    ];
    panel = {
      ...common,
      title: "Сравнение предложений",
      subtitle: basis,
      kind: "bar",
      heading: "Участник",
      keys: [{ key: "price", label: "Цена", color: "#5146de" }],
      rows: comparedPrices(data, result).map(({ name, value }) => ({
        label: name || "Без названия",
        values: { price: value },
      })),
    };
  } else {
    if (data.overheadPercent > 0) {
      report.filters?.push(
        "Косвенные расходы " +
          data.overheadPercent.toLocaleString("ru-RU", { maximumFractionDigits: 8 }) +
          "% от положительной прибыли до вычета",
      );
    }
    const cards = [
      { label: "Цена с НДС", value: money(result.priceGross), color: "#5146de" },
      { label: "Полные затраты", value: money(result.fullCosts), color: "#2563cd" },
      { label: "Прибыль", value: money(result.profit), color: result.profit < 0 ? colors.loss : colors.profit },
    ];
    if (active === "scenario") {
      panel = {
        ...common,
        cards,
        title: "Цена и прибыль",
        subtitle: "Изменение прибыли при разных ценах без НДС",
        heading: "Цена без НДС",
        kind: "line",
        keys: [{ key: "profit", label: "Прибыль", color: "#5146de" }],
        rows: scenarios.map((item) => ({ label: money(item.price), values: { profit: item.profit } })),
      };
    } else {
      const loss = result.profit < 0;
      panel = {
        ...common,
        cards,
        title: loss ? "Покрытие затрат" : "Структура цены без НДС",
        subtitle: loss
          ? "Убыток показывает, какая часть затрат не покрыта ценой без НДС."
          : "Распределение выручки между затратами и прибылью",
        kind: structure.some((row) => row.value > 0) ? "ring" : "table",
        heading: "Показатель",
        keys: [{ key: "value", label: "Сумма", color: "#5146de" }],
        rows: structure.map((row) => ({
          label: row.label,
          values: { value: row.value },
          color: colors[row.className],
        })),
      };
    }
  }
  report.panels.push(panel);
  return report;
}

export function CalculatorChartPdf(props: ChartSnapshot) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const unavailable = props.active === "competitors" && !props.data.competitors.length;
  useEffect(() => {
    setNotice("");
    setError("");
  }, [props.active, props.data]);
  async function save() {
    if (busy || unavailable) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const path = await saveChartPdf(calculatorChartReport(props), "Калькулятор-" + fileNames[props.active] + ".pdf");
      if (path)
        setNotice(
          "__TAURI_INTERNALS__" in window ? "PDF сохранён в «" + path + "»" : "Началось скачивание «" + path + "»",
        );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="calculator-pdf-action">
      <button
        className="secondary small"
        type="button"
        onClick={save}
        disabled={busy || unavailable}
        title="Сохранить текущий график и его данные в PDF для внутреннего использования"
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
        </svg>
        {busy ? "Создаём PDF…" : "В PDF"}
      </button>
      {notice && <small role="status">{notice}</small>}
      {error && (
        <small role="alert" className="danger">
          {error}
        </small>
      )}
    </div>
  );
}
