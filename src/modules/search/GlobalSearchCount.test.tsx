import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GlobalSearch } from "./GlobalSearch";
import { recordEntry, type SearchEntry } from "./index";
import { parseRegistryRequest } from "./registryQuery";

// Render the real status text without opening a modal, reading a workspace or
// running async effects. Only the loaded index state is supplied by this test.
const state = vi.hoisted(() => ({ count: 0, cursor: 0, entries: undefined as SearchEntry[] | undefined }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const slot = state.cursor++;
    if (slot === 3) return [state.entries ?? Array.from({ length: state.count }, (_, index): SearchEntry => ({ id: `qa-${index}`, title: `Карточка QA ${index}`, tool: "contracts", archived: false, fields: [], updatedAt: "" })), vi.fn()];
    if (slot === 5) return [false, vi.fn()];
    return [initial, vi.fn()];
  },
}));
vi.mock("../../components/Dialog", () => ({ Dialog: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../lib/networkDiagnostics", () => ({ useNetworkAccess: () => ({ phase: "connected" }), networkAccessIsPaused: () => false }));
vi.mock("../../lib/storage", () => ({ listRecords: vi.fn(), readDraft: vi.fn() }));

beforeEach(() => { state.cursor = 0; state.count = 0; state.entries = undefined; });

describe("chat registry dialog", () => {
  it("orders the registry selector like the workspace without adding unindexed tools", () => {
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()} />);
    const options = html.match(/<select[^>]*>(.*?)<\/select>/)?.[1] ?? "";
    expect([...options.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1])).toEqual([
      "all", "procurement", "calculator", "proposals", "counterparties", "staff", "contracts",
    ]);
  });

  it("prefills the registry and offers an explicit draft action only for shareable hits", () => {
    state.entries = ["Иванов", "Петров", "Сидоров"].map((title, i) => recordEntry({
      id: String(i), title, createdAt: "", updatedAt: "", archived: false,
      payload: { disclosureAllowed: i !== 1, notes: "Служебное поле", skills: ["CISA"],
        documents: [{ category: "certificate", name: "CISA", unlimited: i !== 2, expiresDate: "2019-01-01" }] },
    }, "staff"));
    const insert = vi.fn();
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()} onUseExcerpt={insert}
      initialRequest={parseRegistryRequest("У кого есть действующий сертификат CISA?")} />);
    expect(html).toContain('value="CISA"');
    expect(html).toContain('value="staff" selected');
    expect(html).toContain('value="active-certificate" selected');
    expect(html).toContain("Найдено: 2.");
    expect(html).toContain("Вставить в чат фрагмент «Иванов»");
    expect(html).toContain("Петров");
    expect(html).toContain("Есть ограничения на раскрытие");
    expect(html).not.toContain("Вставить в чат фрагмент «Петров»");
    expect(html).not.toContain("Сидоров");
    expect(html).not.toContain("Служебное поле");
    expect(insert).not.toHaveBeenCalled();
  });

  it("explains incomplete INN rather than treating it as a valid empty result", () => {
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()}
      initialRequest={parseRegistryRequest("Найди контрагента по ИНН 770")} />);
    expect(html).toContain("Введите 10 или 12 цифр ИНН.");
    expect(html).not.toContain("Совпадений нет");
  });
});

describe("global search index count wording", () => {
  it("убирает только визуальный повтор под заголовком группы, сохраняя раздел в имени кнопки", () => {
    state.count = 2;
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()} initialQuery="Карточка" />);
    expect(html).toContain("<h3>Договоры · 2</h3>");
    const hits = [...html.matchAll(/<button class="search-result"[^>]*>(.*?)<\/button>/g)].map(m => m[1]);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toContain('<span class="search-result-context">Договоры</span>');
    expect(hits[1]).toContain('<span class="search-result-kind">Договоры</span>');
  });

  it("оставляет видимым раздел записи под заголовком «Документы»", () => {
    state.entries = [{ id: "doc", title: "Тест", tool: "contracts", fields: ["[Акт] Приёмка"], updatedAt: "", archived: false }];
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()} initialQuery="Приёмка" />);
    expect(html).toContain("<h3>Документы · 1</h3>");
    expect(html).toContain('<span class="search-result-kind">Договоры</span>');
    expect(html).not.toContain("search-result-context");
  });

  it.each([
    [0, "0 карточек"], [1, "1 карточка"], [2, "2 карточки"],
    [4, "4 карточки"], [5, "5 карточек"], [11, "11 карточек"], [21, "21 карточка"],
  ] as const)("uses the shared Russian forms for %s indexed records", (count, expected) => {
    state.count = count;
    const html = renderToStaticMarkup(<GlobalSearch onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(html).toContain(`<p role="status">В индексе ${expected}. Введите запрос.</p>`);
    if (count === 4) expect(html).not.toContain("В индексе 4 карточек");
  });
});
