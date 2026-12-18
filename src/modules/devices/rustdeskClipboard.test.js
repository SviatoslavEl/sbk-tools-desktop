import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const adapter = readFileSync(new URL("../../../src-tauri/src/device_access/rustdesk-clipboard.js", import.meta.url), "utf8");

function element(tag, role) {
  return {
    matches(selector) { return selector.split(",").includes(tag) || !!role && selector.includes(`[role="${role}"]`); },
    closest(selector) { return this.matches(selector) ? this : null; },
  };
}

function page(url = "https://rustdesk.com/web/", child = false) {
  const handlers = {};
  const frames = [];
  const surface = { ...element("div"), id: "hiddenInput", isContentEditable: true,
    focus: vi.fn(() => { document.activeElement = surface; }) };
  const document = { activeElement: surface, body: element("body"), hasFocus: () => true,
    getElementById: id => id === "hiddenInput" ? surface : null, querySelectorAll: () => [] };
  const session = {
    _serverPerms: { keyboardEnabled: true, clipboardEnabled: true },
    _closeGeneration: 0, _ws: { _status: "open" }, inputMouse: vi.fn(() => "sent"),
    _firstFrame: true, isNormalRemoteSession: () => true,
    getToggleOption: () => false, inputString: vi.fn(),
  };
  const window = {
    curConn: session,
    addEventListener(name, fn, capture) { if (capture || name === "blur") handlers[name] = fn; },
  };
  window.top = child ? {} : window;
  const native = { read: vi.fn(), readText: vi.fn(), write: vi.fn(), writeText: vi.fn() };
  const navigator = { clipboard: Object.create(native) };
  runInNewContext(adapter, { window, document, navigator, location: new URL(url),
    requestAnimationFrame: callback => frames.push(callback) });

  const data = { files: [], getData: vi.fn(() => "Отчёт\nстрока 2") };
  function fire(type, overrides = {}) {
    const event = {
      type, isTrusted: true, target: document.activeElement, clipboardData: data, pointerId: 1,
      composedPath() { return [this.target, document.body, document, window]; },
      preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), ...overrides,
    };
    handlers[type]?.(event);
    return event;
  }
  function paint() { frames.splice(0).forEach(fn => fn()); }
  function settle() { paint(); paint(); }
  function click(target = element("canvas"), mask = 9) {
    const down = fire("pointerdown", { target });
    document.activeElement = target;
    if (mask !== null) session.inputMouse(mask, 1, 2, false, false, false, false);
    fire("pointerup", { target });
    return down;
  }
  return { window, document, surface, handlers, session, native, clipboard: navigator.clipboard, data,
    fire, paint, settle, click };
}

describe("RustDesk desktop focus on Mac", () => {
  it("recovers lost first-frame focus once without a click, including after reconnect", () => {
    const p = page();
    p.fire("focusin");
    p.document.activeElement = p.document.body;
    p.settle();
    expect(p.surface.focus).toHaveBeenCalledOnce();
    p.fire("focusin");
    p.document.activeElement = p.document.body;
    p.settle();
    expect(p.surface.focus).toHaveBeenCalledOnce();
    p.session._closeGeneration++;
    p.fire("focusin", { target: p.surface });
    p.settle();
    expect(p.surface.focus).toHaveBeenCalledTimes(2);
  });

  it.each(["map", "translate"])("restores %s input after Flutter focuses its semantics overlay", mode => {
    const p = page();
    p.session.getOption = () => mode;
    const send = p.session.inputMouse;
    const overlay = element("flt-semantics", "button");
    const down = p.fire("pointerdown", { target: overlay });
    const args = [9, 1, 2, false, false, false, false];
    expect(p.session.inputMouse(...args)).toBe("sent");
    p.document.activeElement = p.document.body;
    p.settle();
    expect(p.surface.focus).not.toHaveBeenCalled();
    p.session.inputMouse(10, ...args.slice(1));
    p.fire("pointerup", { target: overlay });
    p.paint();
    p.document.activeElement = element("flutter-view");
    p.document.activeElement.shadowRoot = { activeElement: overlay };
    p.paint();
    expect(send.mock.calls).toEqual([args, [10, ...args.slice(1)]]);
    expect(send.mock.contexts.every(receiver => receiver === p.session)).toBe(true);
    expect(down.preventDefault).not.toHaveBeenCalled();
    expect(down.stopImmediatePropagation).not.toHaveBeenCalled();
    expect(p.surface.focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    expect(p.data.getData).not.toHaveBeenCalled();
    expect(p.fire("keydown", { code: "KeyV", metaKey: true }).stopImmediatePropagation).toHaveBeenCalledOnce();
    p.fire("paste");
    expect(p.session.inputString).toHaveBeenCalledOnce();
  });

  it("does not mistake local clicks, motion, wake-up calls or synthetic events for desktop clicks", () => {
    const p = page();
    const target = element("canvas");
    p.click(target, null);
    p.session.inputMouse(9);
    p.settle();
    p.click(target, 0);
    p.settle();
    p.fire("pointerdown", { target, isTrusted: false });
    p.session.inputMouse(9, 1, 2, false, false, false, false);
    p.fire("pointerup", { target });
    p.settle();
    expect(p.surface.focus).not.toHaveBeenCalled();
  });

  it.each([
    ["password", p => { p.document.activeElement = element("input"); }],
    ["Flutter text field", p => { p.document.activeElement = element("flt-semantics", "textbox"); }],
    ["shadow input", p => { p.document.activeElement.shadowRoot = { activeElement: element("textarea") }; }],
    ["dialog", p => { p.document.querySelectorAll = () => [{ getClientRects: () => [{}] }]; }],
    ["focus loss", p => p.fire("blur")],
    ["hidden page", p => { p.document.hidden = true; }],
    ["subsequent local click", p => p.click(element("button"), null)],
    ["removed keyboard surface", p => { p.document.getElementById = () => null; }],
    ["new connection", p => { p.session._closeGeneration++; }],
    ["closed transport", p => { p.session._ws._status = "closed"; }],
    ["view only", p => { p.session.getToggleOption = key => key === "view-only"; }],
    ["permission revoked", p => { p.session._serverPerms.keyboardEnabled = false; }],
  ])("cancels the pending focus on %s", (_, change) => {
    const p = page();
    p.click();
    change(p);
    p.settle();
    expect(p.surface.focus).not.toHaveBeenCalled();
  });
});

describe("RustDesk clipboard on Mac", () => {
  it.each([
    ["https://rustdesk.com/web/", true], ["https://rustdesk.com/account", false],
    ["https://rustdesk.com.evil.example/web/", false], ["https://dostup.kontur.ru/operator", false],
    ["http://rustdesk.com/web/", false], ["https://rustdesk.com:444/web/", false],
  ])("leaves other pages and frames alone %s %s", (url, child) => {
    const p = page(url, child);
    expect(p.clipboard.read).toBe(p.native.read);
    expect(p.clipboard.readText).toBe(p.native.readText);
    expect(p.handlers).toEqual({});
  });

  it("reports an empty clipboard on every automatic probe, preserving client writes", async () => {
    const p = page("https://www.rustdesk.com/web/index.html");
    for (const type of ["load", "focus", "mousedown", "click"]) {
      p.fire(type);
      expect(await p.clipboard.read()).toEqual([]);
      expect(await p.clipboard.readText()).toBe("");
    }
    expect(p.native.read).not.toHaveBeenCalled();
    expect(p.native.readText).not.toHaveBeenCalled();
    expect(p.session.inputString).not.toHaveBeenCalled();
    expect(p.clipboard.write).toBe(p.native.write);
    expect(p.clipboard.writeText).toBe(p.native.writeText);
  });

  it("keeps the system Command+V action and sends plain text once, only on paste", async () => {
    const p = page();
    for (const type of ["keydown", "keyup"]) {
      const event = p.fire(type, { code: "KeyV", key: "м", metaKey: true });
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
    }
    expect(p.data.getData).not.toHaveBeenCalled();
    expect(p.session.inputString).not.toHaveBeenCalled();
    const event = p.fire("paste");
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(p.data.getData.mock.calls).toEqual([["text/plain"]]);
    expect(p.session.inputString.mock.calls).toEqual([["Отчёт\nстрока 2"]]);
    expect(await p.clipboard.readText()).toBe("");
    expect(p.native.readText).not.toHaveBeenCalled();
  });

  it("accepts each system Paste menu action without requiring a keydown", () => {
    const p = page();
    p.fire("paste");
    p.fire("paste");
    expect(p.session.inputString).toHaveBeenCalledTimes(2);
    expect(p.native.read).not.toHaveBeenCalled();
    expect(p.native.readText).not.toHaveBeenCalled();
  });

  it("preserves remote Control+C/V, composition and other keyboard shortcuts", () => {
    const p = page();
    for (const opt of [
      { code: "KeyC" }, { code: "KeyC", metaKey: false, ctrlKey: true },
      { metaKey: false, ctrlKey: true }, { isComposing: true },
      { shiftKey: true }, { altKey: true }, { isTrusted: false },
    ]) {
      const event = p.fire("keydown", { code: "KeyV", metaKey: true, ...opt });
      expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("leaves synthetic events, password fields and unfocused surfaces alone", () => {
    const p = page();
    const surface = p.document.activeElement;
    const events = [p.fire("paste", { isTrusted: false }), p.fire("paste", { defaultPrevented: true })];
    p.document.activeElement = { id: "password" };
    events.push(p.fire("paste"), p.fire("paste", { target: surface }));
    p.document.activeElement = surface;
    p.document.hasFocus = () => false;
    events.push(p.fire("paste"));
    for (const event of events) expect(event.preventDefault).not.toHaveBeenCalled();
    expect(p.data.getData).not.toHaveBeenCalled();
    expect(p.session.inputString).not.toHaveBeenCalled();
  });

  it.each([
    ["no session", p => { p.window.curConn = undefined; }],
    ["before first frame", p => { p.session._firstFrame = false; }],
    ["file transfer", p => { p.session.isNormalRemoteSession = () => false; }],
    ["view only", p => { p.session.getToggleOption = key => key === "view-only"; }],
    ["local clipboard disabled", p => { p.session.getToggleOption = key => key === "disable-clipboard"; }],
    ["peer denies clipboard", p => { p.session._serverPerms.clipboardEnabled = false; }],
    ["peer denies keyboard", p => { p.session._serverPerms.keyboardEnabled = false; }],
    ["unknown permissions", p => { delete p.session._serverPerms; }],
    ["unknown client options", p => { delete p.session.getToggleOption; }],
    ["missing input method", p => { delete p.session.inputString; }],
    ["files", p => { p.data.files.push({}); }],
  ])("keeps data out of both the hidden field and remote input with %s", (_, setup) => {
    const p = page();
    const send = p.session.inputString;
    setup(p);
    expect(p.fire("paste").preventDefault).toHaveBeenCalledOnce();
    expect(p.data.getData).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores clipboard contents without plain text", () => {
    const p = page();
    p.data.getData.mockReturnValue("");
    p.fire("paste");
    expect(p.session.inputString).not.toHaveBeenCalled();
  });
});

describe("restoring focus on a physical shortcut after a later Flutter repaint", () => {
  it.each(["flutter-view", "canvas", "flt-semantics", "body"])("redirects Command+V from %s before the native paste", tag => {
    const p = page();
    p.document.activeElement = tag === "body" ? p.document.body : element(tag);
    const key = p.fire("keydown", { code: "KeyV", metaKey: true });
    expect(key.stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(p.surface.focus).toHaveBeenCalledOnce();
    expect(p.data.getData).not.toHaveBeenCalled();
    p.fire("paste");
    expect(p.session.inputString).toHaveBeenCalledOnce();
  });
  it.each(["ControlLeft", "ControlRight", "KeyA"])("handles %s with and without separate modifier", code => {
    const p = page();
    p.document.activeElement = element("flutter-view");
    p.fire("keydown", { code, ctrlKey: true });
    expect(p.document.activeElement).toBe(p.surface);
    expect(p.data.getData).not.toHaveBeenCalled();
  });
  it.each(["input", "textarea", "button", "select"])("never takes a gesture from %s", tag => {
    const p = page();
    p.document.activeElement = element(tag);
    p.fire("keydown", { code: "KeyV", metaKey: true });
    expect(p.surface.focus).not.toHaveBeenCalled();
  });
});
