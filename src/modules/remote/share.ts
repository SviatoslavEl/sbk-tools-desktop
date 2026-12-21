// Each message stands alone. Points are thousandths of the corresponding image,
// independent of either window's size. No event names, key codes or screen coordinates.
export type Point = [number, number];
export type Frame = {
  id: string;
  kind: "image" | "screen";
  jpeg: string;
  point: Point | null;
};
export type Snapshot = {
  frame: Frame | null;
  pointer: { id: string; point: Point } | null;
};

export const MAX_EDGE = 1024;
export const MAX_JPEG = 32_000; // base64 characters, leaving room for both pointers
export const JPEG_PREFIX = "data:image/jpeg;base64,";

export function packShare({ frame, pointer }: Snapshot) {
  return frame || pointer ? JSON.stringify({ frame, pointer }) : "";
}

function validPoint(p: unknown): p is Point {
  return Array.isArray(p) && p.length === 2 && p.every(n => Number.isInteger(n) && n >= 0 && n <= 1000);
}

function validId(id: unknown) {
  return typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
}

// Check the dimensions before passing untrusted data to an image decoder.
// Skip metadata by marker length so an embedded thumbnail can't set the limit.
export function jpegSize(data: Uint8Array) {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  let size = null;
  for (let i = 2; i + 4 < data.length;) {
    if (data[i++] !== 0xff) return null;
    while (data[i] === 0xff) i++;
    const marker = data[i++];
    const length = data[i] * 256 + data[i + 1];
    if (length < 2 || i + length > data.length || marker === 0xd9) return null;
    if (marker === 0xda) return length >= 8 && i + length + 2 < data.length ? size : null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) {
      if (size || ![0xc0, 0xc1, 0xc2].includes(marker) || length < 11 || data[i + 2] !== 8) return null;
      const height = data[i + 3] * 256 + data[i + 4];
      const width = data[i + 5] * 256 + data[i + 6];
      if (!width || !height) return null;
      size = { width, height };
    }
    i += length;
  }
  return null;
}

function validJpeg(jpeg: unknown) {
  if (typeof jpeg !== "string" || jpeg.length > MAX_JPEG || jpeg.length % 4 ||
      !jpeg.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(jpeg)) return false;
  const raw = atob(jpeg);
  if (!raw.endsWith("\xff\xd9")) return false;
  const size = jpegSize(Uint8Array.from(raw, c => c.charCodeAt(0)));
  return size && size.width <= MAX_EDGE && size.height <= MAX_EDGE;
}

export function readShare(raw: string): Snapshot {
  const empty = { frame: null, pointer: null };
  if (!raw || typeof raw !== "string" || raw.length > 32_500) return empty;
  try {
    const value = JSON.parse(raw);
    const { frame, pointer } = value;
    if (Object.keys(value).length !== 2) return empty;
    if (frame !== null && (!validId(frame.id) || Object.keys(frame).length !== 4 ||
        (frame.kind !== "image" && frame.kind !== "screen") ||
        (frame.point !== null && !validPoint(frame.point)) || !validJpeg(frame.jpeg))) return empty;
    if (pointer !== null && (!validId(pointer.id) || Object.keys(pointer).length !== 2 ||
        !validPoint(pointer.point))) return empty;
    return { frame, pointer };
  } catch {
    return empty;
  }
}

export function position(x: number, y: number): Point {
  const limit = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
  return [limit(x), limit(y)];
}

export function movePoint(point: Point | null, key: string): Point | null | undefined {
  const [x, y] = point ?? [500, 500];
  switch (key) {
    case "ArrowUp": return position(x, y - 20);
    case "ArrowDown": return position(x, y + 20);
    case "ArrowLeft": return position(x - 20, y);
    case "ArrowRight": return position(x + 20, y);
    case "Escape": return null;
    default: return undefined;
  }
}
