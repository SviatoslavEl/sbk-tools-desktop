import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const adapter = readFileSync(new URL("../../../src-tauri/src/device_access/rustdesk-mac.js", import.meta.url), "utf8");

function page(url = "https://rustdesk.com/web/", child = false) {
  const events = {}, saved = [], sent = [], urls = new Map();
  const original = vi.fn();
  const register = (name, action) => { events[name] = action; };
  const window = { addEventListener: register, streamSaver: { version: {major: 2}, createWriteStream: original } };
  window.top = child ? {} : window;
  const surface = { id: "hiddenInput", isContentEditable: true, dispatchEvent(e) { sent.push(e); } };
  const document = {
    addEventListener: register, body: { appendChild() {} },
    activeElement: surface, hasFocus: () => true,
    createElement() {
      return {
        style: {}, remove() {}, setAttribute() {},
        click() { saved.push([this.download, urls.get(this.href)]); },
      };
    },
  };
  runInNewContext(adapter, {
    window, document, location: new URL(url), setTimeout: vi.fn(),
    KeyboardEvent: class { constructor(type, data) { Object.assign(this, {type}, data); } },
    Uint8Array, WritableStream, Blob, URL: {
      createObjectURL(blob) { const id = "blob:" + urls.size; urls.set(id, blob); return id; },
      revokeObjectURL(id) { urls.delete(id); },
    },
  });
  events.DOMContentLoaded?.();
  events.load?.();
  const keyboard = (code, options = {}) => {
    const event = { type: "keydown", target: surface, isTrusted: true, code,
      ctrlKey: true, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), ...options };
    events[event.type]?.(event);
    return event;
  };
  return { write: window.streamSaver.createWriteStream, original, saved, sent, keyboard, events };
}

describe("RustDesk operator on Mac", () => {
  it.each([
    ["https://rustdesk.com/web/", true], ["https://rustdesk.com/account", false],
    ["https://rustdesk.com.evil.example/web/", false], ["https://dostup.kontur.ru/operator", false],
    ["http://rustdesk.com/web/", false], ["https://rustdesk.com:444/web/", false],
  ])("does not install on unrelated pages or subframes %s %s", (url, child) => {
    const p = page(url, child);
    expect(p.write).toBe(p.original);
    expect(p.events).toEqual({});
  });

  it("downloads exact bytes, retaining only the leaf name and not reused buffers", async () => {
    const p = page();
    const writer = p.write("folder/проверка.txt", {size: 4}).getWriter();
    const chunk = new Uint8Array([0x00, 0x80]);
    await writer.write(chunk);
    chunk.set([0xfd, 0xff]);
    await writer.write(chunk);
    expect(p.saved).toHaveLength(0);
    await writer.close();
    expect(p.saved[0][0]).toBe("проверка.txt");
    expect([...new Uint8Array(await p.saved[0][1].arrayBuffer())]).toEqual([0,128,253,255]);
  });

  it("never downloads incomplete, overlong, cancelled or unsafe files", async () => {
    const p = page();
    const w = () => p.write("one.txt", {size: 1}).getWriter();
    await expect(w().close()).rejects.toThrow();
    await expect(w().write(new Uint8Array(2))).rejects.toThrow();
    await w().abort();
    expect(() => p.write("..")).toThrow();
    expect(() => p.write(".hidden")).toThrow();
    expect(p.saved).toHaveLength(0);
  });

  it("supplies missing Control events and transmits physical S without Cyrillic text", () => {
    const p = page();
    const chord = p.keyboard("KeyS", {key: "ы"});
    expect(chord.preventDefault).toHaveBeenCalledOnce();
    expect(p.sent.map(e => [e.type, e.code, e.key, e.ctrlKey])).toEqual([
      ["keydown", "ControlLeft", "Control", true], ["keydown", "KeyS", "", true],
      ["keyup", "ControlLeft", "Control", false],
    ]);
  });

  it("does not duplicate a held Control, resets after focus loss", () => {
    const p = page();
    p.keyboard("ControlRight");
    p.keyboard("KeyA");
    p.keyboard("KeyA", {type:"keyup"});
    expect(p.sent.map(e => e.code)).toEqual(["KeyA"]);
    p.events.blur();
    p.keyboard("KeyZ");
    expect(p.sent.map(e => e.code)).toEqual(["KeyA","ControlLeft","KeyZ","ControlLeft"]);
  });

  it("leaves text, password fields, Command, composition and untrusted input alone", () => {
    const p = page();
    for (const opt of [{ctrlKey:false}, {target:{id:"password"}}, {metaKey:true}, {isComposing:true}, {altKey:true}, {isTrusted:false}]) {
      expect(p.keyboard("KeyS", opt).preventDefault).not.toHaveBeenCalled();
    }
    expect(p.sent).toEqual([]);
  });
});
