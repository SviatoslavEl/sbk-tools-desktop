import { activeSchedule, financingAtPrice, scheduleIssues } from "./financing";
import { belowPercent, decimalRatio, halfUp, moneyMinor, productMinor, quotedMoney, rubles } from "./money";
import { amountIssue, MAX_AMOUNT } from "./amount";
import { overheadRangeMessage, validOverhead } from "./types";
import type {
  AmountType,
  CalculationIssue,
  CalculationResult,
  CalculatorData,
  ComparisonBasis,
  Competitor,
  CostBreakdown,
  ExpenseResult,
  TaxRegime,
  VatRate,
} from "./types";

const EPSILON = 1e-7;
const TARGET_TOLERANCE = 1e-5;

export const toNet = (amount: number, vatRate: VatRate, type: AmountType) =>
  type === "with-vat" ? amount / (1 + vatRate / 100) : amount;

export const toGross = (amount: number, vatRate: VatRate) => amount * (1 + vatRate / 100);

export function costBreakdown(
  quotedAmount: number,
  vatRate: VatRate,
  amountType: AmountType,
  taxRegime: TaxRegime,
  inputVatDeductible: boolean,
  includeInTotalCost = true,
  settle = true,
): CostBreakdown {
  const safeAmount = Math.max(0, Number.isFinite(quotedAmount) ? quotedAmount : 0);
  const effectiveRate = taxRegime === "vat-payer" ? vatRate : 0;
  // A settled cost and a sale at the same gross price must extract the
  // same VAT, including half-kopeck ties. Keep the solver continuous.
  if (settle) {
    const gross = amountType === "with-vat";
    const { priceNet, priceGross, outputVat } = quotedMoney(safeAmount, gross ? "gross" : "net", effectiveRate);
    const deduct = inputVatDeductible && taxRegime === "vat-payer";
    return {
      quotedAmount: gross ? priceGross : priceNet,
      netAmount: priceNet,
      grossAmount: priceGross,
      inputVat: outputVat,
      deductibleVat: deduct ? outputVat : 0,
      effectiveCost: includeInTotalCost ? (deduct ? priceNet : priceGross) : 0,
    };
  }
  const netAmount = toNet(safeAmount, effectiveRate, amountType);
  const grossAmount = amountType === "with-vat" ? safeAmount : toGross(safeAmount, effectiveRate);
  const inputVat = Math.max(0, grossAmount - netAmount);
  const deductibleVat = inputVatDeductible && taxRegime === "vat-payer" ? inputVat : 0;
  return {
    quotedAmount: safeAmount,
    netAmount,
    grossAmount,
    inputVat,
    deductibleVat,
    effectiveCost: includeInTotalCost ? grossAmount - deductibleVat : 0,
  };
}

function percentage(base: number, rate: number, settle: boolean) {
  return settle ? rubles(productMinor(base, rate, 0.01)) : base * rate / 100;
}

function expenseResultsAtPrice(
  data: CalculatorData,
  directCostBase: number,
  priceNet: number,
  priceGross: number,
  settle: boolean,
): ExpenseResult[] {
  return data.expenses.map((expense) => {
    if (!expense.enabled) {
      return {
        ...expense,
        ...costBreakdown(0, expense.vatRate, expense.amountType, expense.taxRegime, expense.inputVatDeductible, false, settle),
        amount: 0,
        explanation: "Не учитывается",
      };
    }
    let amount = Math.max(0, expense.value);
    let explanation = "Фиксированная сумма";
    let baseAmount: number | undefined;
    if (expense.type === "percent") {
      const base = expense.percentBase === "contract-price"
        ? expense.percentPriceBase === "gross" ? priceGross : priceNet
        : expense.percentBase === "custom"
          ? Math.max(0, expense.customBase || 0)
          : directCostBase;
      const label = expense.percentBase === "contract-price"
        ? `цены контракта ${expense.percentPriceBase === "gross" ? "с НДС" : "без НДС"}`
        : expense.percentBase === "custom"
          ? "указанной базы"
          : "прямых затрат без валютной части";
      baseAmount = base;
      amount = percentage(base, Math.max(0, expense.value), settle);
      explanation = `${expense.value}% от ${label}`;
    }
    const breakdown = costBreakdown(
      amount,
      expense.vatRate,
      expense.amountType,
      expense.taxRegime,
      expense.inputVatDeductible,
      expense.includeInTotalCost,
      settle,
    );
    return { ...expense, ...breakdown, amount, explanation, baseAmount };
  });
}

function validationIssues(data: CalculatorData): CalculationIssue[] {
  const issues: CalculationIssue[] = [];
  if (data.overheadPercent !== undefined && !validOverhead(data.overheadPercent)) {
    issues.push({ code: "invalid-data", field: "overheadPercent", blocking: true, message: overheadRangeMessage });
  }
  const costIssue = amountIssue(data.cost);
  if (costIssue) {
    issues.push({
      code: "invalid-data",
      field: "cost",
      blocking: true,
      message: `Проверьте себестоимость. ${costIssue}`,
    });
  }
  if (!Number.isFinite(data.proposedPrice) || data.proposedPrice < 0 || data.proposedPrice > MAX_AMOUNT) {
    issues.push({
      code: "invalid-data",
      field: "proposedPrice",
      blocking: true,
      message: "Предлагаемая цена должна быть от 0 до 1 000 000 000 000 ₽.",
    });
  }
  if (!Number.isFinite(data.minMargin) || !Number.isFinite(data.warningMargin) || data.warningMargin < data.minMargin) {
    issues.push({
      code: "invalid-thresholds",
      field: "warningMargin",
      blocking: true,
      message: "Зона предупреждения не может быть ниже минимальной маржи.",
    });
  }
  if (!Number.isFinite(data.targetValue)) {
    issues.push({
      code: "invalid-target",
      field: "targetValue",
      blocking: true,
      message: "Целевой показатель должен быть конечным числом.",
    });
  }
  issues.push(...scheduleIssues(data));
  if (data.currencyComponentEnabled && (data.foreignAmount < 0 || data.exchangeRate <= 0)) issues.push({ code: "invalid-data", field: "exchangeRate", blocking: true, message: "Для валютной составляющей укажите положительные сумму и курс." });
  return issues;
}

function resultAtPrice(
  data: CalculatorData,
  priceNet: number,
  extraIssues: CalculationIssue[] = [],
  quote?: ReturnType<typeof quotedMoney>,
): CalculationResult {
  const safePriceNet = quote?.priceNet ?? Math.max(0, Number.isFinite(priceNet) ? priceNet : 0);
  const priceGross = quote?.priceGross ?? toGross(safePriceNet, data.priceVatRate);
  const settle = !!quote;
  const sum = (values: number[]) => settle
    ? rubles(values.reduce((acc, item) => acc + moneyMinor(item), 0n))
    : values.reduce((acc, item) => acc + item, 0);
  const internal = costBreakdown(
    data.cost,
    data.costVatRate,
    data.costAmountType,
    data.costTaxRegime,
    data.costInputVatDeductible,
    data.costIncludeInTotalCost,
    settle,
  );
  const subcontractors = data.subcontractors.map((item) => costBreakdown(
    item.amount,
    item.vatRate,
    item.amountType,
    item.taxRegime,
    item.inputVatDeductible,
    item.includeInTotalCost,
    settle,
  ));
  const subcontractorsNet = sum(subcontractors.map(item => item.netAmount));
  const directCosts = sum([internal.effectiveCost, ...subcontractors.map(item => item.effectiveCost)]);
  const foreign = Math.max(0, data.foreignAmount);
  const exchangeRate = Math.max(0, data.exchangeRate);
  const currencyCost = !data.currencyComponentEnabled ? 0
    : settle ? rubles(productMinor(foreign, exchangeRate)) : foreign * exchangeRate;
  const expenseResults = expenseResultsAtPrice(data, directCosts, safePriceNet, priceGross, settle);
  const additionalCosts = sum(expenseResults.map(expense => expense.effectiveCost));
  const agentQuotedAmount = !data.hasAgent
    ? 0
    : data.agentType === "fixed"
      ? Math.max(0, data.agentValue)
      : percentage(data.agentPercentBase === "gross" ? priceGross : safePriceNet, Math.max(0, data.agentValue), settle);
  const agent = costBreakdown(
    agentQuotedAmount,
    data.agentVatRate,
    data.agentAmountType,
    data.agentTaxRegime,
    data.agentInputVatDeductible,
    data.hasAgent && data.agentIncludeInTotalCost,
    settle,
  );
  const financing = financingAtPrice(data, sum([directCosts, currencyCost]), priceGross, settle);
  const financingCost = financing.total;
  const parts = [directCosts, currencyCost, additionalCosts, agent.effectiveCost, financingCost];
  const netMinor = quote ? moneyMinor(safePriceNet) : 0n;
  const beforeMinor = quote ? parts.reduce((sum, amount) => sum + moneyMinor(amount), 0n) : 0n;
  const beforeCost = quote ? rubles(beforeMinor) : parts.reduce((sum, amount) => sum + amount, 0);
  // Exclude the charge itself from the base. During the continuous search keep
  // full precision. A real quote settles every component, then this charge, once.
  const rate = validOverhead(data.overheadPercent) ? data.overheadPercent : 0;
  const profitBeforeOverhead = quote ? rubles(netMinor - beforeMinor) : safePriceNet - beforeCost;
  const overheadBase = Math.max(0, profitBeforeOverhead);
  let chargeMinor = 0n;
  if (quote && rate && netMinor > beforeMinor) {
    const [n, d] = decimalRatio(rate);
    chargeMinor = halfUp((netMinor - beforeMinor) * n, 100n * d);
  }
  const overheadCost = quote ? rubles(chargeMinor) : overheadBase * rate / 100;
  const costMinor = beforeMinor + chargeMinor;
  const profitMinor = netMinor - costMinor;
  const fullCosts = quote ? rubles(costMinor) : beforeCost + overheadCost;
  const profit = quote ? rubles(profitMinor) : safePriceNet - fullCosts;
  const margin = safePriceNet > EPSILON
    ? quote ? Number(profitMinor * 100n) / Number(netMinor) : profit / safePriceNet * 100
    : profit < 0 ? -Infinity : 0;
  const markup = fullCosts > EPSILON ? profit / fullCosts * 100 : profit > 0 ? Infinity : 0;
  const profitability = fullCosts > EPSILON ? profit / fullCosts * 100 : 0;
  const outputVat = quote?.outputVat ?? (priceGross - safePriceNet);
  const inputVatDeductible = sum([internal.deductibleVat, ...subcontractors.map(item => item.deductibleVat),
    ...expenseResults.map(item => item.deductibleVat), agent.deductibleVat]);
  const vatPayable = sum([outputVat, -inputVatDeductible]);
  const issues = [...validationIssues(data), ...extraIssues];
  const valid = !issues.some((issue) => issue.blocking);
  const below = (percent: number) => quote ? belowPercent(profitMinor, netMinor, percent) : margin < percent;
  const status = !valid || profit < 0 || below(data.minMargin)
    ? "danger"
    : below(data.warningMargin) ? "warning" : "success";
  return {
    valid,
    issues,
    priceNet: safePriceNet,
    priceGross,
    outputVat,
    inputVatDeductible,
    vatPayable,
    vatAmount: outputVat,
    internalCostNet: internal.netAmount,
    subcontractorsNet,
    directCosts,
    expensesTotal: additionalCosts,
    additionalCosts,
    profitBeforeOverhead,
    overheadBase,
    overheadCost,
    agentCommission: agent.effectiveCost,
    financingCost,
    financing,
    currencyCost,
    fullCosts,
    totalCost: fullCosts,
    profit,
    margin,
    effectiveMargin: margin,
    markup,
    profitability,
    taxes: vatPayable,
    status,
    expenseResults,
  };
}

export type TargetSolution = {
  ok: true;
  priceNet: number;
  achievedValue: number;
} | {
  ok: false;
  issue: CalculationIssue;
};

function limitingVariableCost(data: CalculatorData): { rate: number; label: string } {
  // Measuring across the break-even point would understate the ceiling cost.
  // Compute the underlying linear rate first, then the share of the surplus.
  const base = { ...data, overheadPercent: 0 };
  const baseRate = Math.max(0, (resultAtPrice(base, MAX_AMOUNT).fullCosts - resultAtPrice(base, 0).fullCosts) / MAX_AMOUNT);
  const overheadRate = Math.max(0, 1 - baseRate) * (data.overheadPercent || 0) / 100;
  const rate = baseRate + overheadRate;
  const candidates: Array<[number, string]> = [];
  if (overheadRate > 0) candidates.push([overheadRate * 100, "доля косвенных расходов"]);
  for (const expense of data.expenses) {
    if (expense.enabled && expense.includeInTotalCost && expense.type === "percent" && expense.percentBase === "contract-price") {
      candidates.push([expense.value, `расход «${expense.name}»`]);
    }
  }
  if (data.hasAgent && data.agentIncludeInTotalCost && data.agentType === "percent") {
    candidates.push([data.agentValue, "комиссия агента"]);
  }
  if (data.financingEnabled && !activeSchedule(data) && data.paymentDelayDays > 0 && data.annualFinancingRate > 0) {
    const financingPercent = data.financingRatePeriod === "monthly"
      ? data.annualFinancingRate * data.paymentDelayDays / 30
      : data.annualFinancingRate * data.paymentDelayDays / 365;
    candidates.push([financingPercent, "стоимость финансирования"]);
  }
  candidates.sort((left, right) => right[0] - left[0]);
  return { rate, label: candidates[0]?.[1] || "процентные расходы" };
}

export function solveTarget(data: CalculatorData): TargetSolution {
  if (data.overheadPercent !== undefined && !validOverhead(data.overheadPercent)) {
    return { ok: false, issue: { code: "invalid-data", field: "overheadPercent", blocking: true, message: overheadRangeMessage } };
  }
  const target = data.targetValue;
  const allowed = data.targetType === "margin"
    ? target > -100 && target < 100
    : target > -100 && target <= 10_000;
  if (!Number.isFinite(target) || !allowed) {
    return {
      ok: false,
      issue: {
        code: "invalid-target",
        field: "targetValue",
        blocking: true,
        message: data.targetType === "margin"
          ? "Маржа должна быть больше −100% и меньше 100%."
          : "Наценка должна быть больше −100% и не выше 10 000%.",
      },
    };
  }
  const { rate, label } = limitingVariableCost(data);
  const maxMargin = (1 - rate) * 100;
  const maxMarkup = rate > EPSILON ? (1 - rate) / rate * 100 : Infinity;
  const ceiling = data.targetType === "margin" ? maxMargin : maxMarkup;
  if (target >= ceiling - EPSILON && !(target === 0 && data.overheadPercent === 100)) {
    return {
      ok: false,
      issue: {
        code: "unreachable-target",
        blocking: true,
        limitingCost: label,
        message: `Цель ${target.toFixed(2)}% недостижима: ${label} создаёт математический потолок ${ceiling.toFixed(2)}%.`,
      },
    };
  }
  const metric = (price: number) => {
    const result = resultAtPrice(data, price);
    return data.targetType === "margin" ? result.margin : result.markup;
  };
  let low = EPSILON;
  let high = Math.min(MAX_AMOUNT, Math.max(1, resultAtPrice(data, 0).fullCosts * 2));
  let attempts = 0;
  while (metric(high) < target && high < MAX_AMOUNT && attempts < 80) {
    high = Math.min(MAX_AMOUNT, high * 2);
    attempts += 1;
  }
  if (metric(high) < target) {
    return {
      ok: false,
      issue: {
        code: "unreachable-target",
        blocking: true,
        limitingCost: label,
        message: "Для этой цели нужна цена выше 1 000 000 000 000 ₽ без НДС. Проверьте затраты и целевой процент.",
      },
    };
  }
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const middle = (low + high) / 2;
    if (metric(middle) < target) low = middle;
    else high = middle;
  }
  const achievedValue = metric(high);
  if (!Number.isFinite(high) || high > MAX_AMOUNT || Math.abs(achievedValue - target) > TARGET_TOLERANCE) {
    return {
      ok: false,
      issue: {
        code: "target-not-converged",
        blocking: true,
        message: "Не удалось подтвердить целевой показатель с требуемой точностью.",
      },
    };
  }
  return settleTarget(data, high);
}

// Quotes are discrete. Rounding the continuous solution to the nearest kopeck
// can drop below the promised margin. Reprice the actual, settled costs until
// the price covers them and the target. For margin m, P >= C/(1-m). For
// markup t, P >= C*(1+t). Start from zero to find the lowest admissible quote.
function settleTarget(data: CalculatorData, estimate: number): TargetSolution {
  const [target, scale] = decimalRatio(data.targetValue);
  const hundred = 100n * scale;
  const margin = data.targetType === "margin";
  const numerator = margin ? hundred : hundred + target;
  const denominator = margin ? hundred - target : hundred;
  const [rate, rateScale] = decimalRatio(data.overheadPercent || 0);
  const rateDivisor = 100n * rateScale;
  const retained = rateDivisor - rate;
  const marginDivisor = margin ? hundred : hundred + target;
  const limit = moneyMinor(MAX_AMOUNT);
  let price = 0n;
  for (let attempt = 0; attempt < 160 && price <= limit; attempt++) {
    const quote = quotedMoney(rubles(price), "net", data.priceVatRate);
    const settled = resultAtPrice(data, quote.priceNet, [], quote);
    const costs = moneyMinor(settled.fullCosts);
    let required = (costs * numerator + denominator - 1n) / denominator;
    if (price >= required && (price > 0n || data.targetValue === 0)) {
      return { ok: true, priceNet: quote.priceNet, achievedValue: margin ? settled.margin : settled.markup };
    }
    // Skip plateaus at high overhead rates. For a required profit of T
    // kopecks, the pre-charge surplus Y must satisfy
    // Y * (1 - rate) > T - 0.5 because the charge rounds half up.
    if (rate > 0n && retained > 0n && target > 0n && price > 0n) {
      const desired = (price * target + marginDivisor - 1n) / marginDivisor;
      const surplus = (2n * desired - 1n) * rateDivisor / (2n * retained) + 1n;
      const minimum = costs - moneyMinor(settled.overheadCost) + surplus;
      if (minimum > required) required = minimum;
    }
    // An unusually high variable rate can slow convergence. Restart near the
    // continuous solution, always validating the resulting quote in kopecks.
    price = attempt === 96 ? moneyMinor(estimate) : required > price ? required : price + 1n;
  }
  return { ok: false, issue: { code: "target-not-converged", blocking: true,
    message: "После округления до копеек не удалось подтвердить цель в пределах допустимой цены." } };
}

export function calculate(data: CalculatorData): CalculationResult {
  try {
    if (data.mode === "price-to-margin") {
      const amount = Number.isFinite(data.proposedPrice) && data.proposedPrice >= 0 && data.proposedPrice <= MAX_AMOUNT ? data.proposedPrice : 0;
      const quote = quotedMoney(amount, data.priceAmountType === "with-vat" ? "gross" : "net", data.priceVatRate);
      return resultAtPrice(data, quote.priceNet, [], quote);
    }
    const solution = solveTarget(data);
    if (!solution.ok) return resultAtPrice(data, 0, [solution.issue]);
    const quote = quotedMoney(solution.priceNet,"net",data.priceVatRate);
    return resultAtPrice(data, quote.priceNet, [], quote);
  } catch (reason) {
    return resultAtPrice(data, 0, [{ code:"invalid-data", blocking:true, message:reason instanceof Error ? reason.message : "Проверьте суммы расчёта." }]);
  }
}

export function competitorComparablePrice(competitor: Competitor, basis: ComparisonBasis) {
  const effectiveRate = competitor.taxRegime === "vat-payer" ? competitor.vatRate : 0;
  const net = toNet(competitor.price, effectiveRate, competitor.amountType);
  const gross = competitor.amountType === "with-vat" ? competitor.price : toGross(competitor.price, effectiveRate);
  if (basis === "net") return net;
  if (basis === "adjusted") return gross * (1 + competitor.adjustmentPercent / 100);
  return gross;
}

export interface PriceRecommendation {
  valid: boolean;
  issue?: CalculationIssue;
  basis: ComparisonBasis;
  basisLabel: string;
  priceGross: number;
  lowestCompetitor: number;
  protectedFloor: number;
  margin: number;
  limitedByMargin: boolean;
}

export function recommendPrice(data: CalculatorData): PriceRecommendation | null {
  const competitors = data.competitors
    .filter((item) => Number.isFinite(item.price) && item.price > 0)
    .map((item) => competitorComparablePrice(item, data.comparisonBasis));
  if (!competitors.length) return null;
  const lowestCompetitor = Math.min(...competitors);
  const protectedData: CalculatorData = {
    ...data,
    mode: "margin-to-price",
    targetType: "margin",
    targetValue: data.minMargin,
  };
  const floorSolution = solveTarget(protectedData);
  const basisLabel = data.comparisonBasis === "gross"
    ? "полная цена договора с НДС"
    : data.comparisonBasis === "net"
      ? "цена без НДС"
      : "приведённая цена по пользовательской корректировке";
  if (!floorSolution.ok) {
    return {
      valid: false,
      issue: floorSolution.issue,
      basis: data.comparisonBasis,
      basisLabel,
      priceGross: 0,
      lowestCompetitor,
      protectedFloor: 0,
      margin: 0,
      limitedByMargin: true,
    };
  }
  const floor = quotedMoney(floorSolution.priceNet, "net", data.priceVatRate).priceGross;
  const competitiveComparable = Math.max(0, lowestCompetitor - Math.max(1000, lowestCompetitor * 0.005));
  const competitiveGross = data.comparisonBasis === "net"
    ? toGross(competitiveComparable, data.priceVatRate)
    : competitiveComparable;
  const quote = quotedMoney(Math.max(floor, competitiveGross), "gross", data.priceVatRate);
  const priceGross = quote.priceGross;
  const result = resultAtPrice(data, quote.priceNet, [], quote);
  return {
    valid: result.valid,
    issue: result.issues.find((issue) => issue.blocking),
    basis: data.comparisonBasis,
    basisLabel,
    priceGross,
    lowestCompetitor,
    protectedFloor: floor,
    margin: result.margin,
    limitedByMargin: floor >= competitiveGross,
  };
}

export function priceScenarios(data: CalculatorData, points = 9, calculation = calculate(data)) {
  if (!calculation.valid || !Number.isSafeInteger(points) || points <= 0) return [];
  const current = moneyMinor(calculation.priceNet);
  // Interpolate 80% to 120% in minor units, including half-kopeck ties.
  const intervals = BigInt(Math.max(1, points - 1));
  return Array.from({ length: points }, (_, index) => {
    const price = halfUp(current * (4n * intervals + 2n * BigInt(index)), 5n * intervals);
    const quote = quotedMoney(rubles(price), "net", data.priceVatRate);
    const result = index * 2 === points - 1
      ? calculation : resultAtPrice(data, quote.priceNet, [], quote);
    return { price: result.priceNet, profit: result.profit, margin: result.margin, overheadCost: result.overheadCost };
  });
}
