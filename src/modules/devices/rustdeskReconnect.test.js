import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const adapter = readFileSync(new URL("../../../src-tauri/src/device_access/rustdesk-reconnect.js", import.meta.url), "utf8");
const operator = "https://rustdesk.com/web/";
class CloseEvent {
  constructor(code, reason = "") { Object.assign(this, { code, reason }); }
}

function page({ url = operator, frame = false, firstFrame = true, desktop = true } = {}) {
  vi.useFakeTimers();
  let button;
  const events = {};
  const register = (name, fn) => { events[name] = fn; };
  const send = vi.fn();
  const native = vi.fn(() => "handled");
  const conn = {
    _closeGeneration: 0, _firstFrame: firstFrame, _restartingRemoteDevice: false,
    isNormalRemoteSession: () => desktop, msgbox: native, _ws: { _status: "open" },
    get _id() { throw new Error("ID read"); },
    get _password() { throw new Error("password read"); },
  };
  const window = { addEventListener: register, curConn: conn, setByName: send };
  window.top = frame ? {} : window;
  const document = {
    hidden: false, addEventListener: register,
    body: { appendChild(element) { button = element; } },
    createElement() {
      return {
        style: {}, remove() { button = undefined; },
        addEventListener(name, fn) { this[name] = fn; },
      };
    },
  };
  const navigator = { onLine: true };
  const location = new URL(url);
  runInNewContext(adapter, {
    window, document, navigator, location, Date, Error, Event, CloseEvent, setInterval, clearInterval,
  });
  const wait = (ms) => vi.advanceTimersByTime(ms);
  wait(500);
  function error(message) { return conn.msgbox("error", "Connection Error", message, ""); }
  function rtcFailure() {
    Object.assign(conn._ws, { _opened: true, _closed: true, _status: new Error("WebRTC connection failed") });
    return error("WebRTC connection failed");
  }
  function drop(code = 1006) {
    Object.assign(conn._ws, { _tag: "relay", _status: new CloseEvent(code) });
    error("Connection closed, code: " + code);
  }
  function serverFailure() {
    conn._closeGeneration++;
    conn._ws = { _tag: "rendezvous", _isRendezvous: true, _status: new CloseEvent(1006) };
    error("Failed to connect to rendezvous server, wss://example.test");
  }
  return {
    conn, window, events, document, navigator, location, native, send, wait,
    error, rtcFailure, drop, serverFailure, get button() { return button; },
  };
}

afterEach(() => vi.useRealTimers());

describe("RustDesk Web V2 recovery on Mac", () => {
  it.each([
    { url: "http://rustdesk.com/web/" }, { url: "https://rustdesk.com:444/web/" },
    { url: "https://rustdesk.com.invalid/web/" }, { url: "https://rustdesk.com/web/auth" },
    { url: "https://www.rustdesk.com/web/" }, { frame: true },
  ])("ignores other pages and frames %o", (options) => {
    const p = page(options);
    expect(p.events).toEqual({});
    expect(p.conn.msgbox).toBe(p.native);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves native notices, waits for connectivity and retries once after five seconds", () => {
    const p = page();
    p.navigator.onLine = false;
    expect(p.rtcFailure()).toBe("handled");
    expect(p.native).toHaveBeenCalledWith("error", "Connection Error", "WebRTC connection failed", "");
    expect(p.native.mock.contexts[0]).toBe(p.conn);
    p.wait(10000);
    expect(p.button.textContent).toContain("ждёт");
    p.navigator.onLine = true;
    p.events.online();
    expect(p.button.textContent).toContain("5 с");
    p.wait(4999);
    expect(p.send).not.toHaveBeenCalled();
    p.wait(1);
    expect(p.send).toHaveBeenCalledWith("reconnect", "");
    expect(p.button).toBeUndefined();
    p.rtcFailure();
    p.wait(60000);
    expect(p.send).toHaveBeenCalledOnce();
  });

  it("starts a fresh cancellation window when the network returns during a countdown", () => {
    const p = page();
    p.rtcFailure();
    p.wait(4500);
    p.navigator.onLine = false;
    p.events.offline();
    p.wait(15000);
    p.navigator.onLine = true;
    p.events.online();
    p.wait(4999);
    expect(p.send).not.toHaveBeenCalled();
    p.wait(1);
    expect(p.send).toHaveBeenCalledOnce();
  });

  it("leaves a native countdown alone unless the same session then fails to reach rendezvous", () => {
    const p = page();
    p.conn._ws._tag = "relay";
    p.conn._ws._status = new Event("error");
    p.error("[object Event]");
    p.drop();
    p.wait(2000);
    expect(p.button).toBeUndefined();
    p.serverFailure();
    p.wait(5500);
    expect(p.send).toHaveBeenCalledOnce();
  });

  it.each([
    ["native countdown", p => p.drop()],
    ["normal close", p => { p.drop(1000); p.serverFailure(); }],
    ["denial", p => { p.error("Rejected by peer"); p.serverFailure(); }],
    ["server failure before a retry", p => p.serverFailure()],
    ["unverified message", p => p.error("WebRTC connection failed")],
    ["another protocol version", p => { p.rtcFailure(); delete p.conn._closeGeneration; }],
    ["an expired native retry", p => { p.drop(); p.wait(60000); p.serverFailure(); }],
    ["a native restart", p => { p.drop(); p.conn._closeGeneration++; p.serverFailure(); }],
    ["unverified transport", p => { p.conn._ws = {}; p.rtcFailure(); }],
    ["an unsolicited user-visible dialog", p => { p.rtcFailure(); p.conn.msgbox("input-2fa", "", ""); }],
    ["cancel control removed", p => { p.rtcFailure(); p.wait(500); p.button.isConnected = false; }],
    ["another client", p => { p.rtcFailure(); p.window.curConn = Object.create(p.conn); }],
    ["manual disconnect", p => { p.rtcFailure(); p.window.curConn = undefined; }],
    ["a new transport", p => { p.rtcFailure(); p.conn._ws = { ...p.conn._ws }; }],
    ["another retry", p => { p.rtcFailure(); p.conn._closeGeneration++; }],
    ["recovery", p => { p.rtcFailure(); p.conn._ws._status = "open"; }],
    ["restart", p => { p.rtcFailure(); p.conn._restartingRemoteDevice = true; }],
    ["approval", p => { p.drop(); p.conn.msgbox("wait-remote-accept-nook", "Prompt", ""); p.serverFailure(); }],
    ["password", p => { p.rtcFailure(); p.conn.msgbox("input-password", "Password Required", ""); }],
    ["login failure", p => { p.rtcFailure(); p.conn.msgbox("error", "Login Error", ""); }],
    ["unverified connection", p => { p.rtcFailure(); p.conn._continueInsecureConnection = () => {}; }],
    ["manual input", p => { p.drop(); p.events.pointerdown(); p.serverFailure(); }],
    ["key press", p => { p.rtcFailure(); p.events.keydown(); }],
    ["cancel button", p => { p.rtcFailure(); p.wait(1000); p.button.click(); }],
    ["hidden page", p => { p.rtcFailure(); p.events.visibilitychange(); }],
    ["navigation", p => { p.rtcFailure(); p.location.pathname = "/account"; }],
    ["closing window", p => { p.rtcFailure(); p.events.pagehide(); p.events.online(); }],
    ["expired outage", p => { p.rtcFailure(); p.navigator.onLine = false; p.wait(60000); p.navigator.onLine = true; }],
  ])("does not retry after %s", (_, simulate) => {
    const p = page();
    simulate(p);
    p.wait(90000);
    expect(p.send).not.toHaveBeenCalled();
    expect(p.button).toBeUndefined();
  });

  it.each([{ firstFrame: false }, { desktop: false }])("requires a live remote desktop %o", (options) => {
    const p = page(options);
    expect(p.conn.msgbox).toBe(p.native);
    p.rtcFailure();
    p.wait(10000);
    expect(p.send).not.toHaveBeenCalled();
  });

  it("only rearms on a new first frame after a successful reconnect", () => {
    const p = page();
    p.drop();
    p.conn._closeGeneration++;
    p.conn._ws = { _status: "open" };
    p.conn.msgbox("wait-remote-accept-nook", "Prompt", "");
    p.rtcFailure();
    p.wait(10000);
    expect(p.send).not.toHaveBeenCalled();
    p.conn._ws = { _status: "open" };
    p.conn._firstFrame = false;
    p.conn.msgbox("", "", "");
    p.conn._firstFrame = true;
    p.rtcFailure();
    p.wait(5500);
    expect(p.send).toHaveBeenCalledOnce();
  });
});
