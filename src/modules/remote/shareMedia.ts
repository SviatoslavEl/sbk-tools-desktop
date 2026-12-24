import { JPEG_PREFIX, MAX_EDGE, MAX_JPEG, jpegSize } from "./share";

export const FILE_LIMIT_MB = 12;

function compress(source: CanvasImageSource, width: number, height: number) {
  if (!width || !height) throw new Error();
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error();

  let scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  for (const quality of [0.8, 0.66, 0.54, 0.42, 0.35]) {
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", quality);
    if (!url.startsWith(JPEG_PREFIX)) throw new Error();
    const length = url.length - JPEG_PREFIX.length;
    if (length <= MAX_JPEG) return url.slice(JPEG_PREFIX.length);
    scale *= Math.min(0.9, Math.sqrt(MAX_JPEG / length));
  }
  throw new Error();
}

export async function fileFrame(file: File, signal: AbortSignal) {
  if (!file.size || file.size > FILE_LIMIT_MB * 1024 * 1024) throw new Error();
  const bytes = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
  if (signal.aborted) return;
  let size;
  if (file.type === "image/png" && bytes.length >= 24 &&
      [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82].every((v, i) => bytes[i] === v)) {
    const header = new DataView(bytes.buffer);
    size = { width: header.getUint32(16), height: header.getUint32(20) };
  } else if (file.type === "image/jpeg") {
    size = jpegSize(bytes);
  }
  if (!size?.width || !size.height || size.width * size.height > 24_000_000) throw new Error();
  const image = await createImageBitmap(file);
  try {
    if (!signal.aborted) return compress(image, image.width, image.height);
  } finally {
    image.close();
  }
}

export function canShowScreen() {
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

// Called synchronously by the local "show screen" button, before any await.
// Even a picker that resolves after cancellation must immediately release its stream.
export async function showScreen(signal: AbortSignal, emit: (jpeg: string) => void, end: (reason: string) => void) {
  if (signal.aborted) return;
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 2, max: 3 } },
    audio: false,
  });
  const track = stream.getVideoTracks()[0];
  const video = document.createElement("video");
  const lifecycle = new AbortController();
  const listeners = { signal: lifecycle.signal };
  let timer: number | undefined;
  let startup: number | undefined;
  let started = false;
  let closed = false;
  function release() {
    if (closed) return;
    closed = true;
    lifecycle.abort();
    window.clearInterval(timer);
    window.clearTimeout(startup);
    stream.getTracks().forEach(item => item.stop());
    video.srcObject = null;
  }
  function finish(reason: string) {
    if (closed) return;
    release();
    end(reason);
  }
  if (signal.aborted) return release();
  signal.addEventListener("abort", release, listeners);
  const stopped = () => finish("Показ экрана завершён.");
  const failed = () => finish("Не удалось показать экран. Выберите изображение PNG или JPEG.");
  const unavailable = () => document.hidden || !track || track.readyState !== "live" || stream.active === false;
  // Some webviews start muted. Once the first frame is shown, a mute ends the share.
  const muted = () => { if (started) stopped(); };
  try {
    if (unavailable() || stream.getTracks().length !== 1) return stopped();
    document.addEventListener("visibilitychange", () => { if (document.hidden) stopped(); }, listeners);
    track.addEventListener("ended", stopped, listeners);
    track.addEventListener("mute", muted, listeners);
    stream.addEventListener("inactive", stopped, listeners);
    video.addEventListener("error", failed, listeners);
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    // A webview may offer a picker but fail to play its result.
    startup = window.setTimeout(failed, 10_000);
    await video.play();
    if (closed) return;
    const update = () => {
      if (closed) return;
      if (unavailable()) return stopped();
      if (track.muted) return muted();
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (!started) {
        started = true;
        window.clearTimeout(startup);
        startup = undefined;
      }
      try {
        emit(compress(video, video.videoWidth, video.videoHeight));
      } catch {
        failed();
      }
    };
    timer = window.setInterval(update, 550);
    update();
  } catch {
    failed();
  }
}
