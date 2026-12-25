import { describe, expect, it } from "vitest";
import { barPath, crossesLine, linePaths, reserveLabel, scaleFor, slices } from "./chartLayout";
import type { ChartRow } from "./chartData";

const input = (...numbers: (number | null)[]): ChartRow[] =>
  numbers.map((n, i) => ({ id: String(i), label: "Заказчик " + i, values: { fact: n } }));
const keys = [{ label: "Факт", key: "fact", color: "blue" }];

describe("Шкала и группировка на диаграммах", () => {
  it("оставляет возвраты ниже нуля и не строит доли по отрицательным поступлениям", () => {
    const rows = input(-1400, 0, 3200);
    const scale = scaleFor(rows, keys, "money");
    expect(scale.ratio(-1400)).toBeLessThan(scale.ratio(0));
    expect(scale.ratio(3200)).toBeGreaterThan(scale.ratio(0));
    expect(scale.ticks).toContain(0);
    expect(slices(rows, "fact").parts).toEqual([]);
    expect(slices(rows, "fact").reason).toMatch(/отрицательн/);
  });
  it("показывает переплату свыше 100% и не обрезает ноль", () => {
    const scale = scaleFor(input(110.5, 50, null), keys, "rates");
    expect(scale.ratio(110.5)).toBeLessThanOrEqual(1);
    expect(scale.ratio(0)).toBe(0);
    expect(scaleFor(input(30, 40), keys, "rates").ratio(100)).toBe(1);
  });
  it("делит ось платежей только на целые значения", () => {
    for (const n of [0, 1, 9, 10, 87, 940]) {
      const { ticks, ratio } = scaleFor(input(n), keys, "count");
      expect(ticks.every(Number.isInteger)).toBe(true);
      expect(ratio(n)).toBeLessThanOrEqual(1);
      expect(ratio(0)).toBe(0);
    }
  });
  it("объединяет хвост списка, сохраняя все исходные группы и сумму", () => {
    const rows = input(...Array.from({ length: 12 }, (_, i) => i + 1), null, 0);
    const { parts, total } = slices(rows, "fact");
    expect(total).toBe(78);
    expect(parts).toHaveLength(9);
    expect(parts[8].rows.map((r) => r.values.fact)).toEqual([4, 3, 2, 1]);
    expect(parts[8].amount).toBe(10);
    expect(parts[8].start + parts[8].fraction).toBeCloseTo(1);
    expect(parts.flatMap((p) => p.rows)).toHaveLength(12);
    expect(slices(input(0, 0, null), "fact").parts).toEqual([]);
  });
});

describe("Геометрия графиков оплат", () => {
  it("оставляет ровную границу у нуля и скругляет только конец столбца, в том числе для возвратов", () => {
    expect(barPath(false, 10, 80, 40, 18)).toBe("M10,80 L10,45 Q10,40 15,40 L23,40 Q28,40 28,45 L28,80Z");
    expect(barPath(true, 10, 0, -15, 6)).toBe("M0,10 L-13,10 Q-15,10 -15,12 L-15,14 Q-15,16 -13,16 L0,16Z");
  });
  it("прерывает линию и заливку на пропуске и замыкает каждую область на нуле", () => {
    const paths = linePaths([{ x: 1, y: 5 }, { x: 2, y: 10 }, null, { x: 4, y: 13 }, { x: 5, y: 14 }], 10);
    expect(paths.stroke).toBe("M1,5 L2,10 M4,13 L5,14");
    expect(paths.fill).toBe("M1,5 L2,10 L2,10 L1,10Z M4,13 L5,14 L5,10 L4,10Z");
    expect(linePaths([null, null], 10)).toEqual({ stroke: "", fill: "" });
  });
  it("отбрасывает подписи за границами области и поверх соседних точек и надписей", () => {
    const box = { x: 10, y: 15, width: 20, height: 10 };
    const occupied = [box];
    for (const x of [-1, 0, 29, 81]) expect(reserveLabel({ ...box, x }, occupied, 100, 30)).toBe(false);
    expect(reserveLabel({ ...box, x: 30 }, occupied, 100, 30)).toBe(true);
    expect(reserveLabel({ ...box, x: 31 }, occupied, 100, 30)).toBe(false);
    expect(occupied).toHaveLength(2);
  });
  it("не перекрывает надписью наклонный участок линии, а в разрыве оставляет место", () => {
    const box = { x: 30, y: 28, width: 12, height: 10 };
    const a = { x: 0, y: 0 },
      b = { x: 100, y: 100 };
    expect(crossesLine(box, [a, b])).toBe(true);
    expect(crossesLine(box, [a, null, b])).toBe(false);
    expect(crossesLine({ ...box, y: 70 }, [a, b])).toBe(false);
  });
});
