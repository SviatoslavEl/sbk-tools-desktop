import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GroupedNumberInput } from "../../components/GroupedNumberInput";
import { initialNumbers, JointCalculation, validJointNumbers, type JointNumbers } from "./JointCalculation";

const draft: JointNumbers = { price: "1220000", cost: "800000", vat: 22 };

function render(value: JointNumbers, editable = true) {
  return renderToStaticMarkup(<JointCalculation value={value} editable={editable} onChange={vi.fn()} />)
    .replace(/[\u00a0\u202f]/g, " ");
}

type Control = {
  children?: ReactNode;
  onChangeCapture?: (event: { target: { value: string }; stopPropagation(): void }) => void;
  onValueChange?: (text: string) => void;
  onChange?: (event: { currentTarget: { value: string } }) => void;
  onClick?: () => void;
};

function controls(node: ReactNode, type: unknown): Control[] {
  if (Array.isArray(node)) return node.flatMap(item => controls(item, type));
  if (!isValidElement<Control>(node)) return [];
  return node.type === type ? [node.props] : controls(node.props.children, type);
}

describe("joint tender calculation", () => {
  it("accepts only the bounded, ungrouped draft including partial edits", () => {
    expect(validJointNumbers(initialNumbers)).toBe(true);
    for (const price of ["", ",", ",5", "0", "7,", "0,01", "1000000000000,00", "0".repeat(18)]) {
      expect(validJointNumbers({ ...draft, price })).toBe(true);
    }
    for (const vat of [0, 5, 7, 10, 11, 20, 22]) expect(validJointNumbers({ ...draft, vat })).toBe(true);
    for (const cost of [10, null, "-1", "1.25", "1 000", "1\u202f000", "1,23,", "1,000", "1e2", "0\n", "1000000000000,01", "0".repeat(19)]) {
      expect(validJointNumbers({ ...draft, cost })).toBe(false);
    }
    for (const vat of ["22", null, 18, -1, 5.5, NaN, Infinity]) expect(validJointNumbers({ ...draft, vat })).toBe(false);
    for (const v of [null, [], 0, { price: "", vat: 22 }, { ...draft, other: 1 }, Object.create(draft), { ...draft, [Symbol()]: 1 }]) {
      expect(validJointNumbers(v)).toBe(false);
    }
  });

  it("calculates from gross price and net costs with no example expenses", () => {
    const html = render(draft);
    expect(html).toContain("1 220 000");
    expect(html).toContain('data-outcome="profit"');
    expect(html).toContain("Прибыль<strong>200 000 ₽");
    expect(html).toContain("Маржа<strong>20%");
    expect(html).toContain("Цена без НДС<strong>1 000 000 ₽");
    expect(render({ cost: "100", price: "100,25", vat: 0 })).toContain("Прибыль<strong>0,25 ₽");
  });

  it("rounds a half-kopeck net price before subtracting costs", () => {
    const html = render({ cost: "0,07", price: "0,03", vat: 20 });
    expect(html).toContain("Цена без НДС<strong>0,03 ₽");
    expect(html).toContain("Убыток<strong>-0,04 ₽");
  });

  it("keeps an explicit loss visible in read-only mode with no writable controls", () => {
    const html = render({ ...draft, cost: "1100000" }, false);
    expect(html).toContain('data-outcome="loss"');
    expect(html).toContain("Убыток<strong>-100 000 ₽");
    expect(html).toContain("Маржа<strong>-10%");
    expect(html.match(/<(?:input|select)\b[^>]*disabled/g)).toHaveLength(3);
    expect(html).not.toContain("<button");
  });

  it("distinguishes unfinished amounts from zero and avoids spurious losses at break-even", () => {
    for (const cost of ["", ","]) expect(render({ ...draft, cost })).not.toContain("Прибыль<strong>");
    const zero = render({ ...draft, price: "0" });
    expect(zero).toContain("Убыток<strong>-800 000 ₽");
    expect(zero).toContain("Маржа<strong>—");
    const equal = render({ price: "110", cost: "100", vat: 10 });
    expect(equal).toContain('data-outcome="neutral"');
    expect(equal).toContain("Прибыль<strong>0 ₽");
    expect(equal).not.toContain("-0");
  });

  it("updates one field at a time, keeping decimal commas in the shared draft", () => {
    const onChange = vi.fn();
    const tree = JointCalculation({ value: draft, editable: true, onChange });
    const [price, cost] = controls(tree, GroupedNumberInput);
    price.onValueChange!("4500.50");
    cost.onValueChange!("0.");
    controls(tree, "select")[0].onChange!({ currentTarget: { value: "7" } });
    controls(tree, "button")[0].onClick!();
    expect(onChange.mock.calls).toEqual([
      [{ ...draft, price: "4500,50" }], [{ ...draft, cost: "0," }], [{ ...draft, vat: 7 }], [initialNumbers],
    ]);
  });

  it("prevents a local draft diverging on an invalid paste or a lone separator", () => {
    const onChange = vi.fn();
    const capture = controls(JointCalculation({ value: draft, editable: true, onChange }), "label")[0].onChangeCapture!;
    const stopPropagation = vi.fn();
    for (const value of ["1\u202f200,00", "1200,001", "1000000000001", ","]) capture({ target: { value }, stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...draft, price: "," });
  });

  it("ignores callbacks when editing is disabled or an invalid value is supplied", () => {
    const onChange = vi.fn();
    for (const editable of [false, true]) {
      const tree = JointCalculation({ value: draft, editable, onChange });
      controls(tree, GroupedNumberInput)[0].onValueChange!(editable ? "-1" : "10");
      controls(tree, "select")[0].onChange!({ currentTarget: { value: editable ? "99" : "5" } });
    }
    expect(onChange).not.toHaveBeenCalled();
  });
});
