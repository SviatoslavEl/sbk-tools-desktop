import { decimalRatio, halfUp, moneyMinor, rubles } from "./money";
import type { CalculationIssue, CalculatorData, PaymentStage } from "./types";

export function activeSchedule(data: CalculatorData) {
  return data.financingEnabled && data.paymentStages.length > 0;
}

export function stageCharges(stage: PaymentStage) {
  // Before "kind" was introduced all stages accrued both charges.
  // Keep the old computation visible until the owner classifies the row.
  return {
    interest: stage.chargeInterest ?? stage.kind !== "advance",
    commission: stage.chargeCommission ?? stage.kind !== "advance",
  };
}

export function scheduleIssues(data: CalculatorData): CalculationIssue[] {
  if (!data.financingEnabled) return [];
  const issue = (field: string, message: string, blocking = true): CalculationIssue => ({
    field, message, blocking, code: "invalid-data",
  });
  const errors: CalculationIssue[] = [];
  const valid = (value: number, max: number) => Number.isFinite(value) && value >= 0 && value <= max;
  if (!valid(data.annualFinancingRate, 1000)
    || (data.factoringEnabled && !valid(data.factoringCommissionPercent, 100))
    || !valid(data.costGrowthReservePercent, 100)
    || ![data.advanceGuaranteeCost, data.bidGuaranteeCost, data.performanceGuaranteeCost].every(n => valid(n,1e12)))
    errors.push(issue("financingEnabled","Проверьте ставку, комиссию, резерв и гарантии."));
  if (activeSchedule(data)) {
    const total = data.paymentStages.reduce((sum, stage) => sum + stage.sharePercent, 0);
    if (!data.paymentStages.every(s => valid(s.sharePercent,100) && valid(s.delayDays,3650) && Number.isInteger(s.delayDays)))
      errors.push(issue("paymentStages", "Проверьте доли этапов от 0 до 100% и целое число дней от 0 до 3650."));
    else if (Math.abs(total-100) > 1e-9)
      errors.push(issue("paymentStages", `Сумма долей графика платежей должна быть 100%, сейчас ${Number(total.toFixed(9)).toLocaleString("ru-RU",{maximumFractionDigits:9})}%.`));
    if (data.paymentStages.some(stage=>!stage.kind))
      errors.push(issue("paymentStages","Есть этапы без типа платежа. Сохранены прежние начисления. Проверьте аванс, проценты и комиссию.",false));
  } else if (!valid(data.advancePercent,100) || !valid(data.paymentDelayDays,3650) || !Number.isInteger(data.paymentDelayDays)) {
    errors.push(issue("advancePercent", "Проверьте аванс от 0 до 100% и целое число дней отсрочки от 0 до 3650."));
  }
  return errors;
}

function schedule(data: CalculatorData): PaymentStage[] {
  if (!data.financingEnabled) return [];
  if (activeSchedule(data)) return data.paymentStages;
  const advance = Math.min(100, Math.max(0, data.advancePercent));
  const result: PaymentStage[] = [];
  if (advance > 0) result.push({ id:"advance", kind:"advance", name:"Аванс", sharePercent:advance, delayDays:0, plannedDate:"" });
  if (advance < 100) result.push({ id:"remaining", kind:"payment", name:"Оплата", sharePercent:100-advance, delayDays:data.paymentDelayDays, plannedDate:"" });
  return result;
}

const safe = (num: number) => Number.isFinite(num) ? Math.max(0,num) : 0;
function percentage(base: bigint, rate: number, days = 1, period = 1) {
  const [ratio, scale] = decimalRatio(safe(rate));
  return halfUp(base * ratio * BigInt(Math.trunc(safe(days))), 100n * scale * BigInt(period));
}

/** The solver needs a continuous cost function. Actual quotations settle
 * every payment in kopecks, assigning any residual to the last payment. */
export function financingAtPrice(data: CalculatorData, directAndCurrency: number, priceGross: number, settle = true) {
  const period = data.financingRatePeriod === "monthly" ? 30 : 365;
  const rate = safe(data.annualFinancingRate);
  const commissionRate = data.factoringEnabled ? safe(data.factoringCommissionPercent) : 0;
  const payments = schedule(data);
  const priceMinor = moneyMinor(safe(priceGross));
  const last = payments.reduce((ix,row,index)=>row.sharePercent>0 ? index : ix,-1);
  const balanced = Math.abs(payments.reduce((total,row)=>total+row.sharePercent,0) - 100) <= 1e-9;
  let left = priceMinor;
  const stages = payments.map((stage, index) => {
    const charges = stageCharges(stage);
    const share = safe(stage.sharePercent);
    const delay = safe(stage.delayDays);
    const rounded = percentage(priceMinor,share);
    const principal = balanced && (index === last || rounded > left) ? left : rounded;
    left -= principal;
    const base = settle ? rubles(principal) : priceGross * share / 100;
    const interest = !charges.interest ? 0 : settle ? rubles(percentage(principal,rate,delay,period))
      : base * rate / 100 * delay / period;
    const commission = !charges.commission ? 0 : settle ? rubles(percentage(principal,commissionRate))
      : base * commissionRate / 100;
    return { ...stage, base, interest, commission, charges };
  });
  const sum = (values: number[]) => settle
    ? rubles(values.reduce((total,value)=>total+moneyMinor(value),0n))
    : values.reduce((total,value)=>total+value,0);
  const interest = sum(stages.map(s=>s.interest));
  const commission = sum(stages.map(s=>s.commission));
  const guarantees = !data.financingEnabled ? 0 : sum([data.bidGuaranteeCost,data.performanceGuaranteeCost,data.advanceGuaranteeCost].map(safe));
  const reserveBase = data.financingEnabled ? safe(directAndCurrency) : 0;
  const reserve = settle ? rubles(percentage(moneyMinor(reserveBase),data.costGrowthReservePercent))
    : reserveBase * safe(data.costGrowthReservePercent) / 100;
  const total = sum([interest, commission, guarantees, reserve]);
  return { stages, period, rate, commissionRate, interest, commission, guarantees, reserveBase, reserve, total };
}

export type FinancingDetails = ReturnType<typeof financingAtPrice>;
