import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../components/Dialog";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { archiveRecord, listRecords, saveRecord, type StoredRecord } from "../../lib/storage";
import { emptyProcurement, emptyRequirement } from "../procurement/types";
import { emptyStaff } from "../staff/types";
import { ScheduleEditor, TenderCalendar } from "./TenderCalendar";
import { assignmentRoles, emptyTenderSchedule, preparationStatuses, type TenderScheduleData } from "./types";

// Separate hook slots keep the mounted drawer's draft when the parent list is refreshed.
// The storage implementation below writes only to the per-test preview store.
const env = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[], editor: true, rows: [] as StoredRecord<TenderScheduleData>[],
  bids: [] as StoredRecord<ReturnType<typeof emptyProcurement>>[],
  staff: [] as StoredRecord<ReturnType<typeof emptyStaff>>[],
  loading: false, error: "", save: vi.fn(), archive: vi.fn(), reload: vi.fn(),
}));
vi.mock("react", async original => {
  function slot(init: unknown) {
    const index = env.cursor++;
    if (!(index in env.values)) env.values[index] = typeof init === "function" ? init() : init;
    return index;
  }
  return {
    ...await original<typeof import("react")>(),
    useState: (init: unknown) => {
      const index = slot(init);
      const values = env.values;
      return [values[index], (next: unknown) => {
        values[index] = typeof next === "function" ? next(values[index]) : next;
      }];
    },
    useRef: (current: unknown) => env.values[slot({ current })],
    useMemo: (fn: () => unknown) => fn(), useEffect: (fn: () => void | (() => void)) => {
      const index = slot(undefined);
      const previous = env.values[index] as (() => void) | undefined;
      previous?.();
      env.values[index] = fn();
    },
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("../../lib/workspaceAccess", () => ({ useWorkspaceAccess: () => ({ editor: env.editor, message: "Только просмотр" }) }));
vi.mock("../../hooks/useRecords", () => ({ useRecords: (module: string) => ({
  records: module === "procurement" ? env.bids : module === "staff" ? env.staff : env.rows,
  loading: module === "tender-calendar" && env.loading,
  error: module === "tender-calendar" && env.error, save: env.save, archive: env.archive, reload: env.reload,
}) }));

type Props = {
  children?: ReactNode; className?: string; title?: string; value?: unknown; checked?: boolean;
  disabled?: boolean; "aria-label"?: string; onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
  onValueChange?: (value: string) => void; onClick?: () => unknown; onDoubleClick?: (event: unknown) => void;
  onKeyDown?: (event: unknown) => void; onClose?: () => void; onConfirm?: () => Promise<void>;
};
function nodes(element: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return isValidElement<Props>(element) ? [element, ...nodes(element.props.children)] : [];
}
function text(element: ReactNode): string {
  if (Array.isArray(element)) return element.map(text).join("");
  if (isValidElement<Props>(element)) return text(element.props.children);
  return typeof element === "string" || typeof element === "number" ? String(element) : "";
}
const component = () => {
  let slots: unknown[] = [];
  return (render: () => ReactNode) => {
    env.cursor = 0;
    env.values = slots;
    const tree = render();
    slots = env.values;
    return tree;
  };
};
let calendar = component(), editor = component();
const page = () => calendar(TenderCalendar);
const drawer = () => nodes(page()).find(n => n.type === ScheduleEditor);
function form() {
  const props = drawer()!.props as Parameters<typeof ScheduleEditor>[0];
  return editor(() => ScheduleEditor(props));
}
function button(tree: ReactNode, label: string) {
  const match = nodes(tree).find(n => n.type === "button" && (n.props["aria-label"] === label || text(n) === label));
  if (!match) throw new Error("Нет кнопки " + label);
  return match.props;
}
function field(name: string, index = 0) {
  const label = nodes(form()).filter(n => n.type === "label" && text(n).startsWith(name))[index];
  return nodes(label).find(n => n.type === "input" || n.type === "select" || n.type === "textarea" ||
    n.type === GroupedNumberInput)!.props;
}
const aria = (name: string, index = 0) => nodes(form()).filter(n => n.props["aria-label"] === name)[index].props;
const change = (name: string, value: string, index = 0) => field(name, index).onChange!({ target: { value } });
const open = () => button(page(), "Запланировать заявку").onClick!();
const save = () => button(form(), "Сохранить план").onClick!();
const row = <T,>(id: string, payload: T): StoredRecord<T> => ({
  id, payload, title: id, createdAt: "2026-03-01", updatedAt: "2026-03-02", archived: false,
});
const schedule = (id: string) => row(id, {
  ...emptyTenderSchedule(), procurementTitle: id, preparationStart: "2026-03-31",
  internalDeadline: "2026-03-31", submissionDeadline: "2026-03-31",
});
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
const read = () => listRecords<TenderScheduleData>("tender-calendar");
const day = (date: string) => nodes(page()).find(n => n.props["aria-label"]?.startsWith("День " + date))!.props;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 2, 31, 12));
  const memory = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
  });
  vi.stubGlobal("window", new EventTarget());
  calendar = component(); editor = component(); env.editor = true; env.rows = []; env.loading = false; env.error = "";
  env.bids = [row("p", { ...emptyProcurement(), name: "Конкурс", customer: "Тест", timeZone: "UTC+14",
    submissionDeadline: "2026-04-01", requirements: [emptyRequirement(), emptyRequirement()] })];
  env.staff = [row("s", { ...emptyStaff(), fullName: "Сотрудник", status: "Работает" })];
  env.save.mockReset().mockImplementation((title, data, id, expected) => saveRecord("tender-calendar", title, data, id, expected));
  env.archive.mockReset().mockImplementation(id => archiveRecord("tender-calendar", id, true));
  env.reload.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Календарь тендеров", () => {
  it("выбирает сроки в поясе закупки, сохраняет и повторно открывает план после перезагрузки списка", async () => {
    vi.setSystemTime(new Date("2026-03-31T12:00:00Z"));
    open();
    change("Способ", "procurement"); change("Закупка", "p");
    expect(field("Начало подготовки").value).toBe("2026-04-01");
    expect(field("Внутренний").value).toBe("2026-04-01");
    expect(field("Требуемые").value).toBe("Квалификация");
    save(); await flush();
    env.rows = await read();
    expect(env.rows).toHaveLength(1);
    expect(env.rows[0].payload).toMatchObject({ customer: "Тест", procurementId: "p", timeZone: "UTC+14" });
    editor = component();
    expect(field("Способ").disabled).toBe(true);
    change("Примечания", "Проверка");
    save(); await flush();
    expect(await read()).toMatchObject([{ id: env.rows[0].id, payload: { notes: "Проверка" } }]);
    button(form(), "Закрыть").onClick!();
    expect(drawer()).toBeUndefined();
    calendar = component(); editor = component(); env.rows = await read();
    button(page(), "Распределение").onClick!();
    button(page(), "КонкурсТест").onClick!();
    expect(field("Примечания").value).toBe("Проверка");
  });

  it("после смены источника очищает скрытые данные и не оставляет навыки от прежней закупки", async () => {
    open();
    change("Способ", "procurement"); change("Закупка", "p"); change("Закупка", "");
    expect(field("Закупка").value).toBe("");
    change("Закупка", "p"); change("Способ", "manual");
    expect(field("Срок подачи").value).toBe("");
    expect(field("Требуемые").value).toBe("");
    change("Название", "Вручную"); change("Срок подачи", "2026-04-03");
    change("Требуемые", "44-ФЗ,");
    expect(field("Требуемые").value).toBe("44-ФЗ,");
    change("Требуемые", "44-ФЗ, сметы,  ");
    save(); await flush();
    const [saved] = await read();
    expect(saved.payload).toMatchObject({ procurementId: "", requiredSkills: ["44-ФЗ", "сметы"] });
    expect(saved.payload.timeZone).toBeFalsy();
  });

  it("блокирует повторное сохранение и закрытие до завершения записи", async () => {
    open(); change("Название", "Дважды"); change("Срок подачи", "2026-04-03");
    const click = button(form(), "Сохранить план").onClick!;
    click(); click();
    expect(env.save).toHaveBeenCalledOnce();
    expect(button(form(), "Закрыть").disabled).toBe(true);
    await flush();
    expect(await read()).toHaveLength(1);
  });

  it("оставляет черновик при потере прав, отказывает в записи и возвращает редактирование", async () => {
    open(); change("Название", "Сохранить ввод"); change("Срок подачи", "2026-04-03");
    env.editor = false;
    expect(drawer()).toBeDefined();
    expect(field("Название").value).toBe("Сохранить ввод");
    expect(button(form(), "Сохранить план").disabled).toBe(true);
    save(); expect(env.save).not.toHaveBeenCalled();
    env.editor = true;
    save(); await flush();
    expect(await read()).toMatchObject([{ payload: { procurementTitle: "Сохранить ввод" } }]);
  });

  it("не перезаписывает чужое изменение после обновления списка и сохраняет локальный ввод", async () => {
    const original = schedule("исходный");
    const existing = await saveRecord("tender-calendar", original.title, original.payload);
    env.rows = [existing];
    button(page(), "Распределение").onClick!();
    button(page(), "исходный").onClick!(); change("Примечания", "Моё");
    vi.advanceTimersByTime(1000);
    await saveRecord("tender-calendar", existing.title, { ...existing.payload, notes: "Изменено" }, existing.id);
    env.rows = await read();
    save(); await flush();
    expect((await read())[0].payload.notes).toBe("Изменено");
    expect(text(form())).toContain("Запись изменилась");
    expect(field("Примечания").value).toBe("Моё");
  });
});

describe("Команды календаря", () => {
  it("предлагает назначить закупку только редактору на вкладке календаря", () => {
    const hint = "Чтобы назначить закупку, дважды щёлкните по дню или выберите его и нажмите Enter.";
    expect(text(page())).toContain(hint);
    for (const tab of ["Распределение", "Загрузка специалистов"]) {
      button(page(), tab).onClick!();
      expect(text(page())).not.toContain(hint);
    }
    button(page(), "Календарь").onClick!();
    env.editor = false;
    expect(text(page())).not.toContain(hint);
    expect(day("2026-03-31")["aria-label"]).toBe("День 2026-03-31");
    env.editor = true;
    expect(text(page())).toContain(hint);
    expect(day("2026-03-31")["aria-label"]).toContain("назначить закупку");
  });

  it.each([true, false])("переходит через конец года и обратно, открывает все вкладки, редактор %s", isEditor => {
    env.editor = isEditor;
    vi.setSystemTime(new Date(2026, 11, 31, 12));
    const cells = () => nodes(page()).filter(n => n.props["aria-label"]?.startsWith("День "));
    expect(cells()).toHaveLength(42);
    expect(day("2026-12-31").className).toContain("today");
    button(page(), "Следующий месяц").onClick!();
    expect(day("2027-01-31").className).not.toContain("outside");
    button(page(), "Загрузка специалистов").onClick!();
    expect(text(page())).toContain("2027");
    expect(text(page())).toContain("нагрузка ещё не распределена");
    button(page(), "Предыдущий месяц").onClick!();
    expect(text(page())).toContain("2026");
    button(page(), "Распределение").onClick!();
    const empty = nodes(page()).find(n => typeof n.type === "function" && n.type.name === "EmptyCalendar");
    if (isEditor) {
      const component = empty!.type as (props: Props) => ReactNode;
      button(component(empty!.props), "Запланировать заявку").onClick!();
      expect(field("Срок подачи").value).toBe("");
      button(form(), "Закрыть план подготовки").onClick!();
    } else {
      expect(text(page())).toContain("Календарь пока пуст");
      expect(text(page())).not.toContain("Запланировать");
    }
    button(page(), "Календарь").onClick!();
    expect(day("2026-12-31").className).toContain("today");
  });

  it.each(["Enter", "двойной щелчок"])("открывает 29 февраля из ячейки через %s, но не из её кнопки", action => {
    vi.setSystemTime(new Date(2028, 1, 29, 12));
    const cell = day("2028-02-29");
    const target = { closest: () => null };
    cell.onDoubleClick!({ target: { closest: () => ({}) } });
    cell.onKeyDown!({ key: "Enter", target: {}, currentTarget: target, preventDefault: vi.fn() });
    expect(drawer()).toBeUndefined();
    if (action === "Enter") cell.onKeyDown!({ key: "Enter", target, currentTarget: target, preventDefault: vi.fn() });
    else cell.onDoubleClick!({ target });
    for (const name of ["Срок подачи", "Внутренний", "Начало подготовки"]) expect(field(name).value).toBe("2028-02-29");
  });

  it("оставляет доступ к скрытым событиям, в просмотре не разрешает создание, изменение и архив", () => {
    env.editor = false;
    env.rows = ["А","Б","В","Г","Д"].map(schedule);
    const cell = day("2026-03-31");
    const target = { closest: () => null };
    cell.onDoubleClick!({ target }); cell.onKeyDown!({ key: "Enter", target, currentTarget: target, preventDefault: vi.fn() });
    expect(drawer()).toBeUndefined();
    button(page(), "+ ещё 1").onClick!();
    const events = nodes(page()).filter(n => n.props.className?.startsWith("calendar-event"));
    expect(events).toHaveLength(5);
    expect(events.every(n => n.props.disabled && n.props.title?.includes("Не начата"))).toBe(true);
    button(page(), "Свернуть").onClick!();
    expect(nodes(page()).filter(n => n.props.className?.startsWith("calendar-event"))).toHaveLength(4);
    button(page(), "Распределение").onClick!();
    for (const record of env.rows) {
      expect(button(page(), record.id).disabled).toBe(true);
      expect(button(page(), "Архивировать " + record.id).disabled).toBe(true);
    }
    expect(env.archive).not.toHaveBeenCalled(); expect(env.save).not.toHaveBeenCalled();
  });

  it.each([0,1,2])("открывает событие и запись распределения, отменяет и подтверждает архивирование позиции %i", async index => {
    for (const title of ["В","Б","А"]) {
      await saveRecord("tender-calendar", title, schedule(title).payload, title);
    }
    env.rows = await read();
    const target = env.rows[index];
    const event = nodes(page()).filter(n => n.props.className?.startsWith("calendar-event"))[index];
    expect(event.props.className).toContain("deadline");
    event.props.onClick!();
    expect(field("Название").value).toBe(target.title);
    button(form(), "Закрыть").onClick!();
    button(page(), "Распределение").onClick!();
    editor = component();
    button(page(), target.title).onClick!();
    expect(field("Название").value).toBe(target.title);
    button(form(), "Закрыть план подготовки").onClick!();
    const confirm = () => nodes(page()).find(n => n.type === ConfirmDialog);
    button(page(), "Архивировать " + target.title).onClick!();
    confirm()!.props.onClose!();
    expect(await read()).toHaveLength(3);
    button(page(), "Архивировать " + target.title).onClick!();
    await confirm()!.props.onConfirm!();
    expect(confirm()).toBeUndefined();
    expect((await read()).map(r => r.id)).toEqual(env.rows.filter(r => r.id !== target.id).map(r => r.id));
  });

  it("отличает загрузку от отказа чтения и повторяет запрос", () => {
    env.loading = true;
    button(page(), "Загрузка специалистов").onClick!();
    expect(text(page())).toContain("Загружаем");
    expect(text(page())).not.toContain("ещё не распределена");
    env.loading = false; env.error = "Разрыв связи";
    expect(text(page())).toContain("Разрыв связи");
    expect(text(page())).not.toContain("ещё не распределена");
    button(page(), "Повторить загрузку").onClick!();
    expect(env.reload).toHaveBeenCalledOnce();
    env.error = "";
    expect(text(page())).toContain("ещё не распределена");
  });

  it("проверяет обязательные поля, часы, порядок дат и повторяет запись после сбоя", async () => {
    open();
    change("Название", "    "); save();
    expect(text(form())).toContain("Укажите название");
    change("Название", "Заявка «Смета» №1 & <А> " + "Ш".repeat(300)); save();
    expect(text(form())).toContain("Укажите срок подачи");
    change("Срок подачи", "2026-04-04");
    change("Внутренний", "2026-04-05"); save();
    expect(text(form())).toContain("Даты должны");
    change("Внутренний", "2026-02-29"); save();
    expect(text(form())).toContain("Проверьте даты");
    change("Внутренний", "2026-04-01");
    for (const invalid of ["","0","0.5","-1","не число"]) {
      field("Оценка").onValueChange!(invalid); save();
      expect(text(form())).toContain("от 1 часа");
    }
    expect(env.save).not.toHaveBeenCalled();
    field("Оценка").onValueChange!("7.5");
    change("Примечания", "Текст\nв две строки");
    env.save.mockRejectedValueOnce(new Error("Сбой записи"));
    save(); await flush();
    expect(text(form())).toContain("Сбой записи");
    expect(field("Примечания").value).toBe("Текст\nв две строки");
    save(); await flush();
    expect((await read())[0].payload).toMatchObject({ estimatedHours: 7.5, notes: "Текст\nв две строки" });
  });

  it("перебирает сложность, статусы, приоритеты, роли и проверяет нагрузку за месяц", async () => {
    open(); change("Название", "График"); change("Срок подачи", "2026-04-04");
    for (const [option, hours] of Object.entries({ Низкая: 24, Средняя: 48, Высокая: 80, Экспертная: 120 })) {
      change("Сложность", option); expect(field("Оценка").value).toBe(hours);
    }
    for (const option of preparationStatuses) {
      change("Статус", option); expect(field("Статус").value).toBe(option);
    }
    for (const option of ["Обычный","Высокий","Критический"]) {
      change("Приоритет", option); expect(field("Приоритет").value).toBe(option);
    }
    button(form(), "Добавить назначение").onClick!(); save();
    expect(text(form())).toContain("Проверьте сотрудника");
    change("Сотрудник", "s");
    for (const role of assignmentRoles) {
      change("Роль", role); expect(field("Роль").value).toBe(role);
    }
    change("Комментарий", "Проверка");
    change("По", "2026-03-30"); save(); expect(env.save).not.toHaveBeenCalled();
    change("По", "2026-03-31");
    field("Часы").onValueChange!("0"); save(); expect(env.save).not.toHaveBeenCalled();
    field("Часы").onValueChange!("9");
    field("Разрешить работу").onChange!({ target: { checked: true, value: "" } });
    expect(field("Разрешить работу").checked).toBe(true);
    button(form(), "Добавить назначение").onClick!();
    const remove = nodes(form()).filter(n => n.type === "button" && text(n) === "Удалить");
    remove[1].props.onClick!();
    save(); await flush(); env.rows = await read();
    expect(env.rows[0].payload.assignments).toMatchObject([{ staffId: "s", allowWeekends: true, plannedHours: 9, comment: "Проверка" }]);
    button(page(), "Загрузка специалистов").onClick!();
    expect(text(page())).toContain("9 из 176 ч.");
    expect(nodes(page()).some(n => n.props.title === "2026-03-31: 9.0 ч.")).toBe(true);
  });

  it.each([0, 1, 2])("заполняет контрольные точки, удаляет позицию %i и сверяет остальные", async index => {
    open(); change("Название", "Этапы"); change("Срок подачи", "2026-04-04");
    for (let i = 0; i < 3; i++) {
      button(form(), "Добавить контрольную точку").onClick!();
      save(); expect(text(form())).toContain("название и срок");
      aria("Контрольная точка", i).onChange!({ target: { value: "Пункт " + i } });
      aria("Срок контрольной точки", i).onChange!({ target: { value: "2026-04-0" + (i + 1) } });
      aria("Ответственный", i).onChange!({ target: { value: "s" } });
      aria("Выполнено: Пункт " + i).onChange!({ target: { checked: true, value: "" } });
    }
    button(form(), "Удалить контрольную точку Пункт " + index).onClick!();
    save(); await flush();
    expect((await read())[0].payload.milestones).toMatchObject([0,1,2].filter(i => i !== index).map(i => ({
      title: "Пункт " + i, dueDate: "2026-04-0" + (i + 1), responsibleStaffId: "s", done: true,
    })));
  });
});

describe("Переходы и права", () => {
  it("отзывает прежнюю команду записи и подтверждение архива даже после повторного входа", async () => {
    open(); change("Название", "Отзыв прав"); change("Срок подачи", "2026-04-04");
    const previous = button(form(), "Сохранить план").onClick!;
    env.editor = false; form();
    env.editor = true; form();
    previous(); await flush();
    expect(env.save).not.toHaveBeenCalled();
    button(form(), "Закрыть").onClick!();
    await nodes(form()).find(n => n.type === ConfirmDialog)!.props.onConfirm!();
    expect(drawer()).toBeUndefined();
    env.rows = [schedule("План")];
    button(page(), "Распределение").onClick!();
    button(page(), "Архивировать План").onClick!();
    const confirm = nodes(page()).find(n => n.type === ConfirmDialog)!.props.onConfirm!;
    env.editor = false; page();
    env.editor = true; page();
    await confirm();
    expect(env.archive).not.toHaveBeenCalled();
  });

  it("учитывает у старого плана пояс закупки, исключает его из собственной нагрузки и не создаёт дубликат", async () => {
    vi.setSystemTime(new Date("2026-03-31T12:00:00Z"));
    const source = schedule("План");
    source.payload.procurementId = "p";
    source.payload.assignments = [{ id: "a1", role: "Менеджер", staffId: "s", startDate: "2026-03-31",
      endDate: "2026-03-31", plannedHours: 8, comment: "" }];
    env.rows = [await saveRecord("tender-calendar", source.title, source.payload)];
    button(page(), "Распределение").onClick!();
    button(page(), "План").onClick!();
    expect(text(form())).toContain("Внутренний срок просрочен");
    expect(text(form())).not.toContain("Перегрузка сотрудника");
    expect(text(form())).toContain("0% загрузка до назначения");
    save(); await flush();
    expect((await read())[0].payload.timeZone).toBe("UTC+14");
    button(form(), "Закрыть").onClick!();
    editor = component(); open(); change("Способ", "procurement");
    expect(nodes(form()).some(n => n.type === "option" && n.props.value === "p")).toBe(false);
    change("Закупка", "p"); save(); await flush();
    expect(text(form())).toContain("уже добавлена");
    expect(await read()).toHaveLength(1);
  });

  it.each([0, 1, 2])("удаляет только выбранное назначение %i, проверяет даты и комментарии оставшихся", async index => {
    open(); change("Название", "Команда"); change("Срок подачи", "2026-04-04");
    for (let i = 0; i < 3; i++) {
      button(form(), "Добавить назначение").onClick!();
      change("Сотрудник", "s", i);
      change("Комментарий", "Часть " + i, i);
      const card = nodes(form()).filter(n => n.props.className?.endsWith("assignment-card"))[i];
      const firstDate = nodes(card).find(n => n.type === "input" && n.props.value === "2026-03-31")!;
      firstDate.props.onChange!({ target: { value: "2026-04-01" } });
    }
    nodes(form()).filter(n => n.type === "button" && text(n) === "Удалить")[index].props.onClick!();
    save(); await flush();
    expect((await read())[0].payload.assignments).toMatchObject([0,1,2].filter(i => i !== index).map(i => ({
      comment: "Часть " + i, startDate: "2026-04-01", endDate: "2026-04-02",
    })));
  });
});
