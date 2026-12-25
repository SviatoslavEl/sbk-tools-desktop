import { useEffect, useRef, useState, type PointerEvent } from "react";
import "./registry-column-widths.css";

type Widths = Record<string, number>;
type Column = { key: string; label: string; width: number };
const selectionWidth = 36;
const actionsWidth = 184;
const minWidth = 88;
const maxWidth = 640;

function bounded(width: number) {
  return Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
}

export function readRegistryWidths(columns: Column[], value: unknown): Widths {
  const valid: Widths = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return valid;
  for (const { key } of columns) {
    const width = (value as Widths)[key];
    if (Number.isFinite(width) && width >= minWidth && width <= maxWidth) valid[key] = Math.round(width);
  }
  return valid;
}

// Only columns left on automatic sizing share extra space. Hidden columns retain
// their preferences and the service columns stay wide enough for their controls.
export function registryLayout(columns: Column[], custom: Widths, viewport: number, selector = selectionWidth) {
  const widths: Widths = {};
  let total = selector + actionsWidth;
  for (const { key, width } of columns) {
    widths[key] = custom[key] ?? width;
    total += widths[key];
  }
  const automatic = columns.filter(({ key }) => !custom[key]);
  automatic.forEach(({ key }, index) => {
    const extra = Math.max(0, Math.floor((viewport - total) / (automatic.length - index)));
    const increase = Math.min(extra, maxWidth - widths[key]);
    widths[key] += increase;
    total += increase;
  });
  const first = widths[columns[0].key];
  // Leave room for at least one regular column between pinned edges.
  const pin = first + selector + actionsWidth + 144 <= viewport;
  return { widths, total, pin };
}

export function useRegistryColumnWidths(
  name: "contracts" | "staff" | "counterparties" | "procurement", columns: Column[], selected?: string[],
) {
  const storageKey = `sbk-registry-widths-${name}-v1`;
  const [custom, setCustom] = useState<Widths>(() => {
    try { return readRegistryWidths(columns, JSON.parse(localStorage.getItem(storageKey) || "{}")); }
    catch { return {}; }
  });
  const scroller = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(0);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const visible = selected ? columns.filter(({ key }) => selected.includes(key)) : columns;
  // The procurement list has navigation and actions, no selection column.
  const selector = name === "procurement" ? 0 : selectionWidth;
  const { widths, total, pin } = registryLayout(visible, custom, viewport, selector);
  const pinActions = viewport >= selector + actionsWidth + 240;
  const save = (next: Widths) => {
    setCustom(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Memory-only preferences. */ }
  };
  return {
    scrollProps: {
      ref: scroller,
      style: { scrollPaddingLeft: selector + (pin ? widths[visible[0].key] : 0), scrollPaddingRight: pinActions ? actionsWidth : 0 },
    },
    tableProps: { style: { width: total }, "data-pin-identifier": pin, "data-pin-actions": pinActions },
    colgroup: <colgroup>
      {selector > 0 && <col style={{ width: selector }} />}
      {visible.map(({ key }) => <col key={key} style={{ width: widths[key] }} />)}
      <col style={{ width: actionsWidth }} />
    </colgroup>,
    grip: (key: string, label: string) => <ColumnGrip label={label} width={widths[key]} onChange={(width) => {
      const next = { ...custom };
      if (width === null) delete next[key];
      else next[key] = width;
      save(next);
    }} />,
    resetButton: Object.keys(custom).length > 0 && <button className="link-button registry-reset-widths"
      type="button" data-workspace-viewer-allowed onClick={() => save({})}>Сбросить ширину</button>,
  };
}

function ColumnGrip({ label, width, onChange }: {
  label: string; width: number; onChange: (value: number | null) => void;
}) {
  const drag = useRef<{
    id: number; start: number; width: number; tableWidth: number;
    table: HTMLTableElement; col: HTMLTableColElement;
  } | null>(null);
  const finish = (event: PointerEvent, commit: boolean) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    current.table.style.width = `${current.tableWidth}px`;
    current.col.style.width = `${current.width}px`;
    const next = bounded(current.width + event.clientX - current.start);
    if (commit && next !== current.width) onChange(next);
  };
  return <span className="registry-column-grip" role="separator" aria-orientation="vertical"
    tabIndex={0} aria-label={`Ширина столбца «${label}»`} aria-valuenow={width} aria-valuemin={minWidth} aria-valuemax={maxWidth}
    title="Перетащите границу или нажимайте ← и →. Двойной щелчок или Enter возвращает автоматическую ширину."
    onDoubleClick={() => onChange(null)}
    onKeyDown={(event) => {
      if (event.key === "Escape" && drag.current) {
        event.currentTarget.releasePointerCapture(drag.current.id);
      } else if (event.key === "Enter") onChange(null);
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        onChange(bounded(width + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 32 : 8)));
      } else return;
      event.preventDefault();
      event.stopPropagation();
    }}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0 || drag.current) return;
      const grip = event.currentTarget;
      const heading = grip.closest("th");
      const table = heading?.closest("table");
      const col = heading && table?.querySelectorAll("col")[heading.cellIndex];
      if (!table || !col) return;
      event.preventDefault();
      grip.focus({ preventScroll: true });
      grip.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, start: event.clientX, width, tableWidth: table.offsetWidth, table, col };
    }}
    onPointerMove={(event) => {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      // Preview on <col> so dragging does not re-render the registry or write storage on every pixel.
      const next = bounded(current.width + event.clientX - current.start);
      current.col.style.width = `${next}px`;
      current.table.style.width = `${current.tableWidth + next - current.width}px`;
    }}
    onPointerUp={(event) => finish(event, true)}
    onPointerCancel={(event) => finish(event, false)}
    onLostPointerCapture={(event) => finish(event, false)}
  />;
}
