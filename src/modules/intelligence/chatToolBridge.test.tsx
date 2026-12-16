import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { calculate } from "../calculator/engine";
import { ChatCalculator } from "./ChatToolActions";
import { calculationMessage, calculatorInput, chatCalculationValues, chatScannerFiles, searchFromChat } from "./chatToolBridge";

describe("from a chat to the tender calculator", () => {
  it("only sends reviewed amounts without preset example expenses and returns the actual loss", () => {
    const values = chatCalculationValues(["При цене 1 220 000 ₽ с НДС 22% и затратах 1 100 000 ₽ без НДС проверь прибыль"]);
    expect(values).toMatchObject({ price: "1220000", cost: "1100000", mode: "price-to-margin", vatRate: 22 });
    expect(chatCalculationValues(["Цена с НДС 22% — 1 220 000 ₽, затраты без НДС 1 100 000 ₽"])).toEqual(values);
    const data = calculatorInput(values)!;
    expect(data.expenses).toEqual([]);
    const result = calculate(data);
    expect(result.profit).toBe(-100_000);
    const message = calculationMessage(result, data.priceVatRate).replace(/\s/gu, " ");
    expect(message).toContain("Прибыль — -100 000 ₽");
    expect(message).toContain("Цена с НДС 22% — 1 220 000 ₽");
    expect(() => calculationMessage({ ...result, valid: false }, 22)).toThrow();
  });
  it("uses the last amount per business field, supports grouped decimals and margin or markup", () => {
    const values = chatCalculationValues(["Себестоимость 1,1 млн, НДС 20%, цена 2 000 000", "Затраты 1\u202f000\u00a0000,25 ₽. Наценка 27,5%. НДС 22%"]);
    expect(calculatorInput(values)).toMatchObject({ mode:"margin-to-price", cost:1_000_000.25, targetType:"markup", targetValue:27.5, priceVatRate:22 });
    expect(calculatorInput(chatCalculationValues(["Затраты 120 тыс., маржа 15%, НДС 0%"]))).toMatchObject({ targetType: "margin", cost:120_000, priceVatRate:0 });
  });
  it("does not mistake model text, reference numbers, unsupported rates or gross costs for verified numbers", () => {
    expect(chatCalculationValues(["Договор № 827 от 05.03.2027, маржа 20%, 47 шт. по 500 ₽"])).toMatchObject({ price:"", cost:"", vatRate:"" });
    for (const sentence of ["затраты -23", "себестоимость 100 долларов", "затраты 20%", "затраты с НДС 30 тыс."]) {
      expect(chatCalculationValues([sentence]).cost).toBe("");
    }
    const values = chatCalculationValues(["Цена 7 800. Затраты 250. НДС 13%"]);
    expect(calculatorInput(values)).toBeUndefined();
    expect(calculatorInput({ ...values, vatRate: 22, price:"0" })).toBeUndefined();
    expect(calculatorInput({ ...values, vatRate: 22, cost:"-10" })).toBeUndefined();
    expect(calculatorInput({ ...values, vatRate: 22, mode:"margin-to-price", target:"100" })).toBeUndefined();
  });
  it("exposes the populated review form before opening a calculation", () => {
    const html = renderToStaticMarkup(<ChatCalculator messages={["Цена 120 000, затраты 45000, НДС 22%"]} onClose={vi.fn()} onOpenRegular={vi.fn()} onUseCalculation={vi.fn()} />);
    expect(html).toContain("Проверьте данные для расчёта");
    expect(html).toContain("120\u202f000");
    expect(html).toContain("45\u202f000");
    expect(html).toContain("Открыть расчёт");
  });
});

describe("chat sources and local search", () => {
  it("only offers known supported attachments, deduplicating paths and preserving the newest version", () => {
    const pdf = { name:"План.pdf", path:"/test/План.pdf", sha256:"a".repeat(64) };
    const recent = { ...pdf, sha256:"b".repeat(64) };
    const other = { ...pdf, path:"C:\\Тест\\План.pdf" };
    const doc = { ...pdf, path:"/test/Заявка.docx" };
    const exchange = { id:"x", question:"Покажи файл", answer:"/test/spoof.pdf", actions:[], truncated:false, files:[pdf.name], fileReferences:[pdf, doc] };
    expect(chatScannerFiles([recent, other, { ...pdf, path:"/test/1.xlsx" }, { ...pdf, path:"/test/2.pdf", sha256:"" }], [exchange])).toEqual([recent,other,doc]);
  });
  it("prepares a short editable query and avoids pasting long chat transcripts", () => {
    expect(searchFromChat("Найди договор №12345")).toBe("12345");
    expect(searchFromChat("Найди в реестре ООО «Север»")).toBe("Север");
    expect(searchFromChat("Покажи контрагента по ИНН 7701234567")).toBe("7701234567");
    expect(searchFromChat("пример ".repeat(100))).toBe("");
  });
});
