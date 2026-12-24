import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { Session, inviteLifetime, type Exchange, type RemoteIdentity } from "../collaboration/session";
import { RemotePanel } from "./RemotePanel";

const mac: RemoteIdentity = { device: "ADADAD121212", platform: "Mac" };
const win: RemoteIdentity = { device: "DEDEDE343434", platform: "Windows" };
const empty = { file: "", text: "", share: "" };

async function room(online: boolean) {
  const values = new Map<string, string>();
  const store: Exchange = {
    get: async (id, slot) => values.get(id + slot) ?? null,
    put: async (id, slot, value, create) => {
      if (create === values.has(id + slot)) throw new Error("Слот занят или удалён");
      values.set(id + slot, value);
    },
    remove: async (id, slot) => { values.delete(id + slot); },
  };
  const origin = online ? "https://relay.example.org" : undefined;
  const host = await Session.invite("owner", origin, store, mac);
  const code = host.view().code;
  const join = () => Session.join("peer", code, origin, store, win);
  const connect = async () => {
    const guest = await join();
    await host.tick();
    await host.accept();
    await guest.tick();
    await host.tick();
    return guest;
  };
  return { values, store, host, code, join, connect, origin };
}

afterEach(() => vi.useRealTimers());

it("offers both Remote routes and no automatic capture", () => {
  const html = renderToStaticMarkup(createElement(RemotePanel));
  for (const label of ["Через интернет", "Общая папка", "Создать сеанс", "Запросить подключение"]) expect(html).toContain(label);
  expect(html).not.toContain("Передать текст");
  expect(html).not.toContain("type=\"file\"");
});

describe.each([false, true])("Remote via internet = %s", online => {
  it("isolates codes by mode, rejects self and waits for explicit approval on the host", async () => {
    const { host, code, origin, store, join, values } = await room(online);
    expect(code.startsWith(online ? "SBK-W-" : "SBK-L-")).toBe(true);
    await expect(Session.join("peer", code, online ? undefined : "https://relay.example.org", store, win)).rejects.toThrow("Remote");
    await expect(Session.join("peer", (online ? "WEB-" : "") + code.slice(6), origin, store)).rejects.toThrow();
    await expect(Session.join("owner", code, origin, store, mac)).rejects.toThrow("другом устройстве");
    const guest = await join();
    await expect(join()).rejects.toThrow();
    const seen = await host.tick();
    expect(seen).toMatchObject({ phase: "request", peer: "peer", remote: { ...win, ...empty }, code: "" });
    expect(guest.view()).toMatchObject({ phase: "waiting", verification: seen.verification, remote: { ...mac, ...empty } });
    await expect(host.tick({ ...empty, text: "not yet" })).rejects.toThrow();
    await expect(guest.tick({ ...empty, share: "not yet" })).rejects.toThrow();
    await host.close();
    await expect(guest.tick()).rejects.toThrow("завершил");
    await guest.close();
    expect(values.size).toBe(0);
  });

  it("carries only the chosen data, in both directions, until either side closes", async () => {
    const { host, values, connect, code } = await room(online);
    const guest = await connect();
    const first = { file: "F".repeat(30000), share: "A".repeat(32500), text: "пример".repeat(150) };
    const second = { ...empty, text: "Для первого участника" };
    await host.tick(first);
    expect((await guest.tick(second)).remote).toEqual({ ...mac, ...first });
    const after = [...values];
    expect((await host.tick(first)).remote).toEqual({ ...win, ...second });
    expect([...values]).toEqual(after);
    for (const value of values.values()) {
      expect(value.length).toBeLessThanOrEqual(96 * 1024);
      for (const fragment of [code, mac.device, win.device, "пример", "Для первого", "AAAAAAAAAAAA"]) expect(value).not.toContain(fragment);
    }
    await expect(host.send({ kind: "message", text: "legacy" })).rejects.toThrow();
    await expect(host.tick({ ...empty, file: "Я".repeat(15001) })).rejects.toThrow();
    await expect(guest.tick({ ...empty, text: "X".repeat(1001) })).rejects.toThrow();
    await guest.close();
    await expect(host.tick(first)).rejects.toThrow("завершил");
    await host.close();
    expect(values.size).toBe(0);
  });

  it("exchanges requests and refusals without sending any image or disturbing legacy messages", async () => {
    const { host, connect } = await room(online);
    const guest = await connect();
    const standby = { ...empty, screen: "ready::" };
    const ask = { ...empty, screen: "unavailable:1234567890abcdef:" };
    const decline = { ...empty, screen: "ready::1234567890abcdef" };
    await host.tick(standby);
    expect((await guest.tick(ask)).remote).toEqual({ ...mac, ...standby });
    expect((await host.tick(decline)).remote).toEqual({ ...win, ...ask });
    expect((await guest.tick(standby)).remote).toEqual({ ...mac, ...decline });
    expect((await host.tick(empty)).remote).toEqual({ ...win, ...standby });
    expect((await guest.tick()).remote).toEqual({ ...mac, ...empty });
    await expect(host.tick({ ...empty, screen: "a".repeat(49) })).rejects.toThrow();
    await Promise.all([host.close(), guest.close()]);
  });

  it("does not deliver withdrawn content after a delayed read", async () => {
    const { host, connect, store } = await room(online);
    const guest = await connect();
    let pending = { share: "frame", file: "chunk", text: "text" };
    const get = store.get;
    store.get = async (...args) => {
      const result = await get(...args);
      pending = empty;
      return result;
    };
    await host.tick(() => pending);
    expect((await guest.tick()).remote).toEqual({ ...mac, ...empty });
    await Promise.all([host.close(), guest.close()]);
  });

  it("expires unused invitations and stops on a stale peer", async () => {
    vi.useFakeTimers();
    const waiting = await room(online);
    vi.advanceTimersByTime(inviteLifetime);
    await expect(waiting.join()).rejects.toThrow("истёк");
    await waiting.host.close();
    const current = await room(online);
    const guest = await current.connect();
    vi.advanceTimersByTime(60001);
    await expect(current.host.tick()).rejects.toThrow("потеряна");
    await Promise.all([current.host.close(), guest.close()]);
  });
});
