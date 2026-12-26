import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Quality } from "./Quality";
import type { WorkspaceInfo } from "../../lib/storage";
import { inspectQuality, storeQualityDecision, type QualityReport } from "./qualityService";
import { analyseQuality } from "./qualityReview";
import { emptyContract } from "../contracts/types";
const runtime = vi.hoisted(() => ({
  cursor: 0,
  changed: false,
  paused: false,
  slots: [] as Array<{ value?: unknown; deps?: readonly unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
}));
vi.mock("react", async (original) => {
  const memo = (factory: () => unknown, deps?: readonly unknown[]) => {
    const index = runtime.cursor++,
      old = runtime.slots[index];
    if (
      !old ||
      !old.deps ||
      !deps ||
      old.deps.length !== deps.length ||
      old.deps.some((value, i) => !Object.is(value, deps[i]))
    )
      runtime.slots[index] = { value: factory(), deps };
    return runtime.slots[index].value;
  };
  return {
    ...(await original<typeof import("react")>()),
    useState: (initial: unknown) => {
      const index = runtime.cursor++;
      if (!runtime.slots[index]) runtime.slots[index] = { value: typeof initial === "function" ? initial() : initial };
      return [
        runtime.slots[index].value,
        (next: unknown) => {
          const value = typeof next === "function" ? next(runtime.slots[index].value) : next;
          if (!Object.is(value, runtime.slots[index].value)) {
            runtime.slots[index].value = value;
            runtime.changed = true;
          }
        },
      ];
    },
    useRef: (initial: unknown) => {
      const index = runtime.cursor++;
      if (!runtime.slots[index]) runtime.slots[index] = { value: { current: initial } };
      return runtime.slots[index].value;
    },
    useCallback: (callback: unknown, deps?: readonly unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = runtime.cursor++,
        old = runtime.slots[index];
      if (
        old?.deps &&
        deps &&
        old.deps.length === deps.length &&
        old.deps.every((value, i) => Object.is(value, deps[i]))
      )
        return;
      runtime.slots[index] = { ...old, deps };
      runtime.effects.push(() => {
        old?.cleanup?.();
        const cleanup = effect();
        runtime.slots[index].cleanup = typeof cleanup === "function" ? cleanup : undefined;
      });
    },
  };
});
vi.mock("./qualityService", () => ({
  inspectQuality: vi.fn(),
  storeQualityDecision: vi.fn(),
  todayLocal: () => "2025-01-01",
}));
type Props = {
  children?: ReactNode;
  open?: boolean;
  role?: string;
  disabled?: boolean;
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => unknown;
};
let tree: ReactNode;
const settings = vi.fn();
const workspace = {
  root: "/synthetic/shared",
  editor: false,
  writable: true,
  editorBusy: true,
  accessMessage: "Сеанс занят",
} as WorkspaceInfo;
function nodes(node: ReactNode = tree): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function text(node: ReactNode = tree): string {
  if (Array.isArray(node)) return node.map((child) => text(child ?? null)).join("");
  if (isValidElement<Props>(node)) return text(node.props.children ?? null);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function render() {
  runtime.cursor = 0;
  runtime.changed = false;
  tree = Quality({ workspace, connected: !runtime.paused, onOpen: settings });
  for (const effect of runtime.effects.splice(0)) effect();
}
async function flush() {
  for (let i = 0; i < 24; i += 1) {
    await Promise.resolve();
    if (runtime.changed) render();
  }
}
const button = (caption: string) => nodes().find((n) => n.type === "button" && text(n) === caption);
const click = async (caption: string) => {
  button(caption)!.props.onClick!();
  await flush();
};
let report: QualityReport;
beforeEach(() => {
  vi.resetAllMocks();
  runtime.slots = [];
  runtime.effects = [];
  runtime.changed = false;
  workspace.editor = false;
  runtime.paused = false;
  const events = new EventTarget();
  vi.stubGlobal("window", {
    dispatchEvent: events.dispatchEvent.bind(events),
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  const card = {
    id: "qa",
    title: "QA договор",
    payload: { ...emptyContract(), amount: 2 },
    archived: false,
    createdAt: "2025-01-01",
    updatedAt: "2025-01-02",
  };
  report = {
    checkedAt: 1,
    ledger: {},
    filesChecked: true,
    paths: 0,
    records: 1,
    findings: analyseQuality({ contracts: [card], companies: [], staff: [], procurements: [], sizes: new Map() }),
  };
  vi.mocked(inspectQuality).mockResolvedValue(report);
});
afterEach(() => {
  for (const slot of runtime.slots) slot.cleanup?.();
  vi.unstubAllGlobals();
});
describe("manual quality panel", () => {
  it("does not start implicitly, allows opening a specific card without writing in viewer mode", async () => {
    render();
    await flush();
    expect(inspectQuality).not.toHaveBeenCalled();
    await click("Проверить данные");
    expect(text()).toContain("Сумма договора");
    expect(button("Принять решение")).toBeUndefined();
    await click("Открыть карточку");
    expect(settings).toHaveBeenCalledWith("contracts", "qa");
    expect(storeQualityDecision).not.toHaveBeenCalled();
  });
  it("shows a revision conflict and preserves an entered reason", async () => {
    workspace.editor = true;
    const fresh = { ...report.findings[0], value: "Изменённая цена", version: "later" };
    vi.mocked(storeQualityDecision).mockResolvedValue({
      conflict: true,
      report: { ...report, findings: [fresh] },
      fresh,
    });
    render();
    await click("Проверить данные");
    await click("Принять решение");
    nodes().find((n) => n.type === "select" && n.props.value === "confirmed")!.props.onChange!({
      target: { value: "rejected" },
    });
    await flush();
    nodes().find((n) => n.type === "textarea")!.props.onChange!({ target: { value: "Ожидаем акт" } });
    await flush();
    await click("Сохранить решение");
    expect(text()).toContain("Изменённая цена");
    expect(text()).toContain("Решение не записано");
    expect(nodes().find((n) => n.type === "textarea")?.props.value).toBe("Ожидаем акт");
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    expect(button("Применить ввод к свежей версии")).toBeDefined();
  });
});

describe("quality review decisions across refreshes", () => {
  it.each(["Сохранить решение", "Обновить проверку"])(
    "requires explicit acceptance if only the saved decision changed during %s",
    async (action) => {
      workspace.editor = true;
      const item = report.findings[0];
      const latest: QualityReport = {
        ...report,
        ledger: { [item.id]: { kind: "rejected", reason: "Новый акт", version: item.version, at: "2025-01-01" } },
      };
      render();
      await click("Проверить данные");
      await click("Принять решение");
      vi.mocked(storeQualityDecision).mockResolvedValueOnce({ conflict: true, fresh: item, report: latest });
      vi.mocked(inspectQuality).mockResolvedValue(latest);
      await click(action);
      expect(button("Сохранить решение")?.props.disabled).toBe(true);
      expect(text()).toContain("Новый акт");
      await click("Применить ввод к свежей версии");
      expect(button("Сохранить решение")?.props.disabled).toBe(false);
      vi.mocked(storeQualityDecision).mockReset().mockResolvedValue({ conflict: false, fresh: item, report: latest });
      await click("Сохранить решение");
      expect(storeQualityDecision).toHaveBeenCalledExactlyOnceWith(
        workspace.root, latest.ledger, item, { kind: "confirmed" }, expect.any(AbortSignal), expect.any(Function),
      );
    },
  );

  it("preserves an unsaved explanation and prevents submission after leaving editor mode", async () => {
    workspace.editor = true;
    render();
    await click("Проверить данные");
    await click("Принять решение");
    nodes().find((n) => n.type === "select" && n.props.value === "confirmed")!.props.onChange!({
      target: { value: "rejected" },
    });
    await flush();
    nodes().find((n) => n.type === "textarea")!.props.onChange!({ target: { value: "Проверяю новый акт" } });
    await flush();
    workspace.editor = false;
    render();
    await flush();
    expect(nodes().find(n => n.type === "textarea")?.props.disabled).toBe(true);
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    await click("Сохранить решение");
    expect(storeQualityDecision).not.toHaveBeenCalled();
    workspace.editor = true;
    render();
    await flush();
    expect(nodes().find(n => n.type === "textarea")?.props.value).toBe("Проверяю новый акт");
    await click("Отмена");
    expect(nodes().find(n => n.type === "textarea")).toBeUndefined();
    expect(storeQualityDecision).not.toHaveBeenCalled();
  });

  it("protects the editor while disconnected and requires a fresh inspection after reconnect", async () => {
    workspace.editor = true;
    render();
    await click("Проверить данные");
    await click("Принять решение");
    runtime.paused = true;
    render();
    await flush();
    expect(text()).toContain("Потеряно соединение");
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    expect(button("Обновить проверку")?.props.disabled).toBe(true);
    runtime.paused = false;
    render();
    await flush();
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    await click("Обновить проверку");
    expect(button("Сохранить решение")?.props.disabled).toBe(false);
    window.dispatchEvent(new Event("sbk-workspace-refresh"));
    await flush();
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    expect(storeQualityDecision).not.toHaveBeenCalled();
  });
});

describe("manual quality inspection controls", () => {
  it("locks editing after real invalidation and expiry, not a periodic poll", async () => {
    workspace.editor = true;
    render();
    await click("Проверить данные");
    await click("Принять решение");
    const { scheduledWorkspaceRefresh } = await import("../../lib/workspaceRefresh");
    window.dispatchEvent(scheduledWorkspaceRefresh());
    await flush();
    expect(button("Сохранить решение")?.props.disabled).toBe(false);
    expect(vi.mocked(window.setTimeout)).toHaveBeenLastCalledWith(expect.any(Function), 300_000);
    const expire = vi.mocked(window.setTimeout).mock.lastCall![0] as () => void;
    expire();
    await flush();
    expect(text()).toContain("Прошло пять минут");
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    await click("Обновить проверку");
    expect(button("Сохранить решение")?.props.disabled).toBe(false);
    window.dispatchEvent(new Event("sbk-workspace-refresh"));
    await flush();
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
  });

  it("allows cancellation, suppresses duplicate work, shows errors and retries on an empty workspace", async () => {
    render();
    vi.mocked(inspectQuality).mockImplementationOnce((_root, signal, progress) => {
      progress("Проверяем вложения · 48 из 51");
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("отмена"))));
    });
    const run = button("Проверить данные")!.props.onClick!;
    run(); run();
    await flush();
    expect(inspectQuality).toHaveBeenCalledOnce();
    expect(button("Проверить данные")?.props.disabled).toBe(true);
    expect(text()).toContain("48 из 51");
    await click("Отменить проверку");
    expect(text()).toContain("Проверка отменена. Данные не изменены");
    expect(button("Отменить проверку")).toBeUndefined();
    vi.mocked(inspectQuality).mockRejectedValueOnce(new Error("Папка вложений недоступна"));
    await click("Проверить данные");
    expect(text()).toContain("Папка вложений недоступна");
    expect(button("Проверить данные")?.props.disabled).toBe(false);
    vi.mocked(inspectQuality).mockResolvedValueOnce({ ...report, records: 0, findings: [] });
    await click("Проверить данные");
    expect(text()).toContain("карточек 0 · требуют решения 0 из 0");
    expect(text()).toContain("замечаний нет");
    expect(text()).not.toContain("Папка вложений недоступна");
    expect(button("Открыть карточку")).toBeUndefined();
    expect(storeQualityDecision).not.toHaveBeenCalled();
  });

  it("keeps the previous report visible but blocks saving after a failed refresh", async () => {
    workspace.editor = true;
    render();
    await click("Проверить данные");
    await click("Принять решение");
    vi.mocked(inspectQuality).mockRejectedValueOnce(new Error("Ошибка чтения закупок"));
    await click("Обновить проверку");
    expect(text()).toContain("Ошибка чтения закупок");
    expect(text()).toContain("Обновить результаты не удалось");
    expect(text()).toContain("QA договор");
    expect(button("Сохранить решение")?.props.disabled).toBe(true);
    await click("Обновить проверку");
    expect(button("Сохранить решение")?.props.disabled).toBe(false);
    expect(text()).not.toContain("Ошибка чтения закупок");
  });
});

async function select(label: string, value: string) {
  const field = nodes().find(node => node.type === "label" && text(node).startsWith(label))!;
  const input = nodes(field).find(node => ["select", "input", "textarea"].includes(String(node.type)))!;
  expect(input.props.disabled).not.toBe(true);
  input.props.onChange!({ target: { value } });
  await flush();
}

it("routes the first, middle and last matching rows and their bids across pages and combined filters", async () => {
  const findings = Array.from({ length: 21 }, (_, index) => ({
    ...report.findings[0],
    id: String(index),
    recordId: "card-" + index,
    title: "Тест " + index,
    entities: [index % 2 ? "Группа Б" : "Группа А"],
    owners: ["Отдел"],
    bids: [{ id: "p", name: "Закупка Т", owner: "Отдел", version: "1" }],
  }));
  vi.mocked(inspectQuality).mockResolvedValueOnce({ ...report, findings });
  render();
  await click("Проверить данные");
  const checkFirst = async (id: number) => {
    await click("Открыть карточку");
    expect(settings).toHaveBeenLastCalledWith("contracts", "card-" + id);
    await click("Закупка Т");
    expect(settings).toHaveBeenLastCalledWith("procurement", "p");
  };
  expect(button("Назад")?.props.disabled).toBe(true);
  await checkFirst(0);
  await click("Далее");
  await checkFirst(10);
  await click("Далее");
  await checkFirst(20);
  expect(button("Далее")?.props.disabled).toBe(true);
  await click("Назад");
  expect(text()).toContain("Страница 2 из 3");
  await select("Раздел", "contracts");
  await select("Важность", findings[0].level);
  await select("Юрлицо", "Группа Б");
  await select("Ответственный", "Отдел");
  await select("Закупка", "p");
  expect(text()).toContain("Найдено 10 из 21");
  const rows = nodes().filter(n => n.type === "li");
  for (const index of [0, 5, 9]) {
    const row = nodes(rows[index]);
    row.find(n => n.type === "button" && text(n) === "Открыть карточку")!.props.onClick!();
    expect(settings).toHaveBeenLastCalledWith("contracts", "card-" + (2 * index + 1));
    row.find(n => n.type === "button" && text(n) === "Закупка Т")!.props.onClick!();
    expect(settings).toHaveBeenLastCalledWith("procurement", "p");
  }
  await select("Решения", "confirmed");
  expect(text()).toContain("Замечаний с такими фильтрами нет");
  await click("Сбросить фильтры");
  expect(text()).toContain("Найдено 21 из 21");
  await checkFirst(0);
  expect(storeQualityDecision).not.toHaveBeenCalled();
});

it("opens the deadline field of the exact procurement", async () => {
  const item = { ...report.findings[0], tool: "procurement" as const, field: "Срок подачи", recordId: "bid-4" };
  vi.mocked(inspectQuality).mockResolvedValueOnce({ ...report, findings: [item] });
  render();
  await click("Проверить данные");
  await click("Открыть карточку");
  expect(settings).toHaveBeenCalledExactlyOnceWith("procurement", "bid-4", "deadline");
});

it("checks, saves, rereads, defers and reopens a decision using isolated preview storage", async () => {
  const service = await vi.importActual<typeof import("./qualityService")>("./qualityService");
  const { getWorkspaceInfo } = await import("../../lib/storage");
  const contents = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => contents.get(key) ?? null,
    setItem: (key: string, value: string) => contents.set(key, value),
  });
  const contract = JSON.stringify([{ id: "s1", title: "Акт", payload: { ...emptyContract(), amount: 2 },
    archived: false, createdAt: "2025-01-01", updatedAt: "2025-01-02" }]);
  const key = "sbk-tools:records:contract-experience";
  contents.set(key, contract);
  workspace.editor = true;
  const root = workspace.root;
  workspace.root = (await getWorkspaceInfo()).root;
  vi.mocked(inspectQuality).mockImplementation(service.inspectQuality);
  vi.mocked(storeQualityDecision).mockImplementation(service.storeQualityDecision);
  try {
    render();
    await click("Проверить данные");
    await click("Принять решение");
    await select("Решение", "rejected");
    await select("Причина отклонения", "  ");
    await click("Сохранить решение");
    expect(text()).toContain("Укажите причину отклонения");
    expect(contents.size).toBe(1);
    const reason = 'Акт «СБК»\n№ 7 & <подпись>';
    await select("Причина отклонения", " " + reason + " ");
    await click("Сохранить решение");
    expect(text()).toContain("Решение сохранено");
    await click("Обновить проверку");
    await select("Решения", "rejected");
    expect(text()).toContain(reason);
    await click("Изменить решение");
    await select("Решение", "deferred");
    await select("Вернуться к проверке", "2020-02-29");
    await click("Сохранить решение");
    expect(text()).toContain("Выберите дату после сегодняшней");
    await select("Вернуться к проверке", "2096-02-29");
    await click("Сохранить решение");
    await select("Решения", "deferred");
    expect(text()).toContain("до 2096-02-29");
    await click("Изменить решение");
    await select("Решение", "confirmed");
    await click("Сохранить решение");
    await select("Решения", "confirmed");
    expect(text()).toContain("Подтверждено ·");
    await click("Изменить решение");
    await click("Сохранить решение");
    await click("Обновить проверку");
    await select("Решения", "pending");
    expect(text()).toContain("Сумма договора");
    expect(JSON.parse(contents.get("sbk-tools:draft:settings:quality-decisions-v1")!).value).toEqual({});
    expect(contents.get(key)).toBe(contract);
  } finally {
    workspace.root = root;
  }
});
