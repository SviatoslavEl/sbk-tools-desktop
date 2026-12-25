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
  tree = Quality({ workspace, connected: true, onOpen: settings });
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
  const events = new EventTarget();
  vi.stubGlobal("window", {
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
