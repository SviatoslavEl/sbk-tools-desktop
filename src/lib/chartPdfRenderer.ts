import { PDFDocument, PageSizes, rgb, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import regular from "../../scanner-worker/resources/fonts/NotoSans-Regular.ttf?inline";
import bold from "../../scanner-worker/resources/fonts/NotoSans-Bold.ttf?inline";
import { scaleFor, slices } from "../modules/payments/chartLayout";
import type { ChartPdfPanel, ChartPdfReport, ChartPdfRow } from "./chartPdf";

const [height, width] = PageSizes.A4;
const left = 32,
  right = width - left,
  span = right - left,
  bottom = height - 38;
const ink = "#182949",
  muted = "#516486",
  edge = "#dae3f1",
  indigo = "#5651ce";
const colour = (hex: string) => {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};
const kinds = { line: "Линии", column: "Столбцы", bar: "Полосы", area: "Области", ring: "Кольцо", table: "Таблица" };
const digits = (n: number) => String(n).padStart(2, "0");

// The report contains only the supplied view model. Never inspect DOM, workspace or remote resources.
export async function renderChartPdf(report: ChartPdfReport) {
  if (!report.panels.length) throw Error("Нет данных для выгрузки.");
  const doc = await PDFDocument.create();
  doc.setTitle(report.title);
  doc.setCreator("СБК Инструменты");
  doc.registerFontkit(fontkit);
  // Data URLs are bundled into the lazy module. No fetch(), including in the offline desktop WebView.
  const [book, heavy] = await Promise.all(
    [regular, bold].map((data) => doc.embedFont(data, { subset: false, features: { liga: false } })),
  );
  const clean = (v: string) => v.replace(/₽/g, "руб.").replace(/\s+/gu, " ").trim();
  const measure = (s: string, size: number, b = false) => (b ? heavy : book).widthOfTextAtSize(clean(s), size);
  let page: PDFPage;
  function text(
    v: string,
    x: number,
    top: number,
    size = 10,
    b = false,
    color = ink,
    align: "left" | "right" | "center" = "left",
    max = span,
  ) {
    const value = clean(v);
    if (!value) return;
    const font = b ? heavy : book;
    const w = font.widthOfTextAtSize(value, size);
    const scale = Math.min(1, max / Math.max(1, w));
    const offset = align === "left" ? 0 : align === "center" ? (w * scale) / 2 : w * scale;
    page.drawText(value, { font, x: x - offset, y: height - top - size, size: size * scale, color: colour(color) });
  }
  function rect(x: number, y: number, w: number, h: number, c: string, opacity = 1) {
    if (w > 0 && h > 0) page.drawRectangle({ x, y: height - y - h, width: w, height: h, color: colour(c), opacity });
  }
  function line(a: number, b: number, x: number, y: number, c = edge, thick = 0.7) {
    page.drawLine({ start: { x: a, y: height - b }, end: { x, y: height - y }, color: colour(c), thickness: thick });
  }
  function circle(x: number, y: number, r: number, c: string) {
    page.drawCircle({ x, y: height - y, size: r, color: colour(c) });
  }
  function wrap(value: string, max: number, size: number) {
    const result: string[] = [];
    let part = "";
    for (const word of clean(value).split(" ")) {
      const next = part ? part + " " + word : word;
      if (measure(next, size) <= max) {
        part = next;
        continue;
      }
      if (part) result.push(part);
      part = "";
      for (const ch of word) {
        if (measure(part + ch, size) > max) {
          result.push(part);
          part = "";
        }
        part += ch;
      }
    }
    return [...result, part];
  }
  const filters = wrap((report.filters ?? []).filter(Boolean).join("   ·   "), span - 14, 10);
  function header() {
    page = doc.addPage([width, height]);
    rect(0, 0, width, 51, ink);
    rect(0, 0, 6, 51, indigo);
    text(report.title, left, 8, 16, true, "#ffffff", "left", span - 160);
    text(report.subtitle ?? "", left, 30, 10, false, "#dbe8ff", "left", span - 130);
    text("СБК   /   ИНСТРУМЕНТЫ", right, 17, 10, true, "#c1ceff", "right");
    if (filters.length > 2) return 63;
    filters.forEach((v, i) => text(v, left, 58 + i * 14, 10, false, muted));
    return 66 + filters.length * 14;
  }
  if (filters.length > 2) {
    for (let i = 0; i < filters.length; i += 29) {
      header();
      text("Условия отбора", left, 72, 16, true);
      filters.slice(i, i + 29).forEach((v, j) => text(v, left, 106 + j * 15, 10, false, muted));
    }
  }

  type Group = ChartPdfPanel["keys"];
  function start(p: ChartPdfPanel, group: Group) {
    let top = header();
    text(p.title, left, top, 15, true, ink, "left", span - 140);
    text(kinds[p.kind], right, top + 3, 10, true, indigo, "right");
    top += 23;
    if (p.subtitle) {
      text(p.subtitle, left, top, 10, false, muted);
      top += 18;
    }
    const cards = p.cards?.slice(0, 4);
    if (cards?.length) {
      const step = span / cards.length;
      cards.forEach((c, i) => {
        const x = left + i * step;
        rect(x, top, step - 6, 43, "#f1f5fc");
        rect(x, top, 3, 43, c.color);
        text(c.label, x + 11, top + 5, 9, false, muted, "left", step - 23);
        text(c.value, x + 11, top + 18, 13, true, ink, "left", step - 23);
      });
      top += 50;
    }
    if (p.kind !== "ring" && p.kind !== "table") {
      const step = span / group.length;
      group.forEach((k, i) => {
        const x = left + i * step;
        circle(x + 4, top + 7, 3.8, k.color);
        text(
          k.label + (k.total !== undefined ? "   " + p.format(k.total) : ""),
          x + 14,
          top,
          10,
          true,
          ink,
          "left",
          step - 19,
        );
      });
      top += 24;
    }
    return top;
  }

  function cartesian(p: ChartPdfPanel, keys: Group, rows: ChartPdfRow[], top: number, end: number, offset: number) {
    const horizontal = p.kind === "bar";
    const scale = scaleFor(
      p.rows.map((r, i) => ({ ...r, id: String(i) })),
      keys,
      p.unit ?? "count",
    );
    const tick = (v: number) => p.format(p.unit === "rates" ? v : Math.round(v));
    const x0 =
      left + (horizontal ? 170 : Math.min(164, Math.max(60, ...scale.ticks.map((t) => measure(tick(t), 9) + 12))));
    const w = right - x0 - (horizontal ? 64 : 4);
    const h = end - top - 30;
    const pos = (n: number) => (horizontal ? x0 + scale.ratio(n) * w : top + (1 - scale.ratio(n)) * h);
    const zero = pos(0);
    for (const t of scale.ticks) {
      const v = pos(t),
        c = t === 0 ? "#95a7c7" : edge;
      if (horizontal) {
        line(v, top, v, top + h, c);
        text(tick(t), v, top + h + 6, 8.5, false, muted, "center", Math.min(120, w / (scale.ticks.length - 1) - 3));
      } else {
        line(x0, v, x0 + w, v, c);
        text(tick(t), x0 - 8, v - 5, 9, false, muted, "right", x0 - left - 8);
      }
    }
    const step = (horizontal ? h : w) / rows.length;
    const center = (i: number) => (horizontal ? top : x0) + step * (i + 0.5);
    rows.forEach((r, i) => {
      const max = horizontal ? 158 : step - 5;
      const label = measure(r.label, 9) > max ? "№ " + digits(i + offset + 1) : r.label;
      if (horizontal) text(label, left, center(i) - 5, 9, false, ink, "left", max);
      else text(label, center(i), top + h + 5, 9, false, ink, "center", max);
    });
    keys.forEach(({ key, color }, series) => {
      if (p.kind === "column" || horizontal) {
        const bw = Math.min(48, (0.78 * step) / keys.length);
        rows.forEach((r, i) => {
          const n = r.values[key];
          if (n == null) return;
          const along = center(i) + (series - keys.length / 2) * bw;
          const first = Math.min(zero, pos(n)),
            len = Math.abs(zero - pos(n));
          if (horizontal) rect(first, along, len, bw * 0.88, color);
          else rect(along, first, bw * 0.88, len, color);
        });
      } else {
        let last: { x: number; y: number } | undefined;
        rows.forEach((r, i) => {
          const n = r.values[key];
          if (n == null) {
            last = undefined;
            return;
          }
          const x = center(i),
            y = pos(n);
          if (last) {
            if (p.kind === "area")
              page.drawSvgPath(
                "M" +
                  last.x +
                  " " +
                  zero +
                  " L" +
                  last.x +
                  " " +
                  last.y +
                  " L" +
                  x +
                  " " +
                  y +
                  " L" +
                  x +
                  " " +
                  zero +
                  "Z",
                { x: 0, y: height, color: colour(color), opacity: 0.12 },
              );
            line(last.x, last.y, x, y, color, 2);
          }
          circle(x, y, 3.4, "#ffffff");
          circle(x, y, 2.4, color);
          last = { x, y };
        });
      }
    });
  }

  function donut(p: ChartPdfPanel, top: number) {
    const key = p.keys[0];
    const { parts, total, reason } = slices(
      p.rows.map((r, i) => ({ ...r, id: String(i) })),
      key.key,
    );
    if (reason) throw Error(reason);
    text(key.label, left, top, 11, true, muted);
    if (!parts.length) {
      text("Нет положительных значений для кольцевой диаграммы.", left, top + 27, 11, false, muted);
      return top + 54;
    }
    const y = top + 124,
      x = left + 132;
    let angle = -Math.PI / 2;
    parts.forEach((part, i) => {
      const tone = (part.rows.length === 1 && p.rows[+part.rows[0].id].color) || part.color;
      const count = Math.ceil(160 * part.fraction);
      const points = (radius: number, reverse = false) =>
        Array.from({ length: count + 1 }, (_, n) => {
          const theta = angle + (Math.PI * 2 * part.fraction * (reverse ? count - n : n)) / count;
          return [x + radius * Math.cos(theta), y + radius * Math.sin(theta)].join(" ");
        });
      const d = "M" + [...points(98), ...points(68, true)].join(" L") + " Z";
      page.drawSvgPath(d, { x: 0, y: height, color: colour(tone) });
      angle += Math.PI * 2 * part.fraction;
      const rowY = top + 19 + (9 - parts.length) * 11 + 23 * i;
      circle(left + 284, rowY + 7, 4.5, tone);
      text(part.label, left + 297, rowY, 10, false, ink, "left", 236);
      text(p.format(part.amount), right - 88, rowY, 10, true, ink, "right", 144);
      text(
        (100 * part.fraction).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " %",
        right,
        rowY,
        10,
        true,
        muted,
        "right",
        72,
      );
      line(left + 280, rowY + 18, right, rowY + 18);
    });
    text("Всего", x, y - 19, 10, false, muted, "center");
    text(p.format(total), x, y - 2, 12, true, ink, "center", 125);
    return top + 235;
  }

  // The graph uses short category names. The table retains full names, date bounds and exact amounts.
  for (const p of report.panels) {
    if (!p.rows.length || !p.keys.length) continue;
    for (let col = 0; col < p.keys.length; col += 4) {
      const keys = p.keys.slice(col, col + 4);
      const colWidth = Math.min(175, (span - 205) / keys.length);
      const first = span - keys.length * colWidth;
      const entries = p.rows.map((r, i) => ({ r, i, lines: wrap(r.detail || r.label, first - 50, 10) }));
      let index = 0,
        continued = false;
      while (index < entries.length) {
        let y = start(p, keys);
        if (p.kind === "ring" && index === 0 && !continued) y = donut(p, y);
        const chart = p.kind !== "table" && p.kind !== "ring" && !continued;
        const maxRows = chart ? (p.kind === "bar" && keys.length >= 3 ? 6 : 9) : 30;
        const limit = bottom - y - 26 - (chart ? 150 : 0);
        const batch = entries.slice(index, index + maxRows);
        let used = 0;
        for (const [j, entry] of batch.entries()) {
          const capacity = Math.floor((limit - used - 7) / 13);
          if (capacity < 1 || (j > 0 && entry.lines.length > capacity)) {
            batch.length = j;
            break;
          }
          if (entry.lines.length > capacity) {
            const rest = entry.lines.splice(capacity);
            entries.splice(index + j + 1, 0, { ...entry, lines: rest });
            batch.length = j + 1;
          }
          used += entry.lines.length * 13 + 7;
        }
        if (!batch.length) throw Error("Не удалось разместить строки отчёта.");
        if (chart) {
          const end = bottom - used - 27;
          cartesian(
            p,
            keys,
            batch.map((e) => e.r),
            y + 4,
            end,
            batch[0].i,
          );
          y = end;
        }
        rect(left, y, span, 23, "#e8eefb");
        text(p.heading || "Показатель", left + 9, y + 5, 10, true, ink, "left", first - 15);
        keys.forEach((k, i) => {
          const x = left + first + i * colWidth;
          rect(x + 4, y + 5, 3, 13, k.color);
          text(k.label, x + colWidth - 9, y + 5, 10, true, ink, "right", colWidth - 21);
        });
        y += 23;
        for (const { r, i, lines } of batch) {
          const rowHeight = lines.length * 13 + 7;
          if (i % 2 === 0) rect(left, y, span, rowHeight, "#f6f8fd");
          text(digits(i + 1), left + 9, y + 4, 9, false, muted);
          lines.forEach((l, n) => text(l, left + 40, y + 3 + 13 * n, 10, false, ink, "left", first - 50));
          keys.forEach(({ key }, j) => {
            const n = r.values[key];
            text(
              p.format(n),
              left + first + (j + 1) * colWidth - 9,
              y + 3,
              10,
              true,
              n == null ? muted : n < 0 ? "#b32445" : ink,
              "right",
              colWidth - 16,
            );
          });
          y += rowHeight;
        }
        index += batch.length;
        continued = index > 0 && entries[index]?.i === entries[index - 1].i;
      }
    }
  }
  if (!doc.getPageCount()) throw Error("Нет данных для выгрузки.");
  doc.getPages().forEach((p, i) => {
    page = p;
    line(left, bottom + 7, right, bottom + 7);
    text(
      filters.length > 2 ? "Полные условия отбора приведены в начале отчёта" : "СБК Инструменты",
      left,
      bottom + 13,
      9,
      false,
      muted,
    );
    text(i + 1 + " / " + doc.getPageCount(), right, bottom + 13, 9, true, indigo, "right");
  });
  return doc.save();
}
