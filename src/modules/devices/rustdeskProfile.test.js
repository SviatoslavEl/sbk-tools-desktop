import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { importProfile } from "./serverProfile";

const script = readFileSync(new URL("../../../src-tauri/src/device_access/rustdesk-profile.js", import.meta.url), "utf8");
const profile = importProfile(JSON.stringify({ host: "rd.test", key: btoa("k".repeat(32)), relay: "", api: "" }));
function page(url, { child, fail } = {}) {
  const values = new Map([["wc-api-server", "other.test"], ["wc-relay-server", "old.test"], ["preference", "ok"]]);
  const localStorage = {
    removeItem: name => values.delete(name),
    setItem(name, value) { if (fail === "quota") throw new Error(); if (!fail) values.set(name, value); },
    getItem: name => values.get(name),
  };
  const window = { stop: vi.fn() };
  window.top = child ? {} : window;
  const document = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
  runInNewContext(script.replace("/*SERVER_PROFILE*/", JSON.stringify(profile)), {
    location: new URL(url), document, window, localStorage,
  });
  return { values, window, document };
}

it.each(["https://rustdesk.com/web/", "https://www.rustdesk.com/web/index.html"])("configures just the two operator settings before %s starts", (url) => {
  const { values, window } = page(url);
  expect(Object.fromEntries(values)).toEqual({ "wc-custom-rendezvous-server": profile.host, "wc-key": profile.key, preference: "ok" });
  expect(window.stop).not.toHaveBeenCalled();
});
it.each(["https://rustdesk.com/web/login", "https://rustdesk.com.invalid/web/", "http://rustdesk.com/web/", "https://rustdesk.com:444/web/", "https://dostup.kontur.ru/operator"])("does not export settings to %s or its child frame", (url) => {
  for (const { values } of [page(url), page("https://rustdesk.com/web/", { child: true })]) {
    expect(values.has("wc-key")).toBe(false);
    expect(values.get("wc-api-server")).toBe("other.test");
  }
});
it.each(["quota", "discard"])("stops a failed import (%s) before the public client loads", fail => {
  const { document, window } = page("https://rustdesk.com/web/", { fail });
  expect(window.stop).toHaveBeenCalledOnce();
  expect(document.write).toHaveBeenCalledWith(expect.stringContaining("не смогла настроить сервер"));
});
