import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { applyNetworkAccessStatus } from "../../lib/networkDiagnostics";
import { Session, contentOf, relayOrigin, inviteLifetime, type Exchange, type Content } from "./session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function workspace() {
  const values = new Map<string, string>();
  const exchange: Exchange = {
    get: async (room, slot) => values.get(room + slot) ?? null,
    put: async (room, slot, data, create) => {
      if (create === values.has(room + slot)) throw new Error("Слот занят или удалён");
      values.set(room + slot, data);
    },
    remove: async (room, slot) => { values.delete(room + slot); },
  };
  return { values, exchange };
}

async function pair(online = false) {
  const { values, exchange } = workspace();
  const origin = online ? "https://relay.example.org" : undefined;
  const host = await Session.invite("Ирина", origin, exchange);
  const code = host.view().code;
  const guest = await Session.join("Олег", code, origin, exchange);
  await host.tick();
  return { values, exchange, host, guest, code, origin };
}

async function accepted(online = false) {
  const p = await pair(online);
  await p.host.accept();
  await p.guest.tick();
  await p.host.tick();
  return p;
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  applyNetworkAccessStatus({ phase: "connected", activeOperations: 0, changedAt: "", error: null, restartRequired: false });
});

describe.each([false, true])("two-party collaboration (online=%s)", online => {
  it("waits for the host and guest acknowledgement, rejects extra participants", async () => {
    const { host, guest, exchange, code, origin } = await pair(online);
    expect(host.view().phase).toBe("request");
    expect(host.view().peer).toBe("Олег");
    expect(host.view().code).toBe("");
    expect(guest.view().verification).toMatch(/^[0-9A-F]{6}$/);
    expect(guest.view().verification).toBe(host.view().verification);
    expect(guest.view().phase).toBe("waiting");
    await expect(guest.accept()).rejects.toThrow();
    await expect(guest.send({ kind: "message", text: "До подтверждения" })).rejects.toThrow();
    await expect(Session.join("Ещё один", code, origin, exchange)).rejects.toThrow("занят");
    expect((await host.accept()).phase).toBe("confirming");
    await expect(host.send({ kind: "section", tool: "staff" })).rejects.toThrow();
    expect((await guest.tick()).phase).toBe("active");
    expect((await host.tick()).phase).toBe("active");
    await expect(Session.join("Ещё один", code, origin, exchange)).rejects.toThrow("уже подключены");
  });

  it("synchronizes tasks, completions, messages and tool references without plaintext in storage", async () => {
    const { host, guest, values, code } = await accepted(online);
    await Promise.all([host.send({ kind: "task", text: "Сверить акт" }), guest.send({ kind: "message", text: "Хорошо" })]);
    const [task] = (await guest.tick()).theirs;
    expect(task).toMatchObject({ kind: "task", text: "Сверить акт" });
    await guest.complete(task.seq);
    expect((await host.tick()).peerDone).toEqual([task.seq]);
    await guest.complete(task.seq);
    expect((await host.tick()).peerDone).toEqual([]);
    expect(host.view().theirs[0]).toMatchObject({ kind: "message", text: "Хорошо" });
    await guest.send({ kind: "section", tool: "calculator" });
    expect((await host.tick()).theirs[1]).toMatchObject({ kind: "section", tool: "calculator" });
    for (const [k,v] of values) {
      expect(k).toMatch(/^[a-f0-9]{32}(host|guest)$/);
      expect(v).not.toContain(code);
      const decoded = new TextDecoder().decode(Uint8Array.from(atob(v), c => c.charCodeAt(0)));
      expect(decoded).not.toMatch(/calculator|Хорошо|Сверить акт|Олег|Ирина/);
    }
    const card = host.send({ kind: "record", tool: "contracts", id: "sample-01" });
    if (online) await expect(card).rejects.toThrow();
    else {
      await card;
      expect((await guest.tick()).theirs[1]).toMatchObject({ kind: "record", tool: "contracts", id: "sample-01" });
    }
  });

  it("fails closed after a refusal or a guest disconnect", async () => {
    const first = await pair(online);
    await first.host.close();
    await expect(first.guest.tick()).rejects.toThrow("отменил");
    await first.guest.close();
    expect(first.values.size).toBe(0);
    const second = await accepted(online);
    await second.guest.close();
    expect(() => second.guest.view()).toThrow("закрыт");
    await expect(second.guest.tick()).rejects.toThrow("закрыт");
    await expect(second.host.send({ kind: "task", text: "Поздно" })).rejects.toThrow("завершил");
    await second.host.close();
    expect(second.values.size).toBe(0);
  });

  it("rejects replaced, replayed and reflected frames", async () => {
    const { values, guest, host } = await accepted(online);
    const key = Array.from(values.keys()).find(k => k.endsWith("host"))!;
    const original = values.get(key)!;
    await host.send({ kind: "message", text: "Сообщение" });
    await guest.tick();
    for (const fake of [original, original.slice(0, -8) + "AAAAAAAA", Array.from(values.values())[1]]) {
      values.set(key, fake);
      await expect(guest.tick()).rejects.toThrow("проверить");
    }
  });

  it("times out without approval or a live peer", async () => {
    vi.useFakeTimers();
    const p = await pair(online);
    vi.advanceTimersByTime(inviteLifetime + 1);
    await expect(p.host.accept()).rejects.toThrow("истёк");
    const q = await accepted(online);
    vi.advanceTimersByTime(61_000);
    await expect(q.host.tick()).rejects.toThrow("потеряна");
  });
});

it("limits shared links to known sections and plain record IDs", () => {
  for (const bad of [
    { kind: "section", tool: "settings" }, { kind: "section", tool: "__proto__" },
    { kind: "record", tool: "staff", id: "../other" }, { kind: "record", tool: "scanner", id: "doc" },
    { kind: "open", tool: "contracts", id: "ok" }, { kind: "message", text: "T".repeat(501) },
  ]) expect(() => contentOf(bad as Content)).toThrow();
  expect(contentOf({ kind: "record", tool: "staff", id: "01", title: "discard" } as Content))
    .toEqual({ kind: "record", tool: "staff", id: "01" });
});

it("keeps the web key and plaintext out of IPC, and stops file and relay requests during network pause", async () => {
  const invoke = vi.mocked(nativeInvoke);
  const host = await Session.invite("private name", "https://relay.example.org");
  const code = host.view().code;
  expect(code).toMatch(/^WEB-[\w-]{22}$/);
  expect(invoke).toHaveBeenCalledWith("collaboration_web_put", expect.objectContaining({
    origin: "https://relay.example.org", token: expect.stringMatching(/^[a-f0-9]{64}$/), create: true,
  }));
  expect(JSON.stringify(invoke.mock.calls)).not.toContain(code.slice(4));
  expect(JSON.stringify(invoke.mock.calls)).not.toContain("private name");
  await expect(Session.join("N", code)).rejects.toThrow("интернет");
  applyNetworkAccessStatus({ phase: "disconnected", activeOperations: 0, changedAt: "", error: null, restartRequired: false });
  await expect(host.tick()).rejects.toThrow("приостановлена");
  await expect(Session.invite("N")).rejects.toThrow("приостановлена");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("recovers a lost PUT acknowledgement only by checking the exact envelope, without another write", async () => {
  const invoke = vi.mocked(nativeInvoke);
  invoke.mockRejectedValueOnce("SBK_COLLAB_TIMEOUT").mockImplementationOnce(async () =>
    (invoke.mock.calls[0][1] as {data: string}).data);
  const host = await Session.invite("Ирина", "https://relay.example.org");
  expect(host.view().phase).toBe("inviting");
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["collaboration_web_put", "collaboration_web_get"]);
  expect(invoke.mock.calls[1][1]).toMatchObject({ slot: "host" });
  invoke.mockRejectedValueOnce("SBK_COLLAB_TIMEOUT").mockResolvedValueOnce("another envelope");
  await expect(Session.join("Олег", host.view().code, "https://relay.example.org")).rejects.toThrow("проверить");
  expect(invoke.mock.calls.slice(-2).map(([cmd]) => cmd)).toEqual(["collaboration_web_get", "collaboration_web_get"]);
  invoke.mockRejectedValueOnce("SBK_COLLAB_TIMEOUT").mockResolvedValueOnce(null);
  await expect(Session.invite("Ирина", "https://relay.example.org")).rejects.toThrow("вовремя");
  expect(invoke.mock.calls.slice(-2).map(([cmd]) => cmd)).toEqual(["collaboration_web_put", "collaboration_web_get"]);
});

it("bounds timeout retries, never retries a refusal and stops when the network is paused", async () => {
  const invoke = vi.mocked(nativeInvoke);
  const host = await Session.invite("Ирина", "https://relay.example.org");
  invoke.mockClear();
  invoke.mockRejectedValueOnce("SBK_COLLAB_TIMEOUT").mockResolvedValueOnce(null);
  expect((await host.tick()).phase).toBe("inviting");
  expect(invoke).toHaveBeenCalledTimes(2);
  invoke.mockRejectedValueOnce("Доступ отклонён");
  await expect(host.tick()).rejects.toEqual("Доступ отклонён");
  expect(invoke).toHaveBeenCalledTimes(3);
  invoke.mockRejectedValueOnce("SBK_COLLAB_TIMEOUT").mockRejectedValueOnce("SBK_COLLAB_TIMEOUT");
  await expect(host.tick()).rejects.toThrow("вовремя");
  expect(invoke).toHaveBeenCalledTimes(5);
  invoke.mockImplementationOnce(async () => {
    applyNetworkAccessStatus({ phase: "disconnected", activeOperations: 0, changedAt: "", error: null, restartRequired: false });
    throw "SBK_COLLAB_TIMEOUT";
  });
  await expect(host.close()).rejects.toThrow("приостановлена");
  expect(invoke).toHaveBeenCalledTimes(6);
});

it("never puts a path, password, invite or token into the server address", () => {
  for (const unsafe of ["http://example.org", "https://u:pw@example.org", "https://example.org/p", "https://example.org?token=a", "https://example.org:8080"]) {
    expect(() => relayOrigin(unsafe)).toThrow();
  }
  expect(relayOrigin("https://RELAY.example.org:443/")).toBe("https://relay.example.org");
});
