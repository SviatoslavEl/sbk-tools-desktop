import type { ChartRow } from "./chartData";

export type Graphic = "column" | "line" | "area" | "bar" | "ring";
export interface SeriesKey {
  key: string;
  label: string;
  color: string;
}
export const palette = [
  "#5755df",
  "#089a82",
  "#e99726",
  "#e0526c",
  "#3286d5",
  "#8750ad",
  "#538138",
  "#ad592a",
  "#718096",
];

export function scaleFor(rows: ChartRow[], keys: SeriesKey[], unit: "count" | "money" | "rates") {
  let min = 0,
    max = 0;
  for (const row of rows)
    for (const { key } of keys) {
      const n = row.values[key];
      if (n != null) {
        min = Math.min(min, n);
        max = Math.max(max, n);
      }
    }
  if (unit === "rates" && max < 100) max = 100;
  const ideal = Math.max((max - min) / 4, unit === "rates" ? 0.1 : 1);
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const step =
    ([1, 2, 2.5, 5, 10].find((n) => n * magnitude >= ideal && (unit === "rates" || Number.isInteger(n * magnitude))) ||
      10) * magnitude;
  const first = Math.floor(min / step);
  const last = Math.max(first + 1, Math.ceil(max / step));
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
  return { ticks, ratio: (value: number) => (value / step - first) / (last - first) };
}

// Use the entire filtered selection as the denominator, even on a paged chart.
export function slices(rows: ChartRow[], key: string) {
  const values = rows.map((row) => ({ row, amount: row.values[key] }));
  if (values.some((v) => v.amount != null && v.amount < 0))
    return {
      reason: "В выборке есть отрицательные значения. Для сравнения с возвратами выберите столбцы, линии или полосы.",
      total: 0,
      parts: [],
    };
  const positive = values
    .filter((v): v is { row: ChartRow; amount: number } => v.amount != null && v.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const total = positive.reduce((sum, v) => sum + v.amount, 0);
  const parts = positive
    .slice(0, positive.length > 9 ? 8 : 9)
    .map((v) => ({ rows: [v.row], label: v.row.label, amount: v.amount }));
  if (positive.length > parts.length) {
    const rest = positive.slice(parts.length);
    parts.push({
      rows: rest.map((v) => v.row),
      label: "Остальные · " + rest.length,
      amount: rest.reduce((sum, v) => sum + v.amount, 0),
    });
  }
  let offset = 0;
  return {
    reason: "",
    total,
    parts: parts.map((p, i) => {
      const start = offset;
      offset += p.amount / total;
      return { ...p, color: palette[i], start, fraction: p.amount / total };
    }),
  };
}

// Keep the base square at zero and round only the outer edge.
export function barPath(horizontal: boolean, start: number, zero: number, end: number, thickness: number) {
  const sign = Math.sign(end - zero);
  const r = Math.min(5, thickness / 3, Math.abs(end - zero) / 2);
  const xy = (along: number, across: number) => (horizontal ? along + "," + across : across + "," + along);
  const to = start + thickness;
  const shoulder = end - sign * r;
  return [
    "M" + xy(zero, start),
    "L" + xy(shoulder, start),
    "Q" + xy(end, start) + " " + xy(end, start + r),
    "L" + xy(end, to - r),
    "Q" + xy(end, to) + " " + xy(shoulder, to),
    "L" + xy(zero, to) + "Z",
  ].join(" ");
}

type Point = { x: number; y: number };
export function linePaths(points: Array<Point | null>, zero: number) {
  const segments: Point[][] = [];
  points.forEach((point, i) => {
    if (!point) return;
    if (!points[i - 1]) segments.push([]);
    segments[segments.length - 1].push(point);
  });
  const traces = segments.map((group) => "M" + group.map(({ x, y }) => x + "," + y).join(" L"));
  return {
    stroke: traces.join(" "),
    fill: segments
      .map(
        (group, i) => traces[i] + " L" + group[group.length - 1].x + "," + zero + " L" + group[0].x + "," + zero + "Z",
      )
      .join(" "),
  };
}

// Reserve space for all marks before choosing which labels can safely fit.
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export function reserveLabel(box: Bounds, occupied: Bounds[], width: number, height: number) {
  const right = box.x + box.width,
    bottom = box.y + box.height;
  if (box.x < 0 || box.y < 0 || right > width || bottom > height) return false;
  for (const other of occupied) {
    if (box.x < other.x + other.width && other.x < right && box.y < other.y + other.height && other.y < bottom)
      return false;
  }
  occupied.push(box);
  return true;
}

// Evaluate only the part of each sloping segment under the proposed label.
// Points are ordered left to right. A missing value breaks the series.
export function crossesLine(box: Bounds, points: Array<Point | null>) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    if (!a || !b || b.x < box.x || a.x > box.x + box.width) continue;
    const at = (x: number) => a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x);
    const y1 = at(Math.max(a.x, box.x)),
      y2 = at(Math.min(b.x, box.x + box.width));
    if (Math.max(y1, y2) >= box.y && Math.min(y1, y2) <= box.y + box.height) return true;
  }
  return false;
}
