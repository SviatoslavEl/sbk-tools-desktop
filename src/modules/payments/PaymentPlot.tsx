import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChartRow } from "./chartData";
import {
  barPath,
  crossesLine,
  linePaths,
  reserveLabel,
  scaleFor,
  slices,
  type Bounds,
  type Graphic,
  type SeriesKey,
} from "./chartLayout";
import { formatChartMoney } from "./money";
import { percent } from "./selection";
import "./plot.css";

export type Unit = "rates" | "count" | "money";
export function valueText(value: number | null, unit: Unit, currency: string) {
  if (value == null) return "Нет данных";
  if (unit === "rates") return percent(value);
  if (unit === "count") return value.toLocaleString("ru-RU") + " шт.";
  return formatChartMoney(value, currency);
}
const tick = (v: number, unit: Unit) => {
  const num = unit === "money" ? v / 100 : v;
  const abs = Math.abs(num);
  const [factor, suffix] =
    abs >= 1e12
      ? [1e12, " трлн"]
      : abs >= 1e9
        ? [1e9, " млрд"]
        : abs >= 1e6
          ? [1e6, " млн"]
          : abs >= 1000 && unit !== "count"
            ? [1000, " тыс."]
            : [1, ""];
  if (unit === "rates") return percent(v);
  return (num / factor).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + suffix;
};
function clip(text: string, width: number) {
  const n = Math.max(2, Math.floor(width / 7));
  return text.length > n ? text.slice(0, n - 1) + "…" : text;
}
type PlotProps = {
  rows: ChartRow[];
  keys: SeriesKey[];
  kind: Graphic;
  unit: Unit;
  currency: string;
  compact?: boolean;
  onRows: (rows: ChartRow[]) => void;
};
const months = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
function periodLabel(row: ChartRow, oneYear: boolean) {
  if (row.drill?.kind !== "period") return row.label;
  const month = /^(\d{2})\.(\d{4})$/.exec(row.label);
  if (month) return months[Number(month[1]) - 1] + (oneYear ? "" : " ’" + month[2].slice(2));
  return row.label;
}
const shownValue = (row: ChartRow, key: string, unit: Unit, currency: string) => {
  if (row.values[key] == null && row.drill?.kind === "period" && key === "fact") return "Будущий период";
  return valueText(row.values[key], unit, currency);
};
const exact = (row: ChartRow, keys: SeriesKey[], unit: Unit, currency: string) =>
  [
    row.drill?.title || row.label,
    ...keys.map(({ label, key }) => label + " " + shownValue(row, key, unit, currency)),
  ].join(" · ");

function Ring({ rows, keys, unit, currency, onRows }: PlotProps) {
  const id = useId();
  const { total, parts, reason } = useMemo(() => slices(rows, keys[0].key), [rows, keys[0].key]);
  const [active, focus] = useState(-1);
  if (!parts.length)
    return (
      <p className="payviz-empty" role="status">
        {reason || "Для кольцевой диаграммы нужны положительные значения. Выберите другой показатель или период."}
      </p>
    );
  const target = parts[active];
  const amount = target?.amount ?? total;
  const amountLabel = valueText(amount, unit, currency);
  const circumference = 2 * Math.PI * 108;
  return (
    <div className="payviz-ring-layout" onMouseLeave={() => focus(-1)}>
      <div className="payviz-ring">
        <svg viewBox="0 0 280 280" aria-hidden="true">
          <defs>
            {parts.map(({ color }, i) => (
              <linearGradient key={i} id={id + "ring" + i} x1="0%" y1="0%" x2="95%" y2="100%">
                <stop stopColor={color} />
                <stop offset="60%" stopColor={color} stopOpacity=".95" />
                <stop offset="100%" stopColor={color} stopOpacity=".72" />
              </linearGradient>
            ))}
          </defs>
          <circle cx="140" cy="140" r="108" stroke="#f4f6fb" strokeWidth="52" fill="none" />
          {parts.map(({ fraction, start, rows: subset, label }, i) => {
            const gap = parts.length === 1 ? 0 : Math.min(3, (fraction * circumference) / 10);
            const theta = (start + fraction / 2) * Math.PI * 2;
            return (
              <g key={label + i} className="payviz-slice" opacity={!target || active === i ? 1 : 0.52}>
                <circle
                  cx={140}
                  cy={140}
                  r={108}
                  transform="rotate(-90 140 140)"
                  fill="none"
                  stroke={"url(#" + id + "ring" + i + ")"}
                  strokeWidth={active === i ? 53 : 43}
                  strokeDasharray={
                    String(fraction * circumference - gap) + " " + String(circumference * (1 - fraction) + gap)
                  }
                  strokeDashoffset={-start * circumference - gap / 2}
                  onMouseEnter={() => focus(i)}
                  onClick={() => onRows(subset)}
                />
                {fraction >= 0.075 && parts.length > 1 && (
                  <text x={140 + 108 * Math.sin(theta)} y={140 - 108 * Math.cos(theta) + 4} textAnchor="middle">
                    {Math.round(fraction * 100)}%
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        <span>
          {target ? percent(target.fraction * 100) : "Всего"}
          <strong title={amountLabel}>
            {amountLabel.length > 14
              ? tick(amount, unit) + " " + (unit === "money" ? (currency === "RUB" ? "₽" : currency) : "")
              : amountLabel}
          </strong>
          <small>{keys[0].label}</small>
        </span>
      </div>
      <div className="payviz-ring-legend">
        {parts.map(({ color, amount, label, rows: subset, fraction }, i) => (
          <button
            type="button"
            className="payviz-ring-row"
            key={label + i}
            data-highlight={i === active}
            onMouseEnter={() => focus(i)}
            onFocus={() => focus(i)}
            onBlur={() => focus(-1)}
            onClick={() => onRows(subset)}
          >
            <span className="payviz-ring-key">
              <i style={{ background: color }} />
              {label}
            </span>
            <strong>{valueText(amount, unit, currency)}</strong>
            <span className="payviz-ring-share">{percent(fraction * 100)}</span>
            <span className="payviz-ring-track" aria-hidden="true">
              <i style={{ width: 100 * fraction + "%", background: color }} />
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function PlotTip({
  row,
  keys,
  unit,
  currency,
  anchorX,
  anchorY,
}: Pick<PlotProps, "keys" | "unit" | "currency"> & { row: ChartRow; anchorX: number; anchorY: number }) {
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = tip.current,
      panel = el?.parentElement;
    if (!el || !panel) return;
    const rect = panel.getBoundingClientRect();
    const available = rect.width - el.offsetWidth;
    const x = anchorX > rect.width / 2 ? anchorX - el.offsetWidth - 18 : anchorX + 18;
    const y = anchorY - el.offsetHeight / 2;
    const top = Math.max(0, 8 - rect.top),
      bottom = Math.min(rect.height, window.innerHeight - rect.top - 8);
    el.style.left = Math.max(0, Math.min(x, available)) + "px";
    el.style.top = Math.max(top, Math.min(y, bottom - el.offsetHeight)) + "px";
  });
  return (
    <div ref={tip} role="tooltip" className="payviz-plot-hint" aria-hidden="true">
      <strong>{row.drill?.title || row.label}</strong>
      {keys
        .filter(({ key }) => keys.length === 1 || key !== "forecast" || row.values[key] != null)
        .map(({ key, label, color }) => (
          <div key={key}>
            <i style={{ background: color }} />
            <span>{label}</span>
            <b>{shownValue(row, key, unit, currency)}</b>
          </div>
        ))}
    </div>
  );
}

export function PaymentPlot(props: PlotProps) {
  const { rows, keys, kind, unit, currency, onRows, compact = false } = props;
  const id = useId();
  const plot = useRef<HTMLDivElement>(null);
  const [width, size] = useState(600);
  const [highlight, focus] = useState<string | null>(null);
  useLayoutEffect(() => {
    const el = plot.current;
    if (!el) return;
    const update = () => size(Math.max(180, el.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [kind]);
  const scale = useMemo(() => scaleFor(rows, keys, unit), [rows, keys, unit]);
  if (kind === "ring") return <Ring {...props} />;
  const bars = kind === "bar",
    line = kind === "line" || kind === "area";
  const height = compact
    ? Math.max(160, Math.min(width * 0.33, 188))
    : bars
      ? Math.max(206, rows.length * (width < 850 ? 16 + keys.length * 6 : 23 + keys.length * 7) + 44)
      : Math.max(218, Math.min(width * 0.36, 320));
  const top = compact ? 22 : 25,
    bottom = height - (compact ? 26 : 34);
  const left = bars
    ? Math.min(176, width * 0.28)
    : Math.min(89, Math.max(29, ...scale.ticks.map((v) => tick(v, unit).length * 6.7 + 12)));
  const right = width - (bars ? Math.min(76, width * 0.165) : 6);
  const slot = (bars ? bottom - top : right - left) / Math.max(1, rows.length);
  const band = Math.min(slot * 0.74, keys.length * (bars ? 28 : 40));
  const thickness = band / keys.length;
  const center = (i: number) => (bars ? top : left) + (i + 0.5) * slot;
  const project = (n: number) =>
    bars ? left + scale.ratio(n) * (right - left) : bottom - scale.ratio(n) * (bottom - top);
  const zero = project(0);
  const index = rows.findIndex((row) => row.id === highlight);
  const hover = rows[index];
  const sameYear = rows[0]?.id.slice(0, 4) === rows[rows.length - 1]?.id.slice(0, 4);
  const xLabels = Math.max(
    1,
    Math.ceil((sameYear && rows[0]?.drill?.kind === "period" && rows[0].label.length === 7 ? 29 : 51) / slot),
  );
  const geometry = keys.map(({ key, color }, j) => {
    const points = rows.map((row, i) => {
      const amount = row.values[key];
      if (amount == null) return null;
      const tip = project(amount);
      const axis = line ? center(i) : center(i) - band / 2 + (j + 0.5) * thickness;
      return { x: bars ? tip : axis, y: bars ? axis : tip, amount, axis, tip };
    });
    return { key, color, points, paths: line ? linePaths(points, zero) : null };
  });
  const highlightAxis = hover ? center(index) : 0;
  const activePoints = hover ? geometry.flatMap((g) => (g.points[index] ? [g.points[index]!] : [])) : [];
  const tipX = bars ? Math.max(zero, ...activePoints.map((p) => p.x)) : highlightAxis;
  const tipY = bars ? highlightAxis : activePoints.length ? Math.min(...activePoints.map((p) => p.y)) : height / 2;
  const occupied: Bounds[] = [];
  const thicknessInner = Math.max(1, thickness * 0.86);
  for (const g of geometry)
    for (const p of g.points) {
      if (!p) continue;
      const length = Math.abs(zero - p.tip);
      if (line) occupied.push({ x: p.x - 5, y: p.y - 5, width: 10, height: 10 });
      else if (bars)
        occupied.push({ x: Math.min(zero, p.x), y: p.y - thicknessInner / 2, width: length, height: thicknessInner });
      else
        occupied.push({ x: p.x - thicknessInner / 2, y: Math.min(zero, p.y), width: thicknessInner, height: length });
    }
  // Paint dashed plans over the actual series so coincident values still show both colours.
  const strokes = line ? [...geometry].sort((a, b) => Number(a.key === "plan") - Number(b.key === "plan")) : [];
  const shadeZero = Math.round((100 * (zero - top)) / (bottom - top));
  return (
    <div ref={plot} className="payviz-plot" data-compact={compact} onMouseLeave={() => focus(null)}>
      <svg role="group" aria-label="Значения графика" width="100%" height={height} viewBox={`0 0 ${width} ${height}`}>
        <defs>
          {geometry.map(({ color, key }, j) => (
            <g key={key}>
              {line ? (
                <linearGradient id={id + "fill" + j} x1="0" x2="0" y1={top} y2={bottom} gradientUnits="userSpaceOnUse">
                  <stop stopColor={color} stopOpacity={kind === "area" ? 0.32 : 0.12} />
                  <stop offset={shadeZero + "%"} stopColor={color} stopOpacity=".02" />
                  {shadeZero < 100 && <stop offset="100%" stopColor={color} stopOpacity=".26" />}
                </linearGradient>
              ) : (
                ["pos", "neg"].map((s) => (
                  <linearGradient
                    key={s}
                    id={id + s + j}
                    x1={bars && s === "neg" ? 1 : 0}
                    x2={bars && s === "pos" ? 1 : 0}
                    y1={!bars && s === "pos" ? 1 : 0}
                    y2={!bars && s === "neg" ? 1 : 0}
                  >
                    <stop stopColor={color} stopOpacity=".67" />
                    <stop offset="68%" stopColor={color} />
                    <stop offset="100%" stopColor={color} stopOpacity=".9" />
                  </linearGradient>
                ))
              )}
            </g>
          ))}
        </defs>
        {scale.ticks.map((n, i) => {
          const pos = project(n);
          const skip =
            bars &&
            Math.abs(i - scale.ticks.indexOf(0)) %
              Math.max(1, Math.ceil((72 * (scale.ticks.length - 1)) / (right - left))) !==
              0;
          return (
            <g key={n}>
              <line
                x1={bars ? pos : left}
                x2={bars ? pos : right}
                y1={bars ? top : pos}
                y2={bars ? bottom : pos}
                stroke={n === 0 ? "var(--pay-zero, #abb8cc)" : "var(--pay-grid, #dde4f0)"}
                strokeDasharray={n === 0 ? "" : "3 4"}
              />
              {!skip && (
                <text x={bars ? pos : left - 9} y={bars ? height - 9 : pos + 4} textAnchor={bars ? "middle" : "end"}>
                  {tick(n, unit)}
                </text>
              )}
            </g>
          );
        })}
        {rows.map((row, i) => {
          const middle = center(i);
          const active = index === i;
          const maxLength = bars ? left - 13 : Math.min(slot * xLabels, 2 * (middle - left), 2 * (right - middle)) - 5;
          return (
            <g key={row.id}>
              {active && (
                <rect
                  rx={5}
                  x={bars ? 0 : middle - slot / 2}
                  y={bars ? middle - slot / 2 : top}
                  width={bars ? width : slot}
                  height={bars ? slot : bottom - top}
                  fill="var(--pay-focus, var(--primary))"
                  opacity=".05"
                />
              )}
              {(bars || i % xLabels === 0) && (
                <text
                  className={active ? "payviz-axis-selected" : ""}
                  x={bars ? left - 9 : middle}
                  y={bars ? middle + 4 : height - 9}
                  textAnchor={bars ? "end" : "middle"}
                >
                  {clip(periodLabel(row, sameYear), maxLength)}
                </text>
              )}
            </g>
          );
        })}
        {geometry.map(
          ({ paths, key }, j) => paths && <path key={key} d={paths.fill} fill={"url(#" + id + "fill" + j + ")"} />,
        )}
        {hover && line && (
          <line
            x1={highlightAxis}
            x2={highlightAxis}
            y1={top}
            y2={bottom}
            stroke="var(--pay-cross, var(--text-muted))"
            strokeDasharray="3 3"
          />
        )}
        {strokes.map(
          ({ paths, key, color }) =>
            paths && (
              <path
                key={key}
                className="payviz-line"
                d={paths.stroke}
                fill="none"
                stroke={color}
                strokeWidth={compact ? 2.3 : 2.9}
                strokeLinejoin="round"
                strokeLinecap="round"
                strokeDasharray={key === "plan" ? "7 5" : key === "forecast" ? "2 5" : undefined}
              />
            ),
        )}
        {geometry.map(({ points, key, color }, j) => (
          <g key={key}>
            {points.map((p, i) => {
              if (!p) return null;
              const active = index === i;
              if (!line)
                return p.amount === 0 ? null : (
                  <path
                    key={i}
                    d={barPath(bars, p.axis - thicknessInner / 2, zero, p.tip, thicknessInner)}
                    opacity={hover && !active ? 0.68 : 1}
                    fill={"url(#" + id + (p.amount > 0 ? "pos" : "neg") + j + ")"}
                  />
                );
              const coincident = geometry.slice(j + 1).filter((series) => series.points[i]?.amount === p.amount).length;
              const radius = (active ? 5 : compact ? 3 : 3.8) + Math.min(3, coincident) * 2.1;
              return (
                <g key={i}>
                  {active && <circle cx={p.x} cy={p.y} r={radius + 5} fill={color} opacity=".2" />}
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={radius}
                    fill={color}
                    strokeWidth={coincident ? 1 : 1.75}
                    stroke="var(--pay-marker, white)"
                  />
                </g>
              );
            })}
          </g>
        ))}
        {geometry.map(({ key, points, color }) => (
          <g key={key}>
            {points.map((p, i) => {
              if (!p || !p.amount || (bars && thickness < 12)) return null;
              const text = tick(p.amount, unit);
              const w = text.length * 6.9 + 6;
              const step = p.amount > 0 ? 1 : -1;
              const x = bars ? p.x + step * (w / 2 + 4) : p.x;
              const y = bars ? p.y : p.y - step * (line ? 15 : 10);
              const box = { x: x - w / 2, y: y - 7, width: w, height: 14 };
              if (
                box.x < left ||
                strokes.some((g) => crossesLine(box, g.points)) ||
                !reserveLabel(box, occupied, width, bottom + (scale.ticks[0] < 0 ? (compact ? 9 : 17) : 0))
              )
                return null;
              return (
                <text
                  key={i}
                  x={x}
                  y={y + 3.5}
                  className="payviz-value"
                  textAnchor="middle"
                  style={{ fill: "color-mix(in srgb, " + color + " 76%, var(--pay-ink, #17213a))" }}
                >
                  {text}
                </text>
              );
            })}
          </g>
        ))}
        {rows.map((row, i) => {
          const select = () => onRows([row]);
          return (
            <rect
              key={row.id}
              className="payviz-plot-hit"
              role="button"
              tabIndex={0}
              aria-label={exact(row, keys, unit, currency)}
              onMouseEnter={() => focus(row.id)}
              onMouseLeave={() => focus(null)}
              onFocus={() => focus(row.id)}
              onBlur={() => focus(null)}
              onClick={select}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  select();
                } else if (e.key === "Escape") focus(null);
              }}
              x={bars ? 0 : center(i) - slot / 2}
              y={bars ? center(i) - slot / 2 : 0}
              width={bars ? width : slot}
              height={bars ? slot : height}
              rx={5}
              fill="transparent"
            />
          );
        })}
      </svg>
      {hover && <PlotTip row={hover} keys={keys} unit={unit} currency={currency} anchorX={tipX} anchorY={tipY} />}
    </div>
  );
}
