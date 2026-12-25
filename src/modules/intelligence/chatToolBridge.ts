import { MAX_AMOUNT } from "../calculator/amount";
import { createContext } from "react";
import { initialCalculatorData, vatRates, type CalculationResult, type CalculatorData, type VatRate } from "../calculator/types";
import { scannerSourceType } from "../scanner/scannerSource";
import type { SearchTool } from "../search";
import { parseRegistryRequest } from "../search/registryQuery";
export { parseRegistryRequest, type RegistryRequest } from "../search/registryQuery";
import type { ChatExchange, ChatFileReference } from "./chatModel";

export interface ChatScan {
  threadId: string;
  inputPath: string;
  expectedSha256?: string;
  onReturnFile: (threadId: string, file: ChatFileReference) => Promise<void>;
}
export const ChatToolContext = createContext<{
  openRecord: (tool: SearchTool | "archive", id?: string) => void;
  openScanner: (request: ChatScan) => void;
} | null>(null);

/** Only actual attachments are eligible. Neither answers nor pasted paths confer file access. */
export function chatScannerFiles(files: readonly ChatFileReference[], exchanges: readonly ChatExchange[]) {
  const result = new Map<string, ChatFileReference>();
  for (const file of [...files, ...[...exchanges].reverse().flatMap((exchange) => exchange.fileReferences || [])]) {
    if (!scannerSourceType(file.path) || !/^[0-9a-f]{64}$/iu.test(file.sha256) || result.has(file.path)) continue;
    result.set(file.path, file);
  }
  return [...result.values()];
}

export function searchFromChat(message: string) {
  const parsed = parseRegistryRequest(message);
  if (parsed) return parsed.query;
  const request = message.trim().replace(/^(?:пожалуйста,?\s*)?(?:найди(?:те)?|поищи(?:те)?|покажи(?:те)?|отыщи(?:те)?)\s+/iu, "");
  const quoted = /[«"]([^»"]{1,160})[»"]/u.exec(request);
  if (quoted) return quoted[1];
  if (request.length > 160) return "";
  return request.replace(/^(?:в (?:базе|реестрах?)\s+)?(?:(?:договор|закупк|сотрудник|контрагент|компани|расч[её]т|сертификат)[а-я]*\s+)?(?:по\s+)?(?:инн\s*)?№?\s*/iu, "")
    .replace(/[?.!]$/u, "").trim();
}

export type ChatCalculatorValues = {
  cost: string;
  price: string;
  target: string;
  mode: CalculatorData["mode"];
  targetType: CalculatorData["targetType"];
  vatRate: VatRate | "";
  priceType: CalculatorData["priceAmountType"];
};

// Keep numbers adjacent to an explicit business label. A contract number, a
// date or an unlabelled amount in the assistant's reply is not a cost.
const labeledAmount = /(?:^|[^\p{L}\d])(?<label>себестоимост[ьи]|затрат(?:ы|а|ах|ов)|расход(?:ы|а|ах|ов)|цен[аеу]|предложени[ея]|нмцк?|марж[ауи]|наценк[ауи])(?:\s+(?<tax>с|без)\s+ндс(?:\s*\d{1,2}\s*%)?)?[\s:=—–]*(?<amount>\d(?:[\d \u00a0\u202f]*\d)?(?:[.,]\d+)?)(?:\s*(?<scale>млн|тыс|миллион(?:а|ов)?|тысяч[аи]?))?(?![\d.,]\d)/giu;
const decimal = (raw: string) => Number(raw.replace(/\s/gu, "").replace(",", "."));

export function chatCalculationValues(messages: readonly string[]): ChatCalculatorValues {
  const result: ChatCalculatorValues = { cost: "", price: "", target: "", targetType: "margin", mode: "price-to-margin", vatRate: "", priceType: "with-vat" };
  for (const message of messages) {
    for (const hit of message.matchAll(labeledAmount)) {
      const { label, amount, scale, tax } = hit.groups!;
      const suffix = message.slice(hit.index! + hit[0].length);
      const value = decimal(amount) * (/^м/iu.test(scale) ? 1_000_000 : /^т/iu.test(scale) ? 1_000 : 1);
      const forMargin = /^(марж|наценк)/iu.test(label);
      if (!Number.isFinite(value) || (!forMargin && /^\s*%/u.test(suffix))) continue;
      if (/^(?:\s*(?:USD|EUR|CNY|доллар|евро|юан|[$€¥]|млрд|миллиард)|[./-]\d)/iu.test(suffix)) continue;
      if (forMargin) {
        result.mode = "margin-to-price";
        result.targetType = /^марж/iu.test(label) ? "margin" : "markup";
        result.target = String(value);
      } else if (/^(себестоим|затрат|расход)/iu.test(label)) {
        // This form explicitly asks for a net cost. Never treat a gross
        // cost as a net one or silently infer an input VAT deduction.
        const gross = tax || /^\s*(?:₽|руб\.?|рублей)?\s*(с|без)\s+ндс/iu.exec(suffix)?.[1];
        result.cost = /^с$/iu.test(gross || "") ? "" : String(value);
      } else {
        result.mode = "price-to-margin";
        result.price = String(value);
        const priceTax = tax || /^\s*(?:₽|руб\.?|рублей)?\s*(с|без)\s+ндс/iu.exec(suffix)?.[1];
        result.priceType = /^без$/iu.test(priceTax || "") ? "without-vat" : "with-vat";
      }
    }
    for (const hit of message.matchAll(/ндс\s*[:=]?\s*(\d{1,2})\s*%/giu)) {
      const vat = Number(hit[1]) as VatRate;
      result.vatRate = vatRates.includes(vat) ? vat : "";
    }
  }
  return result;
}

export function calculatorInput(values: ChatCalculatorValues): CalculatorData | undefined {
  const amount = (text: string) => /^\d{1,13}(?:[.]\d{1,2})?$/u.test(text) && Number(text) <= MAX_AMOUNT;
  if (!amount(values.cost) || values.vatRate === "" || !vatRates.includes(values.vatRate)) return;
  if (values.mode === "price-to-margin") {
    if (!amount(values.price) || Number(values.price) <= 0) return;
  } else if (!amount(values.target) || Number(values.target) > (values.targetType === "margin" ? 99 : 10_000) || Number(values.cost) <= 0) return;
  return { ...initialCalculatorData, name: "Расчёт из чата", expenses: [], cost: Number(values.cost), mode: values.mode,
    proposedPrice: values.mode === "price-to-margin" ? Number(values.price) : 0, priceAmountType: values.priceType,
    targetType: values.targetType, targetValue: values.mode === "margin-to-price" ? Number(values.target) : 0,
    priceVatRate: values.vatRate };
}

export function calculationMessage(result: CalculationResult, vat: VatRate) {
  if (!result.valid || ![result.priceGross, result.priceNet, result.fullCosts, result.profit, result.margin].every(Number.isFinite)) {
    throw new Error("Проверьте параметры расчёта перед возвратом в чат.");
  }
  const format = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
  const amount = (n: number) => format.format(n) + " ₽";
  return [
    "Калькулятор СБК",
    `Цена с НДС ${vat}% — ${amount(result.priceGross)}`,
    `Цена без НДС — ${amount(result.priceNet)}`,
    `Полные затраты — ${amount(result.fullCosts)}`,
    ...(result.overheadCost > 0 ? [`В том числе косвенные расходы — ${amount(result.overheadCost)}`] : []),
    `Прибыль — ${amount(result.profit)}`,
    `Маржа — ${format.format(result.margin)}%`,
  ].join("\n");
}
