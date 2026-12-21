import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteShare } from "./RemoteShare";
import { JPEG_PREFIX, MAX_EDGE, MAX_JPEG, movePoint, packShare, position, readShare, type Frame } from "./share";
import { fileFrame, showScreen } from "./shareMedia";

// One gray pixel, baseline JPEG.
const jpeg = "/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=";
const frame: Frame = { id: "0123456789abcdef", kind: "image", jpeg, point: [1000, 0] };
const state = { frame, pointer: { id: "1234567890abcdef", point: [300, 450] as [number, number] } };
const empty = { frame: null, pointer: null };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RemoteShare snapshots", () => {
  it("uses a full idempotent snapshot after skipped frames and independent source IDs", () => {
    for (const snapshot of [state, { ...state, frame: null }, { frame, pointer: null }, empty]) {
      const raw = packShare(snapshot);
      expect(readShare(raw)).toEqual(snapshot);
      expect(packShare(readShare(raw))).toBe(raw);
    }
    expect(packShare(empty)).toBe("");
    const full = { ...state, frame: { ...frame, kind: "screen" as const, jpeg: "A".repeat(MAX_JPEG) } };
    expect(new TextEncoder().encode(packShare(full)).length).toBeLessThanOrEqual(32_500);
  });

  it("rejects links, malformed or oversized JPEGs, invalid coordinates and extra fields", () => {
    const tooWide = atob(jpeg).replace("\xff\xc0\0\x0b\x08\0\x01\0\x01", "\xff\xc0\0\x0b\x08\0\x01\x10\0");
    const invalid = [
      { jpeg: "https://example.invalid/x" }, { jpeg: "data:image/svg+xml;base64,PHN2Zz4=" },
      { jpeg: jpeg.slice(0, -4) }, { jpeg: btoa(tooWide) }, { jpeg: "/9j/" + "A".repeat(MAX_JPEG) },
      { point: [10, 1001] }, { point: [NaN, 20] }, { point: [0.3, 10] }, { point: ["1", 3] },
      { kind: "file" }, { id: "../host" }, { command: "click" },
    ];
    for (const extra of invalid) {
      expect(readShare(JSON.stringify({ frame: { ...frame, ...extra }, pointer: null }))).toEqual(empty);
    }
    for (const raw of ["null", "[]", "{}", "x".repeat(32_501), "{", JSON.stringify({ ...state, key: "a" }),
      JSON.stringify({ ...state, pointer: { ...state.pointer, point: [-1, 200] } })]) {
      expect(readShare(raw)).toEqual(empty);
    }
  });

  it("only moves the image marker with arrows and clears it with Escape", () => {
    expect(position(-4, 56.9)).toEqual([0, 57]);
    expect(movePoint(null, "ArrowUp")).toEqual([500, 480]);
    expect(movePoint([999, 300], "ArrowRight")).toEqual([1000, 300]);
    expect(movePoint([12, 300], "ArrowLeft")).toEqual([0, 300]);
    expect(movePoint([12, 300], "Escape")).toBeNull();
    expect(movePoint([12, 300], "F5")).toBeUndefined();
  });

  it("offers only image selection if screen sharing is unavailable and never opens a picker on render", () => {
    const publish = vi.fn();
    vi.stubGlobal("navigator", {});
    const render = () => renderToStaticMarkup(<RemoteShare incoming={packShare(state)} publish={publish} />);
    const html = render();
    expect(html).toContain('accept="image/png,image/jpeg"');
    expect(html).toContain("Показ экрана здесь недоступен");
    expect(html).not.toContain("Показать экран");
    expect(html).toContain(JPEG_PREFIX + jpeg);
    const getDisplayMedia = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
    expect(render()).toContain("Показать экран");
    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});

function setupMedia() {
  vi.useFakeTimers();
  const track = Object.assign(new EventTarget(), { readyState: "live", muted: false, stop: vi.fn() });
  const stream = Object.assign(new EventTarget(), { getTracks: () => [track], getVideoTracks: () => [track] });
  const getDisplayMedia = vi.fn().mockResolvedValue(stream);
  const video = Object.assign(new EventTarget(), { play: vi.fn(), readyState: 2, videoWidth: 3840, videoHeight: 2160, srcObject: null });
  const toDataURL = vi.fn(() => JPEG_PREFIX + jpeg);
  const canvas = { width: 0, height: 0, toDataURL, getContext: () => ({ fillRect: vi.fn(), drawImage: vi.fn() }) };
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal("document", { hidden: false, createElement: (tag: string) => tag === "video" ? video : canvas });
  vi.stubGlobal("window", { setInterval, clearInterval, setTimeout, clearTimeout });
  return { track, getDisplayMedia, video, canvas, abort: new AbortController(), emit: vi.fn(), end: vi.fn() };
}

describe("RemoteShare local media lifecycle", () => {
  it("releases a picker result received after cancelling without rendering a frame", async () => {
    const { track, getDisplayMedia, video, abort, emit, end } = setupMedia();
    const result = showScreen(abort.signal, emit, end);
    expect(getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
    abort.abort();
    await result;
    expect(track.stop).toHaveBeenCalledOnce();
    expect(video.play).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it.each(["ended", "mute", "abort", "hidden"])("cleans up the video and timer on %s", async reason => {
    const { track, video, canvas, abort, emit, end } = setupMedia();
    canvas.toDataURL.mockReturnValueOnce(JPEG_PREFIX + "A".repeat(MAX_JPEG + 4));
    await showScreen(abort.signal, emit, end);
    expect(canvas.width).toBeLessThanOrEqual(MAX_EDGE);
    expect(canvas.toDataURL).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith(jpeg);
    if (reason === "abort") abort.abort();
    else if (reason === "hidden") Object.assign(document, { hidden: true });
    else track.dispatchEvent(new Event(reason));
    vi.advanceTimersByTime(6000);
    expect(emit).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(end).toHaveBeenCalledTimes(reason === "abort" ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry or use another source when the user declines", async () => {
    const { getDisplayMedia, abort, emit, end } = setupMedia();
    getDisplayMedia.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    await expect(showScreen(abort.signal, emit, end)).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(getDisplayMedia).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a stalled video even if the webview never produces a frame", async () => {
    const { track, video, abort, emit, end } = setupMedia();
    video.readyState = 0;
    await showScreen(abort.signal, emit, end);
    vi.advanceTimersByTime(11_000);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
    expect(emit).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks signatures before decoding a file, re-encodes and releases the bitmap", async () => {
    const { canvas, abort } = setupMedia();
    const close = vi.fn();
    const decode = vi.fn().mockResolvedValue({ width: 1, height: 1, close });
    vi.stubGlobal("createImageBitmap", decode);
    const fake = new File(["<svg></svg>"], "x.png", { type: "image/png" });
    await expect(fileFrame(fake, abort.signal)).rejects.toThrow();
    expect(decode).not.toHaveBeenCalled();
    const file = new File([Uint8Array.from(atob(jpeg), c => c.charCodeAt(0))], "x.jpg", { type: "image/jpeg" });
    expect(await fileFrame(file, abort.signal)).toBe(jpeg);
    expect(canvas.toDataURL).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects oversized PNG dimensions and discards decoding results after cancellation", async () => {
    const { canvas, abort } = setupMedia();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const file = () => new File([bytes], "x.png", { type: "image/png" });
    const close = vi.fn();
    const decode = vi.fn().mockImplementationOnce(() => {
      abort.abort();
      return { width: 1, height: 1, close };
    }).mockResolvedValue({ width: 1, height: 1, close });
    vi.stubGlobal("createImageBitmap", decode);
    expect(await fileFrame(file(), abort.signal)).toBeUndefined();
    expect(canvas.toDataURL).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    const { signal } = new AbortController();
    expect(await fileFrame(file(), signal)).toBe(jpeg);
    bytes[16] = 128;
    await expect(fileFrame(file(), signal)).rejects.toThrow();
    expect(decode).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
