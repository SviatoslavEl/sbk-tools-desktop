import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { calculatePayments } from "./engine";
import { buildPaymentWorkbook } from "./excel";
import { controlExample } from "./fixture";
import { Register } from "./Journal";
import { restrictedSnapshot } from "./privacy";
import type { Snapshot } from "./types";

const view = vi.hoisted(() => ({ sort: "overdue", reverse: false }));
vi.mock("../../hooks/useViewState", () => ({
  useViewState: (key: string) => [key === "payments.sort" ? view.sort : view.reverse, vi.fn()],
}));

function render(snapshot: Snapshot, edit = false, selected: string[] = []) {
  return renderToStaticMarkup(
    <Register
      snapshot={snapshot}
      select={vi.fn()}
      selected={selected}
      open={vi.fn()}
      pay={edit ? vi.fn() : undefined}
    />,
  );
}

function legacyCard() {
  const { records, query } = controlExample();
  const record = records[0];
  record.payload.payments = undefined;
  record.payload.currency = "";
  record.payload.number = "СБК/ДОГ/" + "00123456789".repeat(7);
  record.payload.customer = "АО «Учебный заказчик с длинным наименованием»";
  record.payload.paidAmount = 127_450.75;
  return { record, query };
}

describe("Контроль оплат, договоры и этапы", () => {
  it("разделяет номер и заказчика и показывает исходные суммы без фиктивной валюты и просрочки", () => {
    const { record, query } = legacyCard();
    const snapshot = calculatePayments([record], [], query);
    const before = structuredClone(snapshot);
    const html = render(snapshot, false, [record.id]);
    expect(html).toContain(`<span>${record.payload.number}</span><span>${record.payload.customer}</span>`);
    expect(html).toContain("Ближайший срок");
    expect(html).toContain("Уточнить валюту договора");
    expect(html).toContain("1 000 000,00<small>Из карточки");
    expect(html).toContain("Оплачено по карточке");
    expect(html).toContain('title="Для расчёта укажите валюту договора">Нет валюты</small>');
    expect(html).toContain("127 450,75");
    expect(html).toContain("отмечено 1");
    expect(html).not.toMatch(/Нет просроч|Без просрочек|₽|%|\+ Оплата/);
    expect(snapshot).toEqual(before);
    expect(snapshot.totals[0]).toMatchObject({ currency: "", checked: 0, base: 0, paid: 0, paidPct: null });
    expect(render(restrictedSnapshot(snapshot))).not.toMatch(/127 450,75|Учебный заказчик|СБК\/ДОГ/);
  });

  it("сортирует по видимой цене без перемешивания отметок и среза отчёта", () => {
    const { record, query } = legacyCard();
    const second = structuredClone(record);
    second.id = "second";
    second.payload.number = "B-002";
    second.payload.amount = 2_500_000;
    const snapshot = calculatePayments([record, second], [], query);
    const before = buildPaymentWorkbook({ snapshot, mode: "full", hidden: false });
    try {
      view.sort = "base";
      for (const reverse of [false, true]) {
        view.reverse = reverse;
        const html = render(snapshot, true, [record.id]);
        expect(html).toContain(`aria-sort="${reverse ? "ascending" : "descending"}"`);
        expect(html.indexOf("B-002") < html.indexOf(record.payload.number)).toBe(!reverse);
        expect(html).toContain(`aria-label="Отметить ${record.payload.number}" type="checkbox" checked=""`);
        expect(html).not.toContain('aria-label="Отметить B-002" type="checkbox" checked=""');
        expect(html).toContain("+ Оплата");
      }
    } finally {
      view.sort = "overdue";
      view.reverse = false;
    }
    expect(buildPaymentWorkbook({ snapshot, mode: "full", hidden: false })).toEqual(before);
  });

  it("подписывает три процента по отдельности и сохраняет раскрываемые этапы и сумму просрочки", () => {
    const { records, query, operations } = controlExample();
    const snapshot = calculatePayments(records, operations, query);
    const html = render(snapshot, true);
    expect(html).toContain("<dt>Выполнено</dt><dd>70%</dd>");
    expect(html).toContain("<dt>Принято</dt><dd>40%</dd>");
    expect(html).toContain("<dt>Оплачено</dt><dd>30%</dd>");
    expect(html).toContain("Этапы · 2");
    expect(html).toContain("Просрочено · 1");
    expect(html).toContain("220 000,00");
    expect(html).toContain("срок 15.12.2026");
    expect(html).toContain("Оплачено с начала договора");
    expect(html).toContain("300 000,00");
    expect(html).toContain('title="Просрочка рассчитана только по известным срокам">По известным срокам</small>');
    expect(html).not.toContain("Оплачено по карточке");
  });

  it("не выдаёт неподтверждённое нулевое сальдо за оплату и не показывает закрытые данные", () => {
    const { record, query } = legacyCard();
    record.payload.paidAmount = 0;
    record.payload.discloseAmount = false;
    const snapshot = calculatePayments([record], [], query);
    expect(render(snapshot)).not.toContain("Оплачено по карточке");
    expect(render(restrictedSnapshot(snapshot))).not.toContain(record.payload.number);
    expect(render(restrictedSnapshot(snapshot))).toContain("Нет договоров");
  });
});
