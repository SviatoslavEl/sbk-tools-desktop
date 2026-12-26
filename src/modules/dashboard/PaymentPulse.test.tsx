import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { paymentBenchmarkFixture } from "../payments/benchmark";
import { addDays } from "../payments/calendar";
import { calculatePayments } from "../payments/engine";
import { controlExample } from "../payments/fixture";
import { detailItems } from "../payments/selection";
import { PaymentPulse, paymentPulse } from "./PaymentPulse";

describe("Главная · графики контроля оплат", () => {
  it("оставляет сводку и выводит только выбранные показатели в заданном порядке", () => {
    const { records, operations, query } = controlExample();
    const receipts = calculatePayments(records, operations, query);
    const render = (visibleMeasures?: readonly string[]) =>
      renderToStaticMarkup(
        <PaymentPulse receipts={receipts} visibleMeasures={visibleMeasures} loading={false} error={false} go={() => {}} />,
      );
    const all = render();
    expect(all).toContain('data-count="3"');
    expect(all.indexOf("Поступило за месяц")).toBeLessThan(all.indexOf("Просрочено"));
    expect(all.indexOf("Просрочено")).toBeLessThan(all.indexOf("К получению за 30 дней"));
    const pair = render(["upcoming", "legacy", "turnover", "upcoming"]);
    expect(pair).toContain('aria-label="Открыть сводку"');
    expect(pair).toContain('data-count="2"');
    expect(pair.indexOf("К получению за 30 дней")).toBeLessThan(pair.indexOf("Поступило за месяц"));
    expect(pair).not.toContain("Просрочено");
    const single = render(["overdue"]);
    expect(single).toContain('data-count="1"');
    expect(single).toContain("Просрочено");
    expect(single).not.toContain("Поступило за месяц");
    expect(single).not.toContain("К получению за 30 дней");
    expect(render([])).toBe("");
    expect(render(["constructor", "legacy"])).toBe("");
  });
  it("сверяет движение с начала месяца, возраст долга и суммы при открытии каждого показателя", () => {
    const { records, operations, query } = controlExample();
    const s = calculatePayments(records, operations, { ...query, to: query.date });
    const { accumulated, ages, oldest, snapshot, due, next } = paymentPulse(s, "RUB");
    expect(accumulated.slice(-1)).toEqual([10_000_000]);
    expect(oldest).toBe(10);
    expect(ages[1].amount).toBe(22_000_000);
    expect(next).toBe("");
    const totals = {
      turnover: accumulated[accumulated.length - 1],
      overdue: ages.reduce((sum, b) => sum + b.amount, 0),
      upcoming: due.reduce((sum, v) => sum + v, 0),
    };
    for (const kind of ["turnover", "overdue", "upcoming"] as const) {
      expect(totals[kind]).toBe(snapshot.totals[0][kind]);
      expect(detailItems(snapshot, { kind, title: "" }).reduce((sum, r) => sum + r.amount, 0)).toBe(totals[kind]);
    }
  });
  it("считает 30 дней от текущего включительно при переходе через Новый год", () => {
    const { records, operations, query } = paymentBenchmarkFixture(1);
    records[0].payload.payments!.versions[0].lines.forEach((line, i) => {
      line.original = line.due = addDays(query.date, [0, 5, 6, 29, 30][i]);
    });
    const s = calculatePayments(records, operations, { ...query, to: query.date });
    const { due, next } = paymentPulse(s, "RUB");
    expect(next).toBe(query.date);
    expect(due).toEqual([12_000_000, 6_000_000, 0, 0, 6_000_000]);
    expect(due.reduce((a, b) => a + b, 0)).toBe(s.totals[0].upcoming);
  });
  it("оставляет в карточке и деталях только выбранную валюту", () => {
    const { records, operations, query } = paymentBenchmarkFixture(2);
    records[1].payload.payments!.versions[0].currency = "USD";
    records[1].payload.currency = "USD";
    operations
      .filter((op) => op.allocations[0].contractId === records[1].id)
      .forEach((op) => {
        op.currency = "USD";
      });
    const s = calculatePayments(records, operations, { ...query, to: query.date });
    expect(s.totals).toHaveLength(2);
    for (const currency of ["RUB", "USD"]) {
      const { snapshot, accumulated } = paymentPulse(s, currency);
      expect(snapshot.contracts).toHaveLength(1);
      expect(snapshot.totals[0].currency).toBe(currency);
      expect(accumulated.slice(-1)).toEqual([70_000_000]);
      expect(
        detailItems(snapshot, { kind: "turnover", title: "" }).every(({ c }) => c.currency === currency),
      ).toBeTruthy();
    }
    expect(renderToStaticMarkup(<PaymentPulse receipts={s} loading={false} error={false} />)).toContain(
      "Валюта показателей",
    );
  });
  it("не выдаёт неподтверждённое сальдо за оборот и поясняет отсутствие валюты", () => {
    const { records, query } = controlExample();
    const card = records[0].payload;
    delete card.payments;
    card.paidAmount = 2500;
    const render = (currency: string) => {
      card.currency = currency;
      const snapshot = calculatePayments(records, [], query);
      return renderToStaticMarkup(<PaymentPulse receipts={snapshot} loading={false} error={false} go={() => {}} />);
    };
    const missing = render("");
    expect(missing).toContain("Валюта не указана");
    expect(missing).toContain("Сверено 0 из 1");
    expect(missing).toContain('aria-label="Открыть сводку"');
    expect(missing).not.toMatch(/0,00|нет движения|₽/);
    const known = render("RUB");
    expect(known).toContain("Поступило за месяц · На сверку");
    expect(known).not.toContain("Пока нет движения");
  });
  it("показывает реальные платежи и отличает сверенный нулевой оборот от пропусков", () => {
    const { records, query, operations } = controlExample();
    const render = (ops: typeof operations) => renderToStaticMarkup(
      <PaymentPulse receipts={calculatePayments(records, ops, query)} loading={false} error={false} />,
    );
    expect(render([])).toContain("Поступило за месяц · 0,00");
    records[0].payload.payments!.reconciled = false;
    expect(render(operations).replace(/\s/g, "")).toContain("Поступилозамесяц·100000,00");
  });
  it("отличает отсутствие договоров от неподтверждённых и загрузки", () => {
    const { records, operations, query } = paymentBenchmarkFixture(1);
    const empty = calculatePayments([], [], query);
    expect(renderToStaticMarkup(<PaymentPulse receipts={empty} loading={true} error={false} />)).toContain(
      "Обновляем показатели",
    );
    expect(renderToStaticMarkup(<PaymentPulse receipts={empty} loading={false} error={false} />)).toContain(
      "добавления договоров",
    );
    records[0].payload.payments!.reconciled = false;
    const s = calculatePayments(records, operations, query);
    expect(renderToStaticMarkup(<PaymentPulse receipts={s} loading={false} error={false} />)).toContain("На сверку");
  });

  it("не называет компенсированные операции в один день отсутствием движения", () => {
    const { records, operations, query } = controlExample();
    const payment = operations[1];
    operations.push({ ...payment, id: "refund", refundOf: payment.id, reason: "Излишек",
      allocations: payment.allocations.map(a => ({ ...a, id: "refund-a" })) });
    const receipts = calculatePayments(records, operations, query);
    expect(receipts.totals[0].turnover).toBe(0);
    expect(detailItems(receipts, { kind: "turnover", title: "" })).toHaveLength(2);
    const html = renderToStaticMarkup(<PaymentPulse receipts={receipts} loading={false} error={false} />);
    expect(html).toContain("Поступления равны возвратам");
    expect(html).not.toContain("Пока нет движения");
  });

  it("поясняет нули при частичной сверке и не приписывает реестру отсутствие платежей", () => {
    const { records, query } = paymentBenchmarkFixture(2);
    records[1].payload.payments!.reconciled = false;
    for (const line of records[0].payload.payments!.versions[0].lines) {
      line.due = line.original = addDays(query.date, 40);
    }
    const render = () => renderToStaticMarkup(
      <PaymentPulse receipts={calculatePayments(records, [], query)} loading={false} error={false} />,
    );
    const html = render();
    expect(html).toContain("Сверено 1 из 2");
    expect(html).toContain("Данные неполные");
    expect(html).toContain("нет подтверждённых операций");
    expect(html).toContain("По сверенным договорам просрочек нет");
    expect(html).toContain("По сверенным договорам нет открытых платежей");
    expect(html).not.toMatch(/Пока нет движения|Нет открытых платежей со сроком/);
    records[1].payload.payments!.reconciled = true;
    expect(render()).not.toContain("Данные неполные");
  });
  it("предупреждает о несверенных договорах вне выбранной валюты, не меняя её показатели", () => {
    const { records, query } = paymentBenchmarkFixture(2);
    records[1].payload.currency = records[1].payload.payments!.versions[0].currency = "USD";
    records[1].payload.payments!.reconciled = false;
    const render = () => renderToStaticMarkup(
      <PaymentPulse receipts={calculatePayments(records, [], query)} loading={false} error={false} />,
    );
    const html = render();
    expect(html).toContain("Сверено 1 из 1");
    expect(html).toContain("Есть несверенные договоры в других группах");
    expect(html).not.toContain("Данные неполные");
    delete records[1].payload.payments;
    records[1].payload.currency = "";
    expect(render()).toContain("Есть несверенные договоры в других группах");
  });
});
