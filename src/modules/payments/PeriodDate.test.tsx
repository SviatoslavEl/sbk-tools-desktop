import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PeriodDate } from "./PeriodDate";

describe("Период отчёта об оплатах", () => {
  it.each([
    ["2026-12-25", "25.12.2026"],
    ["2026-01-05", "05.01.2026"],
    ["2028-02-29", "29.02.2028"],
  ])("показывает %s в формате таблицы и сохраняет ISO в календаре", (value, formatted) => {
    const html = renderToStaticMarkup(
      <PeriodDate label="На дату" timeZone="Europe/Moscow" value={value} onChange={vi.fn()} />,
    );
    expect(html).toContain("Часовой пояс расчёта · Europe/Moscow");
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html).toContain(`type="date" lang="ru-RU" value="${value}"`);
    expect(html).toContain(`<span aria-hidden="true">${formatted}</span>`);
  });

  it.each(["", "2026-12-", "2026-02-29"])("не перекрывает ввод незавершённой или ошибочной даты %s", (value) => {
    const html = renderToStaticMarkup(<PeriodDate label="Период с" value={value} onChange={vi.fn()} />);
    expect(html).toContain('type="date"');
    expect(html).not.toContain("<span");
  });
});
