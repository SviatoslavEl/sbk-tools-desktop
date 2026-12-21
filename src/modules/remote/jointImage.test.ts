import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  imagePoint, initialImage, panImage, panWithArrow, turnImage, validJointImage, viewportPoint, zoomImage, type JointImage,
} from "./jointImage";
import { RemoteShare } from "./RemoteShare";
import { movePoint, packShare, type Frame, type Point } from "./share";

const id = "0123456789abcdef";
const start = { ...initialImage, id };
const detail = { id, zoom: 200, turn: 1, x: -100, y: 200 };

describe("Joint image view", () => {
  it("only accepts a compact, bounded view or the unbound initial state", () => {
    const max = { id, zoom: 400, turn: 3, x: -1500, y: -1500 };
    for (const view of [initialImage, start, detail, max]) {
      expect(validJointImage(view)).toBe(true);
      expect(new TextEncoder().encode(JSON.stringify(view)).length).toBeLessThan(155);
    }
    const invalid = [
      { id: "" }, { id: id.slice(1) }, { id: id.toUpperCase() }, { id: 123 }, { id: id + "a" },
      { zoom: 99 }, { zoom: 401 }, { zoom: "200" }, { zoom: 200.01 }, { zoom: NaN },
      { turn: -1 }, { turn: 4 }, { turn: 2.5 }, { turn: null },
      { x: Infinity }, { x: -501 }, { x: 1.5 }, { y: 501 }, { y: "0" }, { y: 1.2 },
      { jpeg: "..." }, { key: "ArrowUp" }, { action: "close" },
    ];
    for (const patch of invalid) expect(validJointImage({ ...detail, ...patch })).toBe(false);
    for (const value of [undefined, null, start.id, [], {}, Object.create(detail), { ...start, x: 1 },
      { ...initialImage, turn: 1 }, { ...initialImage, zoom: 200 }, { ...detail, x: undefined }]) {
      expect(validJointImage(value)).toBe(false);
    }
  });

  it("clamps drags and zooms without exposing empty space", () => {
    expect(panImage(start, -30, 70)).toEqual(start);
    expect(panImage(zoomImage(start, 25), -900, 0.6)).toEqual({ ...start, zoom: 125, x: -125, y: 1 });
    expect(zoomImage(detail, 25)).toMatchObject({ zoom: 225, x: -112, y: 225 });
    expect(zoomImage(detail, -500)).toEqual({ ...start, turn: 1 });
    expect(panImage(zoomImage(detail, 500), 5000, -5000)).toEqual({ ...detail, zoom: 400, x: 1500, y: -1500 });
  });

  it("rotates the crop with the image and keeps the centre on the same detail", () => {
    const right = turnImage(detail, 1);
    expect(right).toEqual({ ...detail, turn: 2, x: -200, y: -100 });
    expect(imagePoint(right, [500, 500])).toEqual(imagePoint(detail, [500, 500]));
    expect(turnImage(right, -1)).toEqual(detail);
    expect(turnImage(start, -1).turn).toBe(3);
    expect(turnImage({ ...start, turn: 3 }, 1)).toEqual(start);
  });

  it("keeps arrow keys in the direction of the viewport and hides points outside the crop", () => {
    expect(panWithArrow(detail, "ArrowUp")).toEqual({ ...detail, y: 100 });
    expect(panWithArrow(detail, "ArrowDown")).toEqual({ ...detail, y: 300 });
    expect(panWithArrow(detail, "ArrowLeft")).toEqual({ ...detail, x: -200 });
    expect(panWithArrow(detail, "ArrowRight")).toEqual({ ...detail, x: 0 });
    expect(panWithArrow(detail, "Escape")).toBeUndefined();
    const point = viewportPoint(detail, [500, 500]);
    expect(point).toEqual([400, 700]);
    expect(imagePoint(detail, movePoint(point, "ArrowRight")!)).toEqual([500, 490]);
    expect(viewportPoint(detail, [0, 0])).toBeNull();
    expect(viewportPoint(start, [0, 0])).toEqual([0, 0]);
  });

  it("round trips clicks including crop edges through every orientation", () => {
    const clicks: Point[] = [[0, 0], [1000, 1000], [0, 1000], [1000, 0], [236, 753], [500, 500]];
    for (const turn of [0, 1, 2, 3]) {
      for (const zoom of [100, 125, 200, 375, 400]) {
        const view = panImage({ ...start, turn, zoom }, -123, 51);
        expect(validJointImage(view)).toBe(true);
        for (const click of clicks) {
          const marker = viewportPoint(view, imagePoint(view, click));
          expect(marker).not.toBeNull();
          expect(Math.abs(marker![0] - click[0])).toBeLessThanOrEqual(2);
          expect(Math.abs(marker![1] - click[1])).toBeLessThanOrEqual(2);
        }
      }
    }
  });
});

// One gray pixel, baseline JPEG.
const jpeg = "/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=";
const frame: Frame = { id, kind: "image", jpeg, point: [500, 500] };
function render(host: boolean, editable: boolean, value: JointImage = detail, source: Frame = frame) {
  const publish = vi.fn();
  const onChange = vi.fn();
  const html = renderToStaticMarkup(createElement(RemoteShare, {
    incoming: packShare({ frame: source, pointer: null }), publish, joint: { host, editable, value, onChange },
  }));
  expect(onChange).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  return html;
}

describe("RemoteShare image permissions", () => {
  it("offers a guest controls for the host image, never the host's stop button", () => {
    const html = render(false, true);
    expect(html).toContain("Общий вид изображения");
    expect(html).toContain("Повернуть влево");
    expect(html).toContain("Повернуть вправо");
    expect(html).toContain("Сбросить");
    expect(html).toContain("rotate(90deg) scale(2)");
    expect(html).toContain("left:40%;top:70%");
    expect(html).not.toContain("Остановить показ");
  });

  it("keeps the same view and pointers when editing is disabled", () => {
    const html = render(false, false);
    expect(html).toContain("rotate(90deg) scale(2)");
    expect(html).toContain('class="rs-mark rs-peer" style="left:40%;top:70%"');
    expect(html).toContain("Поставить указку");
    expect(html).not.toContain("Повернуть влево");
  });

  it("ignores an invalid view or the previous image's view", () => {
    for (const value of [{ ...detail, id: "0123456789abcdea" }, { ...detail, turn: 9 }]) {
      const html = render(false, true, value);
      expect(html).toContain("rotate(0deg) scale(1)");
      expect(html).toContain('class="rs-mark rs-peer" style="left:50%;top:50%"');
    }
  });

  it("never applies shared views to guest images or screen streams, even with matching ids", () => {
    for (const html of [render(true, true), render(false, true, detail, { ...frame, kind: "screen" })]) {
      expect(html).not.toContain("rs-viewport");
      expect(html).not.toContain("Повернуть");
      expect(html).toContain('class="rs-mark rs-peer" style="left:50%;top:50%"');
    }
  });
});
