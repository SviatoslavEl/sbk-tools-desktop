import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialMemo, JointNotes, validMemo, type JointMemo } from "./JointNotes";

const task = { text: "Сверить цены", done: false };
const memo = { note: "Сроки\nдо пятницы", items: [task, { text: "Сохранить смету", done: true }] };

describe("JointMemo", () => {
  it("allows empty edits, line breaks in notes, surrogate pairs and exact limits", () => {
    expect(initialMemo).toEqual({ note: "", items: [] });
    expect(validMemo(initialMemo)).toBe(true);
    expect(validMemo({ note: "👍\n📎", items: [{ text: "", done: false }, { ...task, text: "📎" }] })).toBe(true);
    const full = { note: "я".repeat(400), items: Array(5).fill({ text: "а".repeat(60), done: true }) };
    expect(validMemo(full)).toBe(true);
    expect(validMemo({ ...full, note: full.note + "я" })).toBe(false);
    expect(validMemo({ ...full, items: [...full.items, task] })).toBe(false);
    expect(validMemo({ ...memo, items: [{ ...task, text: "б".repeat(61) }] })).toBe(false);
  });

  it("rejects malformed, inherited, extra and missing fields at each level", () => {
    for (const value of [
      null, [], {}, "text", 0, { note: "a" }, { items: [] }, { note: 12, items: [] },
      { ...memo, action: "click" }, { ...memo, items: {} }, Object.create(memo),
      { ...memo, items: Array(1) }, { ...memo, items: Object.assign([task], { extra: 1 }) },
    ]) expect(validMemo(value)).toBe(false);
    for (const item of [null, [], {}, "1", Object.create(task), { done: true }, { text: "a" },
      { ...task, text: 1 }, { ...task, done: 0 }, { ...task, done: "true" }, { ...task, key: "Enter" }]) {
      expect(validMemo({ ...memo, items: [item] })).toBe(false);
    }
  });

  it("disallows controls, directional overrides, isolated surrogates and multiline tasks", () => {
    for (const char of ["\0", "\r", "\t", "\u000b", "\u001f", "\u007f", "\u0085", "\u009f",
      "\u2028", "\u2029", "\u202a", "\u202e", "\u2067", "\u2069", "\ud800", "\udfff"]) {
      const text = "a" + char + "b";
      expect(validMemo({ ...memo, note: text })).toBe(false);
      expect(validMemo({ ...memo, items: [{ ...task, text }] })).toBe(false);
    }
    expect(validMemo({ ...memo, items: [{ ...task, text: "a\nb" }] })).toBe(false);
  });
});

type Props = {
  children?: ReactNode; "aria-label"?: string; add?: (text: string) => void; summary?: string;
  onChange?: (e: { currentTarget: { checked?: boolean; value?: string } }) => void;
  onClick?: () => void;
};
function fields(node: ReactNode): Props[] {
  if (Array.isArray(node)) return node.flatMap(fields);
  if (!isValidElement<Props>(node)) return [];
  return [node.props, ...fields(node.props.children)];
}

afterEach(() => vi.unstubAllGlobals());

describe("JointNotes", () => {
  it("emits only complete snapshots on edits, additions, toggles and removal", () => {
    const onChange = vi.fn();
    const controls = fields(JointNotes({ value: memo, editable: true, onChange }));
    const field = (name: string) => controls.find(p => p["aria-label"] === name)!;
    field("Общая заметка").onChange!({ currentTarget: { value: "План\n\u202eна завтра" } });
    field("Задача 1").onChange!({ currentTarget: { value: "" } });
    field("Задача 2 выполнена").onChange!({ currentTarget: { checked: false } });
    field("Удалить задачу 1").onClick!();
    controls.find(p => p.add)!.add!("Запросить счёт");
    field("Задача 1").onChange!({ currentTarget: { value: "а".repeat(61) } });
    expect(onChange.mock.calls).toEqual([
      [{ ...memo, note: "План\nна завтра" }],
      [{ ...memo, items: [{ ...task, text: "" }, memo.items[1]] }],
      [{ ...memo, items: [task, { ...memo.items[1], done: false }] }],
      [{ ...memo, items: [memo.items[1]] }],
      [{ ...memo, items: [...memo.items, { text: "Запросить счёт", done: false }] }],
    ]);
  });

  it("offers a submit form only below the task limit and disables empty copies", () => {
    const render = (value: JointMemo) => renderToStaticMarkup(<JointNotes value={value} editable onChange={vi.fn()} />);
    const empty = render(initialMemo);
    expect(empty).toContain('maxLength="400"');
    expect(empty).toContain('maxLength="60"');
    expect(empty).toContain('type="submit"');
    expect(empty).toMatch(/disabled="">Скопировать итог/);
    expect(render({ ...memo, items: Array(5).fill(task) })).not.toContain("<form");
  });

  it("shows escaped text, checked state and a local copy option to the viewer without side effects", () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const onChange = vi.fn();
    const value = { ...memo, note: "<script>\nПлан" };
    const tree = JointNotes({ value, editable: false, onChange });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("&lt;script&gt;\nПлан");
    expect(html).toContain("Сохранить смету");
    expect(html).toContain("Скопировать итог");
    expect(html).toMatch(/type="checkbox"[^>]+disabled=""[^>]+checked=""/);
    expect(html).not.toMatch(/<form|<textarea|Удалить задачу|type="text"/);
    const controls = fields(tree);
    expect(controls.find(p => p.summary)?.summary).toBe("<script>\nПлан\n\n- [ ] Сверить цены\n- [x] Сохранить смету");
    controls.find(p => p["aria-label"] === "Задача 1 выполнена")!.onChange!({ currentTarget: { checked: true } });
    expect(onChange).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });
});
