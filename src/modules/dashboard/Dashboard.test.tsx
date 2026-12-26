import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "./Dashboard";
import { moveBlock, standardLayout } from "./layout";
import { controlExample } from "../payments/fixture";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import { emptyProcurement } from "../procurement/types";
import { scheduledWorkspaceRefresh } from "../../lib/workspaceRefresh";

const state = vi.hoisted(() => ({ stale: "", loading: false, error: null as string | null, records: {} as Record<string, unknown[]>,
  effects: [] as Array<() => (() => void) | void>, workspace: vi.fn(), draft: vi.fn() }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useEffect: (run: () => (() => void) | void) => { state.effects.push(run); },
}));
vi.mock("../../lib/networkDiagnostics", () => ({ networkAccessIsPaused: () => !!state.stale }));
vi.mock("../../lib/storage", () => ({ getWorkspaceInfo: state.workspace, readDraft: state.draft }));
vi.mock("../../hooks/useRecords", () => ({ useRecords: (module: string) => ({ ...state, stale: state.stale === module, records: state.records[module] || [] }) }));

describe("dashboard overview", () => {
  beforeEach(() => { state.stale = ""; state.loading = false; state.error = null; state.records = {}; state.effects = []; });
  it("keeps polling workspace metadata while a slow calculator draft read finishes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
    state.workspace.mockReset().mockResolvedValue(null);
    state.draft.mockReset().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(null), 61_000)));
    const cleanup: Array<() => void> = [];
    try {
      renderToStaticMarkup(<Dashboard />);
      for (const effect of state.effects) { const stop = effect(); if (stop) cleanup.push(stop); }
      const timer = setInterval(() => window.dispatchEvent(scheduledWorkspaceRefresh()), 15_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.draft).toHaveBeenCalledOnce();
      expect(state.workspace).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(state.draft).toHaveBeenCalledTimes(2);
      cleanup.forEach(stop => stop());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(state.workspace).toHaveBeenCalledTimes(6);
      clearInterval(timer);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it("shows only the selected sections and tiles in their saved order", () => {
    const html = renderToStaticMarkup(<Dashboard onNavigate={vi.fn()} calendar={<section>Мой календарь</section>} layout={{
      ...moveBlock(standardLayout, "calendar", 0),
      hidden: ["tasks", "payments", "storage"],
      items: { ...standardLayout.items, registries: ["staff"], shortcuts: ["proposals"], alerts: ["requirements"] },
    }} />);
    expect(html).toContain("Мой календарь");
    expect(html.indexOf("Мой календарь")).toBeLessThan(html.indexOf('aria-label="Открыть: Сотрудники"'));
    expect(html).toContain("Подготовить КП по шаблону");
    expect(html).toContain("Открытые требования");
    expect(html).toContain("Без событий: 1 из 1");
    expect(html).not.toMatch(/Рабочая очередь|Контроль оплат|Подобрать команду|Черновик расчёта|Открыть: Договоры|Хранилище/);
  });
  it("skips a hidden calendar and does not poll hidden storage or drafts", () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
    state.workspace.mockReset().mockResolvedValue(null);
    state.draft.mockReset().mockResolvedValue(null);
    const cleanup: Array<() => void> = [];
    try {
      const html = renderToStaticMarkup(<Dashboard onNavigate={vi.fn()} calendar={<section>Мой календарь</section>}
        layout={{...standardLayout, hidden: standardLayout.order.filter(id => id !== "shortcuts")}} />);
      for (const effect of state.effects) { const stop = effect(); if (stop) cleanup.push(stop); }
      window.dispatchEvent(scheduledWorkspaceRefresh());
      expect(state.workspace).not.toHaveBeenCalled();
      expect(state.draft).not.toHaveBeenCalled();
      expect(html).not.toContain("Мой календарь");
      expect(html).toContain("Быстрые действия");
    } finally { cleanup.forEach(stop => stop()); vi.unstubAllGlobals(); }
  });
  it("offers real navigation actions with accessible text", () => {
    const html = renderToStaticMarkup(<Dashboard onNavigate={vi.fn()} onOpenBackups={vi.fn()} />);
    expect(html).toContain("Состояние резервных копий");
    expect(html).toContain("Управление резервными копиями");
    expect(html).toContain("Подготовить документ");
    expect(html).toContain("Подобрать опыт");
    expect(html).toContain("Подобрать команду");
    expect(html).toContain('aria-label="Открыть: Договоры"');
    expect(html).toContain("Нет событий");
  });
  it("does not report empty registries as verified while loading", () => {
    state.loading = true;
    const html = renderToStaticMarkup(<Dashboard />);
    expect(html).toContain("Обновляем данные…");
    expect(html).not.toContain("Нет событий");
  });
  it("shows read errors instead of reassuring zero-event messages", () => {
    state.error = "Тестовый отказ чтения";
    const html = renderToStaticMarkup(<Dashboard />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Проверьте доступ к данным");
    expect(html).not.toContain("Нет событий");
  });
  it("places actionable overdue procurement before stats without empty alert cards", () => {
    state.records.procurement = [{ id: "target-procurement", title: "Просроченная закупка", archived: false, createdAt: "2020-01-01", updatedAt: "2020-01-01", payload: { ...emptyProcurement(), name: "Просроченная закупка", submissionDeadline: "2020-01-01", responsible: "Петров" } }];
    const html = renderToStaticMarkup(<Dashboard onNavigate={vi.fn()} />);
    expect(html).toContain('aria-label="Проверить подачу заявки — Просроченная закупка"');
    expect(html).toContain("Ответственный: Петров");
    expect(html.indexOf('aria-label="Рабочая очередь"')).toBeLessThan(html.indexOf('aria-label="Реестры рабочей папки"'));
    expect(html).not.toContain('class="surface dashboard-card');
    expect(html).toContain("Без событий:");
  });

  it("не объявляет отсутствие событий и нулевой реестр при недоступном источнике без снимка", () => {
    state.stale = "contract-experience";
    const html = renderToStaticMarkup(<Dashboard />);
    expect(html).toContain("Проверьте доступ к данным");
    expect(html).toContain("Не удалось получить данные договоров");
    expect(html).not.toMatch(/Нет событий|Без событий|после добавления договоров/);
    expect(html).toContain("<small>Договоры</small><strong>—</strong>");
    expect(html).toContain("<small>Сотрудники</small><strong>0</strong>");
    state.stale = "";
    expect(renderToStaticMarkup(<Dashboard />)).toContain("Без событий: 7 из 7");
  });
  it("не считает отсутствие просрочек подтверждённым при неполной сверке", () => {
    const { records } = controlExample();
    delete records[0].payload.payments;
    records[0].payload.currency = "";
    records[0].payload.paymentPlannedDate = "";
    state.records["contract-experience"] = records;
    const html = renderToStaticMarkup(<Dashboard layout={{ ...standardLayout, hidden: ["payments"],
      items: { ...standardLayout.items, alerts: ["overdue"] } }} />);
    expect(html).not.toMatch(/Без событий|Нет событий/);
    expect(html).toContain("Есть несверенные договоры");
  });
  it("оставляет одно предупреждение рядом со сверкой, а при скрытой сводке предупреждает об очереди", () => {
    const { records } = controlExample();
    records[0].payload.payments!.reconciled = false;
    state.records["contract-experience"] = records;
    const visible = renderToStaticMarkup(<Dashboard />);
    expect(visible).toMatch(/Сверено 0 из 1.*Данные неполные.*На сверку/);
    expect(visible).not.toContain("Есть несверенные договоры");
    for (const payments of [[], ["obsolete"]]) {
      const html = renderToStaticMarkup(<Dashboard layout={{ ...standardLayout,
        items: { ...standardLayout.items, payments } }} />);
      expect(html).toContain("Есть несверенные договоры");
      expect(html).not.toContain("Контроль оплат");
    }
  });
  it("убирает прежний сертификат из очереди и напоминаний после продления, сохраняя исходные документы", () => {
    const old = { ...emptyStaffDocument(), name: "Исторический", expiresDate: "2020-12-10" };
    const current = { ...emptyStaffDocument(), name: "Действующий", renewalOf: old.id, expiresDate: "2099-12-10" };
    const documents = [old];
    state.records.staff = [{ id: "staff", payload: { ...emptyStaff(), fullName: "Сотрудник", documents } }];
    const render = () => renderToStaticMarkup(<Dashboard onNavigate={vi.fn()} />);
    const initial = render();
    expect(initial).toContain("Обновить документ: Исторический");
    expect(initial).toContain("Сотрудник: Исторический");
    documents.push(current);
    expect(render()).not.toContain("Исторический");
    current.expiresDate = "2021-12-10";
    const updated = render();
    expect(updated).toContain("Обновить документ: Действующий");
    expect(updated).toContain("Сотрудник: Действующий");
    expect(updated).not.toContain("Исторический");
    expect(documents).toHaveLength(2);
  });
});
