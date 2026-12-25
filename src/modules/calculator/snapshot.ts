import { calculate } from "./engine";
import { migrateCalculatorData, vatRates } from "./types";
import { MAX_AMOUNT } from "./amount";

/** Quote only actual saved inputs. Interactive migration defaults do not prove a price. */
export function reviewCalculationSnapshot(snapshot: Record<string,unknown>) {
  const fail = (field:string, issue:string) => ({available:false as const,field,issue});
  try {
    if (!snapshot || !Number.isFinite(snapshot.cost) || !Array.isArray(snapshot.expenses)) {
      return fail("cost", "В снимке отсутствует себестоимость или список расходов. Откройте расчёт и обновите снимок.");
    }
    if (!vatRates.some(rate=>rate === snapshot.priceVatRate)) {
      return fail("priceVatRate","Проверьте ставку НДС в исходном расчёте.");
    }
    if (snapshot.mode === "price-to-margin") {
      if (!Number.isFinite(snapshot.proposedPrice) || !["with-vat","without-vat"].includes(String(snapshot.priceAmountType)))
        return fail("proposedPrice","В снимке не подтверждены цена и её налоговая база.");
    } else if (snapshot.mode !== "margin-to-price" || !Number.isFinite(snapshot.targetValue) || !["margin","markup"].includes(String(snapshot.targetType))) {
      return fail("targetValue","Проверьте режим и целевой показатель в исходном расчёте.");
    }
    const data = migrateCalculatorData(snapshot, true);
    const result = calculate(data);
    const problem = result.issues.find(i=>i.blocking);
    if (problem) return fail(problem.field ?? "cost",problem.message);
    if (!Number.isFinite(result.priceGross) || result.priceGross <= 0 || result.priceGross > MAX_AMOUNT)
      return fail("proposedPrice","Подтвердите положительную итоговую цену в пределах 1 000 000 000 000 ₽.");
    return { available:true as const, data, result };
  } catch (reason) {
    return fail("cost",reason instanceof Error ? reason.message : "Проверьте исходные данные снимка.");
  }
}
