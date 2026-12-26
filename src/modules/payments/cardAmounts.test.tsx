import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceAccessProvider } from "../../lib/workspaceAccess";
import { buildPaymentWorkbook } from "./excel";
import { controlExample } from "./fixture";
import { calculatePayments } from "./engine";
import { ContractPayments } from "./ContractPayments";
import { contractLabel } from "./contractLabel";
import { CurrencyReview, currencyPanel } from "./CurrencyReview";
import { transferSummary } from "./Migration";
import { EMPTY_LEDGER } from "./store";

function example() {
  const { records, query } = controlExample();
  const r = records[0];
  Object.assign(r.payload, { payments: undefined, number: "№ № 0042", currency: "", paidAmount: 428.16 });
  const s = structuredClone(r);
  s.id = "second";
  s.payload.number = "X2";
  s.payload.paidAmount = 500;
  return calculatePayments([r, s], [], query);
}

describe("Исходные суммы без валюты", () => {
  it("убирает повторный знак только из подписи", () => {
    expect(contractLabel(" № № 0042 ")).toBe("Договор № 0042");
    expect(contractLabel(" № ")).toBe("Договор без номера");
    expect(example().contracts[0].terms.basis).toBe("Карточка договора № 0042");
    expect(example().contracts[0].record.payload.number).toBe("№ № 0042");
  });
  it("не объединяет разные суммы и не выдаёт их за оборот, сохраняет разрез XLSX и PDF", () => {
    const snapshot = example();
    const before = structuredClone(snapshot);
    const { missingCurrency, groups } = transferSummary(snapshot);
    expect(missingCurrency).toBe(2);
    expect(groups.size).toBe(0);
    const excel = buildPaymentWorkbook({ snapshot, mode: "manager", hidden: false });
    expect(excel.sections[0].rows[0].slice(3, 7)).toEqual([100000000, 42816, null, null]);
    expect(excel.sections[0].columns.slice(3, 5).every((c) => !c.sum)).toBe(true);
    expect(excel.turnover).toBe(0);
    const panel = currencyPanel(snapshot.contracts, false);
    expect(panel.rows.map((r) => r.values.paid)).toEqual([42816, 50000]);
    expect(currencyPanel(snapshot.contracts, true).rows[0].values).toEqual({ price: null, paid: null });
    const text = renderToStaticMarkup(<CurrencyReview contracts={snapshot.contracts} meeting={false} open={vi.fn()} />);
    expect(text).toContain("428,16");
    expect(text).not.toMatch(/₽|928,16/);
    expect(snapshot).toEqual(before);
  });
  it("оставляет панель неподвижной при обновлении, запрещает запись и не даёт прав наблюдателю", () => {
    const snapshot = example();
    const view = (editor: boolean, refreshing: boolean, meeting = false) => renderToStaticMarkup(
      <WorkspaceAccessProvider editor={editor} message="">
        <ContractPayments snapshot={snapshot} result={snapshot.contracts[0]} ledger={EMPTY_LEDGER} editable={!refreshing}
          refreshing={refreshing} meeting={meeting} commit={vi.fn()} onClose={vi.fn()} onContract={vi.fn()}
          onPay={vi.fn()} hidden={false} />
      </WorkspaceAccessProvider>
    );
    expect(view(true, false)).toContain("Указать валюту");
    expect(view(true, true)).toMatch(/<fieldset[^>]*disabled/);
    expect(view(false, true)).not.toContain("Указать валюту");
    expect(view(false, false)).toContain("По карточке 428,16");
    expect(view(false, false)).not.toMatch(/База Нет данных|Выставлено к оплате 0,00|Договор № №|₽/);
    expect(view(true, true, true)).not.toMatch(/<fieldset|428,16/);
  });
});
