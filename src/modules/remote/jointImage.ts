import { position, type Point } from "./share";

// One view of the host's static image. Offsets are thousandths of the
// rotated viewport, zoom is a percentage and turn counts clockwise quarters.
export type JointImage = { id: string; zoom: number; turn: number; x: number; y: number };
export const initialImage: JointImage = { id: "", zoom: 100, turn: 0, x: 0, y: 0 };
export const maxZoom = 400;

// At the limit one edge of the enlarged image meets the viewport edge.
function panLimit(zoom: number) {
  return (zoom - 100) * 5;
}

export function validJointImage(v: unknown): v is JointImage {
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype ||
      Reflect.ownKeys(v).length !== 5) return false;
  const { id, zoom, turn, x, y } = v as JointImage;
  if (![zoom, turn, x, y].every(Number.isInteger) || zoom < 100 || zoom > maxZoom ||
      turn < 0 || turn > 3 || Math.abs(x) > panLimit(zoom) || Math.abs(y) > panLimit(zoom)) return false;
  // Only the neutral state can be unbound. The fixed ASCII fields and
  // bounded integers keep the entire JSON object below 155 bytes.
  return id === "" ? zoom === 100 && turn === 0 : typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
}

export function panImage(view: JointImage, dx: number, dy: number): JointImage {
  const max = panLimit(view.zoom);
  const clamp = (n: number) => Math.min(max, Math.max(-max, Math.round(n))) || 0;
  return { ...view, x: clamp(view.x + dx), y: clamp(view.y + dy) };
}

export function panWithArrow(view: JointImage, key: string) {
  switch (key) {
    case "ArrowUp": return panImage(view, 0, -100);
    case "ArrowDown": return panImage(view, 0, 100);
    case "ArrowLeft": return panImage(view, -100, 0);
    case "ArrowRight": return panImage(view, 100, 0);
  }
}

export function zoomImage(view: JointImage, delta: number): JointImage {
  const zoom = Math.min(maxZoom, Math.max(100, view.zoom + delta));
  // Keep the detail at the centre fixed unless an edge would be exposed.
  return panImage({ ...view, zoom, x: 0, y: 0 }, view.x * zoom / view.zoom, view.y * zoom / view.zoom);
}

function rotate(x: number, y: number, turn: number): Point {
  switch (turn) {
    case 1: return [-y, x];
    case 2: return [-x, -y];
    case 3: return [y, -x];
    default: return [x, y];
  }
}

export function turnImage(view: JointImage, step: 1 | -1): JointImage {
  const [x, y] = rotate(view.x, view.y, step === 1 ? 1 : 3);
  return { ...view, x: x || 0, y: y || 0, turn: (view.turn + step + 4) % 4 };
}

// Keep both pointers in the original image's coordinates on the wire.
// Do not pin an off-screen pointer to an unrelated detail at the edge.
export function viewportPoint(view: JointImage, [u, v]: Point): Point | null {
  const [a, b] = rotate(u - 500, v - 500, view.turn);
  const x = 500 + view.x + a * view.zoom / 100;
  const y = 500 + view.y + b * view.zoom / 100;
  // An edge click may round to the nearest thousandth just outside the crop.
  const tolerance = view.zoom / 200;
  if (x < -tolerance || x > 1000 + tolerance || y < -tolerance || y > 1000 + tolerance) return null;
  return position(x, y);
}

export function imagePoint(view: JointImage, [x, y]: Point): Point {
  const [a, b] = rotate(x - 500 - view.x, y - 500 - view.y, (4 - view.turn) % 4);
  return position(500 + a * 100 / view.zoom, 500 + b * 100 / view.zoom);
}
