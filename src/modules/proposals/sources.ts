import { calculate } from "../calculator/engine";
import { moneyMinor } from "../calculator/money";
import { reviewCalculationSnapshot } from "../calculator/snapshot";
import type { CalculationResult, CalculatorData, VatRate } from "../calculator/types";
import type { ProcurementData } from "../procurement/types";
import { inspectScenario } from "../procurement/domain";
import { createProposal } from "./defaults";
import type { ProposalData, Tax } from "./types";

/** Decimal half-up, including exponent-form Number strings; never binary toFixed rounding. */
export function sourcePrice(value: number): string {
  if (!Number.isFinite(value) || value < 0) throw new Error("Цена источника должна быть конечной неотрицательной суммой.");
  const minor = moneyMinor(value);
  if (minor > 100000000000000n) throw new Error("Цена источника превышает допустимый предел позиции КП.");
  return `${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;
}

/** Preserve a quoted unit's four legal digits for later quantity/discount edits.
 * Solver results and legacy computed prices have no entered unit and use cents. */
function transferUnitPrice(input:number, total:number) {
  const cents = sourcePrice(total);
  const decimal = String(input);
  return /^\d+\.\d{3,4}$/.test(decimal) && sourcePrice(input) === cents ? decimal : cents;
}

const taxFor = (rate: VatRate): Tax => rate === 0 ? {kind:"none"} : {kind:"vat",rate};

function calculationPrice(data: CalculatorData, result: CalculationResult) {
  const net = data.mode === "price-to-margin" && data.priceAmountType === "without-vat";
  return {
    price: data.mode === "price-to-margin"
      ? transferUnitPrice(data.proposedPrice, net ? result.priceNet : result.priceGross)
      : sourcePrice(result.priceGross),
    priceBasis: net ? "net" as const : "gross" as const,
    tax: taxFor(data.priceVatRate),
    gross: sourcePrice(result.priceGross),
    loss: result.profit < 0,
  };
}

export function proposalFromCalculator(data: CalculatorData, recordId?: string, wasUnsaved = true): ProposalData {
  const result = calculate(data);
  if (!result.valid || !Number.isFinite(result.priceGross) || result.priceGross <= 0) throw new Error("Проверьте расчёт и положительную цену перед созданием КП.");
  const { price, priceBasis, tax } = calculationPrice(data,result);
  const proposal = createProposal();
  return {
    ...proposal, title: data.name || "Коммерческое предложение",
    lines: [{ ...proposal.lines[0], title: data.name || "Услуги", unitPrice: price, priceBasis, tax }],
    source: { tool:"calculator", recordId, wasUnsaved, capturedAt:new Date().toISOString(),
      priceOrigin:priceBasis === "net" ? "Исходная цена без НДС" : "Текущая итоговая цена" },
  };
}

export type ProcurementPriceSource = {id:string; label:string; selected:boolean} & (
  | {available:true; price:string; priceBasis:"net"|"gross"; gross:string; tax:Tax; loss:boolean}
  | {available:false; issue:string; field:string}
);

export function procurementProposalPrices(data: ProcurementData): ProcurementPriceSource[] {
  const scenarios = data.participationScenarios.map((scenario): ProcurementPriceSource => {
    const row = { id:`scenario:${scenario.id}`, label:`Сценарий «${scenario.name}»${scenario.selected ? " · выбранный" : ""}`, selected:scenario.selected };
    const check = inspectScenario(scenario);
    if (!check.available) return {...row, ...check};
    const net = scenario.customerPriceNet != null;
    return {
      ...row, available:true,
      price:transferUnitPrice(scenario.customerPriceNet ?? scenario.customerPriceGross,
        net ? check.result.priceNet : check.result.priceGross),
      gross:sourcePrice(check.result.priceGross), priceBasis:net ? "net" : "gross",
      loss:check.result.profit < 0, tax:taxFor(scenario.vatRate as VatRate),
    };
  });
  const calculations = data.calculations.map((snapshot): ProcurementPriceSource => {
    const row = { id:`calculation:${snapshot.id}`, label:`Снимок расчёта «${snapshot.title}»`, selected:false };
    const check = reviewCalculationSnapshot(snapshot.snapshot);
    if (!check.available) return {...row, ...check};
    return { ...row, available:true, ...calculationPrice(check.data, check.result) };
  });
  return [...scenarios, ...calculations];
}

export function proposalFromProcurement(data: ProcurementData, sourceId: string, recordId?: string): ProposalData {
  const sources = procurementProposalPrices(data).filter(entry => entry.id === sourceId);
  if (sources.length !== 1) throw new Error("Выберите существующий сценарий или снимок расчёта. НМЦ автоматически не переносится.");
  const [source] = sources;
  if (!source.available) throw new Error(source.issue);
  const proposal = createProposal();
  return {
    ...proposal,title:data.name,recipient:{...proposal.recipient,name:data.customer},
    lines:[{...proposal.lines[0],title:data.subject,unitPrice:source.price,priceBasis:source.priceBasis,tax:source.tax}],
    source:{tool:"procurement",recordId,sourceRevision:String(data.revision),capturedAt:new Date().toISOString(),wasUnsaved:false,priceOrigin:source.label},
  };
}
