import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { checkedPaymentExport } from "../contracts/paymentExport";
import { contractBalance } from "../contracts/validation";
import { PaymentPulse } from "../dashboard/PaymentPulse";
import { chartRows } from "./chartData";
import { calculatePayments, defaultPlan } from "./engine";
import { buildPaymentWorkbook } from "./excel";
import { controlExample } from "./fixture";
import { Journal, Register } from "./Journal";
import { Overview } from "./Overview";
import { overviewPanels, paymentReport } from "./paymentReport";
import { detailItems } from "./selection";
import type { Operation, Snapshot } from "./types";

vi.mock("../../hooks/useViewState", () => ({
  useViewState: (_key: string, value: unknown) => [value, vi.fn()],
}));

const cutoff = "2026-11-30";
function opening(amount = 50_000) {
  const { records, operations } = controlExample();
  const row = records[0];
  delete row.payload.payments;
  Object.assign(row.payload, {
    amount: 100_000,
    currency: "RUB",
    paidAmount: amount,
    date: "2026-09-10",
    paymentActualDate: "2026-10-12",
  });
  const plan = defaultPlan(row);
  plan.versions[0].approved = false;
  plan.legacy!.asOf = cutoff;
  plan.reconciled = true;
  plan.reconciledAt = cutoff;
  row.payload.payments = plan;
  const movement: Operation = {
    ...operations[1],
    amount: 1_000_000,
    date: "2026-12-05",
    allocations: [{ id: "part", contractId: row.id, amount: 1_000_000 }],
  };
  const snapshot = (date = cutoff, ops: Operation[] = []) =>
    calculatePayments(records, ops, { date, from: date.slice(0, 8) + "01", to: date });
  return { plan, records, movement, snapshot };
}

function views(snapshot: Snapshot) {
  const shared = { snapshot, open: vi.fn() };
  const plain = (html: string) =>
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/gu, " ")
      .trim();
  const summary = plain(
    renderToStaticMarkup(
      <Overview
        {...shared}
        currentPlan={false}
        monthly
        meeting={false}
        setCurrentPlan={vi.fn()}
        setMonthly={vi.fn()}
      />,
    ),
  );
  const home = plain(renderToStaticMarkup(<PaymentPulse receipts={snapshot} loading={false} error={false} />));
  const register = plain(renderToStaticMarkup(<Register {...shared} selected={[]} select={vi.fn()} />));
  const pdf = paymentReport(snapshot, overviewPanels(snapshot, false, true, false, false), false, [], false);
  const xlsx = buildPaymentWorkbook({ snapshot, mode: "full", hidden: false });
  const rows = (name: string) => xlsx.sections.find((s) => s.name === name)!.rows;
  const chart = chartRows(snapshot, "money", "contract", true, false)[0].values;
  return { summary, home, register, pdf, xlsx, rows, chart };
}

describe("Сальдо в реестре, сводке, графиках и выгрузке", () => {
  it.each([50_000, 100_000])("показывает %i рублей при черновике и исключает сальдо из оборота", (rubles) => {
    const s = opening(rubles).snapshot();
    const before = structuredClone(s);
    const { summary, home, register, pdf, xlsx, rows, chart } = views(s);
    for (const text of [summary, home, register]) {
      expect(text).toContain(rubles === 50_000 ? "50 000,00" : "100 000,00");
      expect(text).toContain("30.11.2026");
      expect(text).not.toMatch(/Поступления не сверены|Просрочено 0,00|Нет долгов/);
    }
    expect(summary).toContain("Сверено 1 из 1");
    expect(summary).toContain("Поступило за период 0,00");
    expect(home).toContain("Сверено 1 из 1");
    expect(register).toContain("График в черновике");
    expect(chart).toMatchObject({ paid: rubles * 100, remaining: null, overdue: null, turnover: 0 });
    expect(xlsx).toMatchObject({
      received: rubles * 100,
      paid: null,
      remaining: null,
      overdue: null,
      upcoming: null,
      turnover: 0,
    });
    expect(xlsx.coverage).toContain("Сверено 1 из 1");
    expect(xlsx.coverageNote).toContain("30.11.2026");
    expect(rows("Договоры")[0].slice(12, 18)).toEqual([rubles * 100, null, null, null, null, 0]);
    expect(rows("Договоры")[0].slice(28, 30)).toEqual([cutoff, "Черновик"]);
    expect(rows("Платежи")).toEqual([]);
    expect(rows("Распределения")).toEqual([]);
    expect(pdf.subtitle).toContain("Сверено 1 из 1");
    expect(pdf.subtitle?.replace(/\s/g, "")).toContain("Сначаладоговоров" + rubles + ",00");
    expect(pdf.panels[0].cards?.slice(1).map((card) => card.value)).toEqual(["—", "—", "—"]);
    expect(pdf.panels[1].rows.every((r) => r.values.amount == null)).toBe(true);
    expect(pdf.panels[1].rows.every((r) => !r.detail?.includes("платежей 0"))).toBe(true);
    expect(detailItems(s, { kind: "paid", title: "" })).toMatchObject([{ amount: rubles * 100, date: cutoff }]);
    expect(detailItems(s, { kind: "turnover", title: "" })).toEqual([]);
    expect(s).toEqual(before);
  });

  it("выгружает срез для реестра опыта, сохраняя исходные реквизиты, дату и сумму во входных данных", () => {
    const { records, movement } = opening();
    const before = structuredClone(records);
    const ledger = { revision: 1, operations: [movement], audit: [] };
    const id = records[0].id;
    for (const [date, paid, latest] of [
      [cutoff, 50_000, "2026-10-12"],
      ["2026-12-05", 60_000, movement.date],
    ] as const) {
      const { projected, selected } = checkedPaymentExport(before, { records, ledger }, [id], false, date);
      expect(selected[0]).toBe(records[0]);
      expect(projected[0].payload).toMatchObject({
        paidAmount: paid,
        paymentActualDate: latest,
        payments: { reconciledAt: cutoff },
      });
      expect(contractBalance(projected[0].payload, date)).toEqual({ outstanding: null, overpayment: null });
      expect(records).toEqual(before);
    }
  });

  it("предупреждает о непроверенном декабре и отделяет новую операцию от ноябрьской суммы", () => {
    const { movement, snapshot } = opening();
    const november = views(snapshot(cutoff, [movement]));
    expect(november.xlsx).toMatchObject({ received: 5_000_000, turnover: 0 });
    for (const date of ["2026-12-05", "2026-12-28"]) {
      const { home, summary, register, xlsx, rows, chart, pdf } = views(snapshot(date, [movement]));
      expect(chart).toMatchObject({ paid: 6_000_000, turnover: 1_000_000 });
      expect(xlsx).toMatchObject({ received: 6_000_000, turnover: 1_000_000 });
      expect(xlsx.timeline.reduce((v, b) => v + b.fact, 0)).toBe(1_000_000);
      expect(rows("Платежи")).toHaveLength(1);
      expect(rows("Договоры")[0][28]).toBe(cutoff);
      expect(pdf.panels[0].keys.find((k) => k.key === "fact")?.total).toBe(1_000_000);
      for (const text of [summary, home, register, xlsx.coverageNote, pdf.filters!.join(" ")]) {
        expect(text).toContain("30.11.2026");
        expect(text).toContain("01.12.2026");
      }
    }
  });

  it("вычитает заменённую часть из сальдо и включает в оборот только операции выбранного месяца", () => {
    const { movement, snapshot } = opening();
    const historical = {
      ...movement,
      id: "history",
      date: "2026-10-12",
      replacesOpening: true,
      allocations: [{ ...movement.allocations[0], id: "history-part" }],
    };
    const refund = {
      ...movement,
      id: "refund",
      date: "2026-12-10",
      refundOf: movement.id,
      amount: 250_000,
      allocations: [{ ...movement.allocations[0], id: "refund-part", amount: 250_000 }],
    };
    const ops = [historical, movement, refund];
    const november = views(snapshot(cutoff, ops));
    expect(november.xlsx).toMatchObject({ received: 5_000_000, turnover: 0 });
    expect(november.rows("Договоры")[0].slice(31)).toEqual([cutoff, 5_000_000, 4_000_000, 4_000_000]);
    const { xlsx, rows, pdf, chart } = views(snapshot("2026-12-28", ops));
    expect(xlsx).toMatchObject({ received: 5_750_000, turnover: 750_000 });
    expect(chart).toMatchObject({ paid: 5_750_000, turnover: 750_000 });
    expect(pdf.panels[0].keys.find((k) => k.key === "fact")?.total).toBe(750_000);
    expect(rows("Платежи")).toHaveLength(3);
    expect(rows("Платежи").filter((row) => row[14])).toHaveLength(1);
    expect(rows("Договоры")[0].slice(31)).toEqual([cutoff, 5_000_000, 4_000_000, 4_000_000]);
  });

  it("не приписывает неподтверждённое сальдо всей выборке", () => {
    const { records, snapshot } = opening();
    const second = structuredClone(records[0]);
    second.id = "unknown";
    delete second.payload.payments!.legacy!.asOf;
    records.push(second);
    const { summary, xlsx, rows } = views(snapshot());
    expect(summary).toContain("Сверено 1 из 2");
    expect(xlsx.received).toBe(5_000_000);
    expect(rows("Договоры")[1][12]).toBeNull();
    expect(rows("Договоры")[1][22]).not.toBe(rows("Договоры")[0][22]);
  });

  it("сводит поступления по всем договорам, но процент и остаток рассчитывает только по утверждённой базе", () => {
    const { records, plan, snapshot } = opening();
    const draft = structuredClone(records[0]);
    draft.id = "draft";
    records.push(draft);
    plan.versions[0].approved = true;
    const { summary, xlsx, rows, pdf } = views(snapshot());
    expect(xlsx).toMatchObject({ received: 10_000_000, paid: 0.5, remaining: 5_000_000, overdue: null });
    expect(xlsx.coverage).toContain("Сверено 2 из 2");
    expect(xlsx.coverageNote).toContain("Процент оплаты и остаток по 1 из 2");
    expect(summary).toContain("Процент оплаты и остаток по 1 из 2");
    expect(rows("Договоры").map((row) => row[9])).toEqual([0.5, null]);
    expect(pdf.panels[2].rows[2]).toMatchObject({ detail: expect.stringContaining("1 из 2"), values: { share: 50 } });
  });

  it("отличает подтверждённое отсутствие долга от невозможности расчёта", () => {
    const { plan, snapshot } = opening(100_000);
    const terms = plan.versions[0];
    terms.approved = true;
    plan.legacy!.allocations = [{ stageId: terms.stages[0].id, lineId: terms.lines[0].id, amount: 10_000_000 }];
    const { summary, home, xlsx, rows, chart } = views(snapshot());
    expect(xlsx).toMatchObject({ received: 10_000_000, paid: 1, remaining: 0, overdue: 0, upcoming: 0 });
    expect(summary).toContain("Просрочено 0,00");
    expect(home).toContain("Просрочено 0,00");
    expect(chart).toMatchObject({ paid: 10_000_000, remaining: 0, overdue: 0, upcoming: 0 });
    expect(rows("Договоры")[0].slice(12, 18)).toEqual([10_000_000, 0, 0, 0, 0, 0]);
  });

  it("показывает зачёт без создания платежа и даёт подсказку в пустом журнале", () => {
    const { plan, snapshot } = opening();
    const terms = plan.versions[0];
    terms.approved = true;
    plan.legacy!.allocations = [{ stageId: terms.stages[0].id, lineId: terms.lines[0].id, amount: 5_000_000 }];
    const s = snapshot();
    const { rows, xlsx } = views(s);
    expect(xlsx).toMatchObject({ paid: 0.5, remaining: 5_000_000, received: 5_000_000, turnover: 0 });
    expect(rows("Этапы")[0][14]).toBe(5_000_000);
    expect(rows("График")[0][12]).toBe(5_000_000);
    expect(rows("Распределения")[0].slice(6)).toEqual([null, cutoff, 5_000_000, "Входящее сальдо"]);
    expect(rows("Платежи")).toEqual([]);
    const html = renderToStaticMarkup(
      <Journal
        snapshot={s}
        all
        currency="RUB"
        ledger={{ revision: 1, operations: [], audit: [] }}
        open={vi.fn()}
        importFile={vi.fn()}
        migration={vi.fn()}
      />,
    );
    expect(html).toContain("без нового платежа");
  });
});
