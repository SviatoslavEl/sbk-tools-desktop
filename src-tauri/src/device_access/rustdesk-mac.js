// Only the top-level RustDesk Web V2 operator. No Tauri bridge, credentials,
// clipboard, network requests or access to the Mac filesystem from this page.
(() => {
  "use strict";
  if (window !== window.top ||
      !["https://rustdesk.com", "https://www.rustdesk.com"].includes(location.origin) ||
      !/^\/web(?:\/index\.html|\/)?$/.test(location.pathname)) return;

  // StreamSaver's worker/iframe route can complete without WKDownload ever
  // receiving a request. Route explicit file streams to WebKit's download
  // manager instead. The native handler validates the origin and destination.
  function downloadStream(filename, options) {
    const name = String(filename).split(/[\\/]/).pop();
    const expected = typeof options === "number" ? options : options?.size;
    const parts = [];
    let size = 0;
    function fail() {
      parts.length = 0;
      const message = document.createElement("div");
      message.setAttribute("role", "alert");
      message.textContent = "СБК не сохранила файл. Проверьте имя и повторите передачу.";
      message.style.cssText = "position:fixed;bottom:16px;left:16px;right:16px;z-index:2147483647;padding:12px;background:#822430;color:white;font:15px system-ui;border-radius:8px;pointer-events:none";
      document.body.appendChild(message);
      setTimeout(() => message.remove(), 10000);
      throw new Error("Incomplete or invalid RustDesk download");
    }
    if (!name || name.startsWith(".") || name.endsWith(".") || name.trim() !== name ||
        /[:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) fail();
    return new WritableStream({
      write(bytes) {
        if (!(bytes instanceof Uint8Array)) fail();
        size += bytes.byteLength;
        if (Number.isSafeInteger(expected) && size > expected) fail();
        // Copy each incoming view before the client reuses its buffer.
        parts.push(new Blob([bytes]));
      },
      abort() { parts.length = 0; },
      close() {
        if (Number.isSafeInteger(expected) && size !== expected) fail();
        const file = new Blob(parts, { type: "application/octet-stream" });
        parts.length = 0;
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file);
        link.download = name;
        link.hidden = true;
        document.body.appendChild(link);
        try {
          link.click();
        } finally {
          link.remove();
          const url = link.href;
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        }
      },
    });
  }

  function installDownloads() {
    const saver = window.streamSaver;
    if (saver?.version?.major === 2 && typeof saver.createWriteStream === "function" &&
        typeof WritableStream === "function") {
      saver.createWriteStream = downloadStream;
    }
  }
  window.addEventListener("DOMContentLoaded", installDownloads, { once: true });
  window.addEventListener("load", installDownloads, { once: true });

  // Input source 1 uses a dedicated contenteditable surface only while the
  // remote desktop has keyboard focus. Never handle account or dialog inputs.
  // Some macOS input sources deliver ctrlKey without a Control keydown.
  // RustDesk needs a physical key code, not the layout-dependent character.
  let controls = 0;
  function onControl(event) {
    if (!event.isTrusted) return;
    const down = event.type === "keydown";
    const bit = event.code === "ControlLeft" ? 1 : event.code === "ControlRight" ? 2 : 0;
    if (!down && bit) controls &= ~bit;
    const surface = document.activeElement;
    // A trusted shortcut may have just restored focus from the Flutter
    // desktop container. Never redirect an event from a local input.
    if (surface !== event.target && (event.target !== document.body &&
        !event.target?.matches?.("canvas,flutter-view,flt-glass-pane,flt-scene-host,flt-semantics,flt-semantics-host"))) return;
    if (surface?.id !== "hiddenInput" ||
        !surface.isContentEditable || !document.hasFocus()) return;
    if (bit) {
      if (down) controls |= bit;
      return;
    }
    if (!down || !event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
        event.defaultPrevented || !/^Key[A-Z]$/.test(event.code)) return;
    // Do not turn the chord into text in Translate mode. Keep the physical
    // release event and the client's key mapping, including view-only rules.
    event.preventDefault();
    event.stopImmediatePropagation();
    const missing = !controls;
    function send(type, code, ctrlKey) {
      surface.dispatchEvent(new KeyboardEvent(type, {
        code, key: code === "ControlLeft" ? "Control" : "",
        location: code === "ControlLeft" ? 1 : 0, ctrlKey,
        shiftKey: event.shiftKey, repeat: code !== "ControlLeft" && event.repeat,
        bubbles: true, cancelable: true, composed: true,
      }));
    }
    if (missing) send("keydown", "ControlLeft", true);
    try {
      send("keydown", event.code, true);
    } finally {
      if (missing) send("keyup", "ControlLeft", false);
    }
  }
  window.addEventListener("keydown", onControl, true);
  window.addEventListener("keyup", onControl, true);
  window.addEventListener("blur", () => { controls = 0; });
  document.addEventListener("focusout", () => { controls = 0; });
})();
