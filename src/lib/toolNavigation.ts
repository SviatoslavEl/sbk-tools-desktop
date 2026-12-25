// One visual order for the sidebar, the chat tool picker and registry menus.
// Keep service actions out of the scrollable work area on short displays.
export const toolGroups = [
  { title: "Обзор", ids: ["dashboard", "intelligence"] },
  { title: "Подготовка заявки", ids: ["procurement", "calculator", "proposals", "scanner"] },
  { title: "Справочники", ids: ["counterparties", "staff"] },
  { title: "Исполнение", ids: ["contracts", "payments"] },
] as const;

export const serviceTools = ["status", "archive", "settings", "about"] as const;
export type ToolId = typeof toolGroups[number]["ids"][number] | typeof serviceTools[number];
export const toolOrder: readonly ToolId[] = [...toolGroups.flatMap(({ ids }) => ids), ...serviceTools];

export function orderedToolKeys<T extends ToolId>(menu: Record<T, unknown>): T[] {
  return toolOrder.filter((id): id is T => Object.prototype.hasOwnProperty.call(menu, id));
}
