import { canonicalNumberText, GroupedNumberInput } from "../../components/GroupedNumberInput";
import { ToolIcon } from "../../components/ToolIcon";
import { MAX_AMOUNT } from "../calculator/amount";
import { toNet } from "../calculator/engine";
import { initialCalculatorData, vatRates } from "../calculator/types";
import "./jointCalculation.css";

export type JointNumbers = { price: string; cost: string; vat: number };
export const initialNumbers: JointNumbers = { price: "", cost: "", vat: initialCalculatorData.priceVatRate };

const format = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const money = (amount: number) => format.format(amount) + " ₽";
const numberOf = (amount: string) => Number(amount.replace(",", "."));

function validAmount(text: unknown): text is string {
  return typeof text === "string" && text.length <= 18 && /^\d*(?:,\d{0,2})?$/u.test(text)
    && (text === "," || numberOf(text) <= MAX_AMOUNT);
}

export function validJointNumbers(v: unknown): v is JointNumbers {
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(v);
  if (keys.length !== 3 || !keys.includes("price") || !keys.includes("cost") || !keys.includes("vat")) return false;
  const { price, cost, vat } = v as Record<string, unknown>;
  return validAmount(price) && validAmount(cost) && vatRates.some(rate => rate === vat);
}

function totals(value: JointNumbers) {
  const vat = vatRates.find(rate => rate === value.vat);
  if (vat === undefined || !validJointNumbers(value) || !/\d/.test(value.price) || !/\d/.test(value.cost)) return;
  // Round the net price once in kopecks, as in the procurement rebid table.
  const price = Math.round(numberOf(value.price) * 100);
  const cost = Math.round(numberOf(value.cost) * 100);
  const net = Math.round(toNet(price, vat, "with-vat"));
  const profit = net - cost;
  const margin = net ? format.format(profit / net * 100) + "%" : "—";
  return { profit: profit / 100, margin, net: net / 100 };
}

type Props = { value: JointNumbers; onChange: (value: JointNumbers) => void; editable: boolean };

export function JointCalculation({ value, onChange, editable }: Props) {
  const result = totals(value);
  function update(next: JointNumbers) {
    if (editable && validJointNumbers(next)) onChange(next);
  }
  function amount(field: "price" | "cost", label: string) {
    return <label onChangeCapture={event => {
      // Reject invalid edits before the input keeps a different local draft.
      // It normally reports a lone decimal separator as a blank.
      if (!("value" in event.target) || typeof event.target.value !== "string") return;
      const text = canonicalNumberText(event.target.value).replace(".", ",");
      if (text !== "," && validAmount(text)) return;
      event.stopPropagation();
      if (text === ",") update({ ...value, [field]: text });
    }}>{label}
      <GroupedNumberInput value={value[field]} disabled={!editable} autoComplete="off" placeholder="0,00"
        min={0} max={MAX_AMOUNT} step={0.01} key={String(editable)}
        onValueChange={text => update({ ...value, [field]: text.replace(".", ",") })} />
    </label>;
  }
  return <section className="joint-calculation" aria-label="Расчёт тендера">
    <div className="jc-title">
      <strong><ToolIcon name="calculator" />Расчёт тендера</strong>
      {editable ? <button className="secondary small" type="button" onClick={() => update(initialNumbers)}
        disabled={!value.price && !value.cost && value.vat === initialNumbers.vat}>Сбросить</button>
        : <small>Только просмотр</small>}
    </div>
    <div className="jc-fields">
      {amount("price", "Цена с НДС, ₽")}
      {amount("cost", "Затраты без НДС, ₽")}
      <label>Ставка НДС
        <select value={value.vat} disabled={!editable} onChange={event => update({ ...value, vat: Number(event.currentTarget.value) })}>
          {vatRates.map(rate => <option value={rate} key={rate}>{rate === 0 ? "Без НДС" : rate + "%"}</option>)}
        </select>
      </label>
    </div>
    <output className="jc-result" aria-live="polite" aria-atomic="true"
      data-outcome={!result || result.profit === 0 ? "neutral" : result.profit < 0 ? "loss" : "profit"}>
      {result ? <>
        <span>{result.profit < 0 ? "Убыток" : "Прибыль"}<strong>{money(result.profit)}</strong></span>
        <span>Маржа<strong>{result.margin}</strong></span>
        <span>Цена без НДС<strong>{money(result.net)}</strong></span>
      </> : editable ? "Введите цену и затраты, чтобы увидеть прибыль и маржу." : "Для расчёта нужны цена и затраты."}
    </output>
  </section>;
}
