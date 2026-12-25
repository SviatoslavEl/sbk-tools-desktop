import { describe, expect, it } from "vitest";
import { calculate } from "../calculator/engine";
import { initialCalculatorData, migrateCalculatorData, newExpense, type CalculatorData } from "../calculator/types";
import { procurementWarnings, scenarioFinancials } from "../procurement/domain";
import { emptyProcurement, emptyScenario, normalizeProcurement, type ParticipationScenario } from "../procurement/types";
import { createProposalLine } from "./defaults";
import { priceProposal } from "./pricing";
import { procurementProposalPrices, proposalFromCalculator, proposalFromProcurement } from "./sources";
import { buildProposalPublic } from "./exportPublic";

const purchase = (...participationScenarios: ParticipationScenario[]) => normalizeProcurement(JSON.parse(JSON.stringify({
  ...emptyProcurement(), name: "Проверка расчётов", subject: "Услуги", customer: "Тестовый заказчик", nmc: 2_500_000, participationScenarios,
})));
const ok = { ...emptyScenario(), id: "ok", name: "Выбранный", customerPriceGross: 1_220_000, directCosts: 900_000, selected: true };
const calc = (changes: Partial<CalculatorData> = {}): CalculatorData => ({
  ...initialCalculatorData, mode: "price-to-margin", expenses: [], cost: 850_002.55,
  proposedPrice: 1_220_003.66, minMargin: 15, warningMargin: 20, ...changes,
});
const snapshot = (data: CalculatorData) => ({
  id: "test", title: data.name, sourceModule: "calculator" as const, sourceId: "calc", capturedAt: "2026-01-10", snapshot: { ...data },
});

describe("test.98 #18 · независимые источники КП", () => {
  it.each([false, true])("сохраняет выбор и сумму при обратном порядке %s", reverse => {
    const rows = [ok, { ...emptyScenario(), name: "Пустой" }, { ...emptyScenario(), name: "Нет ставки", hours: 10 }];
    const data = purchase(...(reverse ? rows.reverse() : rows));
    const prices = procurementProposalPrices(data);
    expect(prices).toHaveLength(3);
    expect(prices.find(row => row.id === "scenario:ok")).toMatchObject({available: true, price: "1220000.00"});
    for (const phrase of ["Себестоимость не подтверждена", "часовую ставку"]) {
      expect(prices.some(row => !row.available && row.issue.includes(phrase))).toBe(true);
      expect(procurementWarnings(data).some(issue => issue.includes(phrase))).toBe(true);
    }
    const proposal = proposalFromProcurement(data, "scenario:ok");
    expect(priceProposal(proposal.lines).totals.grossMinor).toEqual("122000000");
  });
  it("не подменяет выбранную ошибочную цену другой ценой или нулём", () => {
    const bad = { ...emptyScenario(), selected: true };
    const data = purchase(bad, { ...ok, selected: false });
    expect(() => proposalFromProcurement(data, "scenario:" + bad.id)).toThrow(/Себестоимость/);
    expect(proposalFromProcurement(data, "scenario:ok").lines[0].unitPrice).toBe("1220000.00");
    const broken = purchase(bad);
    broken.calculations.push({...snapshot(calc()), snapshot: {}});
    expect(procurementProposalPrices(broken).every(row => !row.available)).toBe(true);
    expect(() => proposalFromProcurement(broken,"calculation:test")).toThrow();
  });
});

describe("test.98 #19 · арифметика цены и границы", () => {
  it.each([[787000,22,17314000,96014000], [787000.25,22,17314006,96014031], [787004.70,5,3935024,82635494]] as const)(
    "%s без НДС %s%% · ввод, калькулятор, закупка, снимок и экспорт", (net, rate, vat, gross) => {
      const input = calc({ priceAmountType: "without-vat", proposedPrice: net, priceVatRate: rate, cost: 300_000 });
      const line = { ...createProposalLine(), unitPrice: String(net), priceBasis: "net" as const, tax: {kind: "vat" as const, rate} };
      const expected = priceProposal([line]).totals;
      expect(expected).toMatchObject({vatMinor:String(vat),grossMinor:String(gross)});
      expect(calculate(input)).toMatchObject({priceNet:net,outputVat:vat/100,priceGross:gross/100});
      const scenario = { ...ok, customerPriceNet: net, customerPriceGross: gross/100, vatRate: rate };
      const data = purchase(scenario);
      data.calculations.push(snapshot(input));
      expect(scenarioFinancials(scenario)).toMatchObject({priceNet:net,outputVat:vat/100});
      const cases = [proposalFromCalculator(input), proposalFromProcurement(data, "scenario:ok"), proposalFromProcurement(data,"calculation:test")];
      for (const proposal of cases) {
        expect(proposal.lines[0].priceBasis).toBe("net");
        expect(priceProposal(proposal.lines).totals).toEqual(expected);
        proposal.issuer.name="Тестовый исполнитель"; proposal.recipient.name="Тестовый заказчик";
        expect(buildProposalPublic(proposal).totals).toEqual(expected);
      }
    });
  it.each([true,false])("сохраняет четыре знака цены за единицу перед изменением количества, без НДС %s", net => {
    const unitPrice=1234.5678;
    const input=calc({priceAmountType:net?"without-vat":"with-vat", proposedPrice:unitPrice, cost:10});
    const scenario={...ok, customerPriceNet:net?unitPrice:undefined, customerPriceGross:net?calculate(input).priceGross:unitPrice};
    const data=purchase(scenario);
    data.calculations.push(snapshot(input));
    const direct={...createProposalLine(), quantity:"2.543216", unitPrice:String(unitPrice), discountPercent:"7.12",
      priceBasis:net?"net" as const:"gross" as const, tax:{kind:"vat" as const,rate:22 as const}};
    for (const draft of [proposalFromCalculator(input), proposalFromProcurement(data,"scenario:ok"), proposalFromProcurement(data,"calculation:test")]) {
      const line=draft.lines[0];
      expect(line.unitPrice).toBe(direct.unitPrice);
      expect(priceProposal([{...line,quantity:direct.quantity,discountPercent:direct.discountPercent}]).totals).toEqual(priceProposal([direct]).totals);
    }
  });
  it("не путает точную маржу 15% с результатом на копейку ниже минимума", () => {
    expect(calculate(calc())).toMatchObject({ priceNet: 1_000_003, margin:15, status:"warning" });
    expect(calculate(calc({ cost:850_002.56 }))).toMatchObject({status:"danger"});
    expect(calculate(calc({ proposedPrice:0 }))).toMatchObject({status:"danger"});
  });
  it("сохраняет включённый НДС, режим без НДС и цену за единицу", () => {
    for (const priceVatRate of [0,5,22] as const) {
      const input = calc({priceVatRate, proposedPrice: 4.77, cost: 0});
      const totals = priceProposal(proposalFromCalculator(input).lines).totals;
      expect(totals.grossMinor).toBe("477");
      expect(calculate(input).priceNet).toBe(Number(totals.netMinor)/100);
    }
    const lines = [ ...proposalFromCalculator(calc({ priceAmountType: "without-vat", proposedPrice:787000.25 })).lines,
      { ...createProposalLine(), priceBasis:"net" as const, unitPrice:"1234.5678", quantity:"2.5", discountPercent:"12.34", tax:{ kind:"vat" as const, rate:20 as const } } ];
    expect(priceProposal(lines).totals).toMatchObject({grossMinor:"96338698",vatMinor:"17368117",netMinor:"78970581"});
  });
});

const financing = calc({ financingEnabled:true, proposedPrice: 1_000_000, advancePercent:50, paymentDelayDays:30,
  annualFinancingRate:12, factoringEnabled:true, factoringCommissionPercent:1 });
const stages = [
  { id: "a", name:"Первый", sharePercent:50, delayDays:0, plannedDate:"", kind:"advance" as const },
  { id: "b", name:"Второй", sharePercent:50, delayDays:30, plannedDate:"", kind:"payment" as const },
];
const roundTrip = (data:CalculatorData) => migrateCalculatorData(JSON.parse(JSON.stringify(data)),true);
describe("test.98 #20 · финансирование", () => {
  it("даёт одинаковые 9 931,51 ₽ и объясняет комиссию на аванс", () => {
    const typed = roundTrip({...financing,paymentStages:stages});
    for (const data of [financing, typed]) {
      const result = calculate(data);
      expect(result.financingCost).toBe(9931.51);
      expect(result.financing).toMatchObject({interest:4931.51,commission:5000});
    }
    for (const extra of [{kind:"payment" as const},{chargeCommission:true}]) {
      const result = calculate(roundTrip({...typed,paymentStages:[{...stages[0],...extra},stages[1]]}));
      expect(result.financingCost).toBe(14931.51);
      expect(result.financing.stages[0].commission).toBe(5000);
    }
  });
  it("не выводит роль этапа из дня 0 или названия в старом графике", () => {
    const old = roundTrip({...financing,paymentStages:[{...stages[0],kind:undefined,name:"Аванс"},stages[1]]});
    expect(old.paymentStages[0].kind).toBeUndefined();
    expect(calculate(old).financingCost).toBe(14931.51);
    expect(calculate(old).issues.some(i=>i.field==="paymentStages" && !i.blocking)).toBe(true);
    const exempt = roundTrip({...financing,paymentStages:[stages[0],{...stages[1],chargeInterest:false,chargeCommission:false}]});
    expect(calculate(exempt).financingCost).toBe(0);
  });
  it("отделяет базу резерва с валютой от базы прямого расхода", () => {
    const result = calculate(calc({financingEnabled:true,cost:1_000_000,currencyComponentEnabled:true,exchangeRate:100,foreignAmount:10_000,
      expenses:[{ ...newExpense(), type:"percent",value:10 }], costGrowthReservePercent:10}));
    expect(result.expenseResults[0]).toMatchObject({baseAmount:1_000_000,amount:100_000});
    expect(result.financing).toMatchObject({reserveBase:2_000_000,reserve:200_000});
  });
});
describe("test.98 #21 · скрытый график", () => {
  it.each([50,80])("сохраняет %s%% при отключении без влияния на КП", sharePercent => {
    const off = roundTrip({...financing,financingEnabled:false,paymentStages:[{...stages[0],sharePercent}]});
    expect(calculate(off)).toMatchObject({valid:true,financingCost:0,priceGross:1_000_000});
    expect(proposalFromCalculator(off).lines[0].unitPrice).toBe("1000000.00");
    expect(calculate({...off,cost:-1}).valid).toBe(false);
    const on = roundTrip({...off,financingEnabled:true});
    expect(on.paymentStages[0].sharePercent).toBe(sharePercent);
    expect(calculate(on).issues).toContainEqual(expect.objectContaining({field:"paymentStages",blocking:true}));
    expect(()=>proposalFromCalculator(on)).toThrow();
    expect(calculate({...on,paymentStages:[{...on.paymentStages[0],sharePercent:100}]}).valid).toBe(true);
  });
});
