// WebKit has a standard file input, but RustDesk Web V2 calls the File
// System Access picker. Offer read-only, session-bound files on Mac.
(() => {
  "use strict";
  if (window !== window.top ||
      !["https://rustdesk.com", "https://www.rustdesk.com"].includes(location.origin) ||
      !/^\/web(?:\/index\.html|\/)?$/.test(location.pathname) ||
      typeof window.showOpenFilePicker === "function") return;

  // V2 distinguishes files and directories using instanceof. No operation
  // on a native filesystem handle, absolute path, or directory is exposed.
  if (!window.FileSystemFileHandle) window.FileSystemFileHandle = class {};
  if (!window.FileSystemDirectoryHandle) window.FileSystemDirectoryHandle = class {};

  function abort() {
    return new DOMException("Выбор файлов отменён.", "AbortError");
  }

  function selectedFile(file, valid) {
    // Blob.stream() on some versions of WebKit has no BYOB reader. RustDesk
    // consumes one 128 KiB view at a time. Never load the whole upload.
    function stream() {
      let offset = 0;
      return {
        getReader({ mode } = {}) {
          if (mode !== "byob") throw new TypeError("Expected a byte reader");
          return {
            async read(view) {
              if (!valid()) throw abort();
              const size = Math.min(file.size - offset, view.byteLength, 128 * 1024);
              if (!size) return { done: true, value: view.subarray(0, 0) };
              const part = await file.slice(offset, offset + size).arrayBuffer();
              if (!valid() || part.byteLength !== size) throw abort();
              view.set(new Uint8Array(part));
              offset += size;
              return { done: false, value: view.subarray(0, size) };
            },
          };
        },
      };
    }
    const { name, size, lastModified } = file;
    return Object.create(window.FileSystemFileHandle.prototype, {
      name: { value: name },
      kind: { value: "file" },
      getFile: { value: async () => {
        if (!valid()) throw abort();
        return { name, size, lastModified, stream };
      } },
    });
  }

  let pending = false;
  window.showOpenFilePicker = async (options = {}) => {
    const session = window.curConn;
    const generation = session?._closeGeneration;
    const transport = session?._ws;
    const valid = () => window.curConn === session && session?._isFileTransfer === true &&
      session._serverPerms?.fileTransferEnabled === true && session._closeGeneration === generation &&
      session._ws === transport && transport?._status === "open";
    if (pending || !valid()) throw abort();

    return new Promise((resolve, reject) => {
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = options.multiple === true;
      input.hidden = true;
      let prompt;
      let settled = false;
      function finish(files) {
        if (settled) return;
        settled = true;
        pending = false;
        window.removeEventListener?.("pagehide", cancel);
        input.remove();
        prompt?.remove();
        if (valid() && files?.length) resolve(files.map(file => selectedFile(file, valid)));
        else reject(abort());
      }
      function cancel() { finish([]); }
      function choose() {
        if (!valid()) return cancel();
        try { input.click(); } catch { cancel(); }
      }
      input.addEventListener("change", () => finish(Array.from(input.files || [])), { once: true });
      input.addEventListener("cancel", cancel, { once: true });
      window.addEventListener?.("pagehide", cancel, { once: true });
      document.body.appendChild(input);
      pending = true;
      // Flutter may defer this call until the original click has expired.
      // In that case require another explicit click inside the webview.
      if (navigator.userActivation?.isActive !== false) return choose();
      prompt = document.createElement("div");
      prompt.style.cssText = "position:fixed;bottom:20px;left:20px;z-index:2147483647;display:flex;gap:8px;padding:10px;background:#1f3651;border-radius:10px";
      for (const [label, action] of [["Выбрать файлы на Mac", choose], ["Отмена", cancel]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.style.cssText = "font:15px system-ui;padding:8px 14px;cursor:pointer";
        button.addEventListener("click", event => { if (event.isTrusted) action(); });
        prompt.appendChild(button);
      }
      document.body.appendChild(prompt);
    });
  };
})();
