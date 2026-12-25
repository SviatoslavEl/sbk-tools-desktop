import type { ToolId } from "../../lib/toolNavigation";

export const blockTitles = {
  payments: "Контроль оплат",
  tasks: "Рабочая очередь",
  registries: "Реестры",
  shortcuts: "Быстрые действия",
  alerts: "Требует внимания",
  storage: "Хранилище и резервные копии",
  calendar: "Календарь тендеров",
} as const;
export type BlockId = keyof typeof blockTitles;
const blocks = Object.keys(blockTitles) as BlockId[];

export const shortcutLinks = [
  ["scanner", "Подготовить документ", "Сканирование и объединение PDF"],
  ["contracts", "Подобрать опыт", "Договоры и подтверждение опыта"],
  ["staff", "Подобрать команду", "Квалификация и документы"],
  ["intelligence", "ИИ-помощник", "Обсудить задачу и разобрать файлы"],
  ["procurement", "Закупки", "Заявки и сроки подачи"],
  ["calculator", "Калькулятор", "Рассчитать цену и прибыль"],
  ["proposals", "Коммерческие предложения", "Подготовить КП по шаблону"],
  ["counterparties", "Контрагенты", "Найти компанию и контакты"],
  ["payments", "Контроль оплат", "Поступления и задолженность"],
] as const satisfies readonly (readonly [ToolId, string, string])[];

export const alertTitles = {
  overdue: "Просроченные оплаты",
  acts: "Неподписанные акты",
  ending: "Договоры завершаются ≤ 30 дней",
  documents: "Истёкшие / истекающие документы",
  requirements: "Открытые требования",
  losses: "Убыточные расчёты",
  draft: "Черновик расчёта",
};

export const itemTitles = {
  payments: { turnover: "Поступило за месяц", overdue: "Просрочено", upcoming: "К получению за 30 дней" },
  registries: { procurement: "Закупки", contracts: "Договоры", staff: "Сотрудники", calculator: "Расчёты" },
  shortcuts: Object.fromEntries(shortcutLinks.map(([id, title]) => [id, title])),
  alerts: alertTitles,
};
export type GroupId = keyof typeof itemTitles;
export const hasItems = (id: BlockId): id is GroupId => Object.hasOwnProperty.call(itemTitles, id);

export interface DashboardLayout {
  order: BlockId[];
  hidden: BlockId[];
  items: Record<GroupId, string[]>;
}

export const standardLayout: DashboardLayout = {
  order: blocks,
  hidden: [],
  items: {
    payments: Object.keys(itemTitles.payments),
    registries: Object.keys(itemTitles.registries),
    shortcuts: ["scanner", "contracts", "staff"],
    alerts: Object.keys(itemTitles.alerts),
  },
};

// Only display preferences belong here. Never store workspace data or record identifiers.
export const dashboardLayoutKey = "sbk-tools:dashboard-layout:v1";

function validKeys<T extends string>(input: unknown, keys: T[]): T[] {
  return Array.isArray(input) ? [...new Set(input.filter((id): id is T => keys.includes(id)))] : [];
}

export function readDashboardLayout(): DashboardLayout {
  try {
    const raw = JSON.parse(localStorage.getItem(dashboardLayoutKey) || "null");
    if (!raw || typeof raw !== "object") return standardLayout;
    const valid = validKeys(raw.order, blocks);
    const order = [...valid, ...blocks.filter((id) => !valid.includes(id))];
    const hidden = validKeys(raw.hidden, blocks);
    const items = { ...standardLayout.items };
    for (const id of Object.keys(items) as GroupId[]) {
      const known = Object.keys(itemTitles[id]);
      const picks = validKeys(raw.items?.[id], known);
      if (picks.length) items[id] = known.filter((key) => picks.includes(key));
    }
    return { order, hidden: hidden.length === blocks.length ? [] : hidden, items };
  } catch {
    return standardLayout;
  }
}

export function moveBlock(layout: DashboardLayout, id: BlockId, to: number) {
  const order = [...layout.order];
  const from = order.indexOf(id);
  if (from === to || to < 0 || to >= order.length) return layout;
  order.splice(from, 1);
  order.splice(to, 0, id);
  return { ...layout, order };
}

export function dashboardSources({ hidden, items }: DashboardLayout) {
  const show = (block: BlockId) => !hidden.includes(block);
  const registry = (key: string) => show("registries") && items.registries.includes(key);
  const alert = (key: keyof typeof alertTitles) => show("alerts") && items.alerts.includes(key);
  // Calendar subscribes to its own sources only while mounted.
  const receipts = show("payments") || show("tasks") || alert("overdue");
  return {
    receipts,
    contracts: receipts || registry("contracts") || alert("ending") || alert("acts"),
    procurements: show("tasks") || registry("procurement") || alert("requirements"),
    staff: show("tasks") || registry("staff") || alert("documents"),
    calculations: registry("calculator") || alert("losses"),
    draft: alert("draft"),
    workspace: show("storage"),
  };
}
