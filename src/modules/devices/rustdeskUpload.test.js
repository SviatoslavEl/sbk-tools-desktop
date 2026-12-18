import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const adapter = readFileSync(new URL("../../../src-tauri/src/device_access/rustdesk-upload.js", import.meta.url), "utf8");

function page({ url = "https://rustdesk.com/web/", child = false, native = {} } = {}) {
  const lifecycle = {};
  const window = {
    ...native,
    addEventListener(name, fn) { lifecycle[name] = fn; },
    removeEventListener(name) { delete lifecycle[name]; },
    curConn: { _ws: { _status: "open" }, _isFileTransfer: true, _closeGeneration: 0,
      _serverPerms: { fileTransferEnabled: true } },
  };
  window.top = child ? {} : window;
  const navigator = { userActivation: { isActive: true } };
  const handlers = {};
  const input = {
    files: [], style: {}, click: vi.fn(), remove: vi.fn(),
    addEventListener(name, fn) { handlers[name] = fn; },
  };
  const buttons = [];
  const prompt = { style: {}, remove: vi.fn(), appendChild(button) { buttons.push(button); } };
  const document = {
    hidden: false, hasFocus: () => true, body: { appendChild: vi.fn() },
    createElement(tag) {
      if (tag === "div") return prompt;
      if (tag === "button") return { style: {}, addEventListener(name, fn) { this[name] = fn; } };
      expect(tag).toBe("input");
      return input;
    },
  };
  runInNewContext(adapter, { window, document, navigator, location: new URL(url),
    Blob, File, DOMException, Uint8Array, ArrayBuffer, ReadableStream });
  function choose(...files) {
    input.files = files;
    const type = files.length ? "change" : "cancel";
    handlers[type]({ type, target: input, isTrusted: true });
  }
  return { window, input, choose, navigator, buttons, prompt, lifecycle };
}

const sample = () => new File([new Uint8Array([0, 1, 128, 255, 13, 10, 52])], "Проверка.bin");
const start = (p) => p.window.showOpenFilePicker({ multiple: true });
const reader = (file) => file.stream().getReader({ mode: "byob" });

describe("RustDesk upload on Mac", () => {
  it.each([
    ["https://rustdesk.com/web/", true], ["https://rustdesk.com/account", false],
    ["https://rustdesk.com.example.org/web/", false], ["https://dostup.kontur.ru/operator", false],
    ["http://rustdesk.com/web/", false], ["https://rustdesk.com:444/web/", false],
  ])("ignores unrelated pages and subframes %s %s", (url, child) => {
    const { window } = page({ url, child });
    expect(window.showOpenFilePicker).toBeUndefined();
    expect(window.FileSystemFileHandle).toBeUndefined();
    expect(window.FileSystemDirectoryHandle).toBeUndefined();
  });

  it("leaves a native picker and handles unchanged", () => {
    const native = { showOpenFilePicker: vi.fn(), FileSystemFileHandle: class {}, FileSystemDirectoryHandle: class {} };
    const { window } = page({ native });
    for (const [name, value] of Object.entries(native)) expect(window[name]).toBe(value);
  });

  it.each([
    ["with no connection", (p) => { p.window.curConn = null; }],
    ["outside file transfer", (p) => { p.window.curConn._isFileTransfer = false; }],
    ["without permission", (p) => { p.window.curConn._serverPerms.fileTransferEnabled = false; }],
    ["without permission data", (p) => { delete p.window.curConn._serverPerms; }],
    ["while disconnected", (p) => { p.window.curConn._ws._status = "closed"; }],
  ])("never opens the file dialog %s", async (_, change) => {
    const p = page();
    change(p);
    await expect(start(p)).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.click).not.toHaveBeenCalled();
  });

  it("waits for a trusted click if the original activation has expired", async () => {
    const p = page();
    p.navigator.userActivation.isActive = false;
    const pending = start(p);
    expect(p.input.click).not.toHaveBeenCalled();
    const select = p.buttons.find((b) => b.textContent.includes("Выбрать"));
    select.click({ isTrusted: false });
    expect(p.input.click).not.toHaveBeenCalled();
    p.navigator.userActivation.isActive = true;
    select.click({ isTrusted: true });
    expect(p.input.click).toHaveBeenCalledOnce();
    p.choose(sample());
    await expect(pending).resolves.toHaveLength(1);
    expect(p.prompt.remove).toHaveBeenCalledOnce();
  });

  it("allows cancellation of the fallback prompt before opening a file dialog", async () => {
    const p = page();
    p.navigator.userActivation.isActive = false;
    const pending = start(p);
    p.buttons.find((b) => b.textContent === "Отмена").click({ isTrusted: true });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.click).not.toHaveBeenCalled();
    expect(p.prompt.remove).toHaveBeenCalledOnce();
  });

  it("cancels without returning handles and removes the picker", async () => {
    const p = page();
    const pending = start(p);
    p.choose();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.remove).toHaveBeenCalledOnce();
  });

  it("prevents concurrent invitations and cancels outstanding requests when leaving the operator", async () => {
    const p = page();
    const pending = start(p);
    await expect(start(p)).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.click).toHaveBeenCalledOnce();
    p.lifecycle.pagehide();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.remove).toHaveBeenCalledOnce();
  });

  it.each([
    ["another session", (conn, w) => { w.curConn = { ...conn }; }],
    ["a reconnect", (conn) => { conn._closeGeneration++; }],
    ["replacement of the transport", (conn) => { conn._ws = { _status: "open" }; }],
    ["revoked permission", (conn) => { conn._serverPerms.fileTransferEnabled = false; }],
  ])("discards the selection after %s", async (_, change) => {
    const p = page();
    const pending = start(p);
    change(p.window.curConn, p.window);
    p.choose(sample());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(p.input.remove).toHaveBeenCalledOnce();
  });

  it("reads only requested slices, preserves binary data and returns an empty view at EOF", async () => {
    const p = page();
    const source = sample();
    const slice = vi.spyOn(source, "slice");
    const full = vi.spyOn(source, "arrayBuffer");
    const pending = start(p);
    expect(p.input.type).toBe("file");
    expect(p.input.multiple).toBe(true);
    expect(p.input.click).toHaveBeenCalledOnce();
    p.choose(source);
    const [handle] = await pending;
    expect(p.input.remove).toHaveBeenCalledOnce();
    expect(handle).toBeInstanceOf(p.window.FileSystemFileHandle);
    expect(handle).not.toBeInstanceOf(p.window.FileSystemDirectoryHandle);
    expect(handle.name).toBe(source.name);
    const file = await handle.getFile();
    expect(file.size).toBe(source.size);
    const stream = reader(file);
    expect(slice).not.toHaveBeenCalled();
    for (const values of [[0, 1, 128], [255, 13, 10], [52], []]) {
      const result = await stream.read(new Uint8Array(3));
      expect(result.done).toBe(values.length === 0);
      expect(result.value).toBeInstanceOf(Uint8Array);
      expect([...result.value]).toEqual(values);
    }
    expect(full).not.toHaveBeenCalled();
    expect(slice).toHaveBeenCalledTimes(3);
  });

  it("returns independent handles for several selected files including an empty file", async () => {
    const p = page();
    const pending = start(p);
    p.choose(sample(), new File([], "empty.txt"));
    const handles = await pending;
    expect(handles.map((h) => h.name)).toEqual(["Проверка.bin", "empty.txt"]);
    const [first, second] = await Promise.all(handles.map((h) => h.getFile()));
    expect(await reader(second).read(new Uint8Array(8))).toEqual({ value: new Uint8Array(0), done: true });
    const data = await reader(first).read(new Uint8Array(8));
    expect([...data.value]).toEqual([0, 1, 128, 255, 13, 10, 52]);
  });

  it("caps each read at 128 KiB and fills only the caller's requested view", async () => {
    const p = page();
    const blockSize = 128 * 1024;
    const bytes = new Uint8Array(20 * blockSize + 1);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
    const source = new File([bytes], "blocks.bin");
    const slice = vi.spyOn(source, "slice");
    const pending = start(p);
    p.choose(source);
    const [handle] = await pending;
    const stream = reader(await handle.getFile());
    const buffer = new Uint8Array(2 * blockSize + 2).fill(255);
    let offset = 0;
    for (let i = 0; i < 21; i++) {
      const { value, done } = await stream.read(buffer.subarray(1, -1));
      expect(done).toBe(false);
      expect(value.length).toBe(Math.min(blockSize, bytes.length - offset));
      expect(Buffer.from(value).equals(bytes.subarray(offset, offset + value.length))).toBe(true);
      expect(buffer[0]).toBe(255);
      expect(buffer[blockSize + 1]).toBe(255);
      expect(slice).toHaveBeenNthCalledWith(i + 1, offset, offset + value.length);
      offset += value.length;
    }
    expect(offset).toBe(bytes.length);
    expect((await stream.read(buffer)).done).toBe(true);
  });

  it("drops bytes already being read when permission is revoked", async () => {
    const p = page();
    const pending = start(p);
    p.choose(sample());
    const [handle] = await pending;
    const stream = reader(await handle.getFile());
    const buffer = new Uint8Array(7);
    const read = stream.read(buffer);
    p.window.curConn._serverPerms.fileTransferEnabled = false;
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(buffer).toEqual(new Uint8Array(7));
  });

  it("rejects further reads and handle reuse after a session change", async () => {
    const p = page();
    const pending = start(p);
    p.choose(sample());
    const [handle] = await pending;
    const stream = reader(await handle.getFile());
    await stream.read(new Uint8Array(1));
    p.window.curConn._closeGeneration++;
    await expect(handle.getFile()).rejects.toMatchObject({ name: "AbortError" });
    await expect(stream.read(new Uint8Array(2))).rejects.toMatchObject({ name: "AbortError" });
  });
});
