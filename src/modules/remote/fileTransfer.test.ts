import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RemoteFiles } from "./RemoteFiles";
import { Session, type Exchange } from "../collaboration/session";
import { FileTransfer, remoteFileLimit, validRemoteFileName } from "./fileTransfer";

function endpoint() {
  let snapshot = "";
  const ui = vi.fn();
  const files = new FileTransfer(value => { snapshot = value; }, ui);
  return {
    files, ui,
    get raw() { return snapshot; },
    get frame() { return JSON.parse(snapshot); },
    async offer(name = "Отчёт.pdf", data = Uint8Array.of(1, 2, 3)) {
      files.select(new File([data], name));
      await files.offer();
    },
  };
}

async function accepted() {
  const a = endpoint(), b = endpoint();
  await a.offer();
  await b.files.receive(a.raw);
  b.files.accept();
  await a.files.receive(b.raw);
  return { a, b };
}

describe("user-approved document exchange", () => {
  it("renders a single restricted picker with no saved document or publication on mount", () => {
    const publish = vi.fn();
    const html = renderToStaticMarkup(createElement(RemoteFiles, { transfer: { current: null }, publish }));
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".txt,.pdf,.png,.jpg,.jpeg,.docx,.xlsx,.pptx,.csv"');
    expect(html).not.toMatch(/multiple|directory|Сохранить|Принять/);
    expect(publish).not.toHaveBeenCalled();
  });

  it("only sends metadata on request, and a refusal is final even after repeats", async () => {
    const a = endpoint(), b = endpoint();
    const file = new File(["abc"], "Файл.txt");
    const read = vi.spyOn(file, "arrayBuffer");
    a.files.select(file);
    expect(a.raw).toBe("");
    expect(read).not.toHaveBeenCalled();
    await a.files.offer();
    expect(a.frame.send).toEqual({ kind: "offer", id: expect.any(String), size: 3, name: "Файл.txt",
      hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
    await b.files.receive(a.raw);
    expect(b.files.view).toMatchObject({ phase: "offered", name: file.name, size: 3 });
    expect(b.raw).toBe("");
    await a.files.receive(b.raw);
    expect(a.frame.send.kind).toBe("offer");
    b.files.cancel();
    await b.files.receive(a.raw);
    b.files.accept();
    expect(b.frame.reply.kind).toBe("reject");
    await a.files.receive(b.raw);
    expect(a.files.view.phase).toBe("idle");
    expect(a.raw).toBe("");
  });

  it("transfers the full size limit in confirmed 20 KiB blocks, tolerating repeats", async () => {
    const a = endpoint(), b = endpoint();
    const data = new Uint8Array(remoteFileLimit);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    await a.offer("Архив.PDF", data);
    await b.files.receive(a.raw);
    b.files.accept();
    const block = 20 * 1024;
    for (let i = 0; i < Math.ceil(data.length / block); i++) {
      await a.files.receive(b.raw);
      const packet = a.raw;
      await a.files.receive(b.raw);
      expect(a.raw).toBe(packet);
      expect(new TextEncoder().encode(packet).length).toBeLessThanOrEqual(30_000);
      expect(a.frame.send.index).toBe(i);
      expect(atob(a.frame.send.data)).toHaveLength(Math.min(block, data.length - i * block));
      await b.files.receive(packet);
      const response = b.raw;
      await b.files.receive(packet);
      expect(b.raw).toBe(response);
      expect(b.frame.reply).toMatchObject({ kind: (i + 1) * block < data.length ? "ack" : "done", index: i });
    }
    await a.files.receive(b.raw);
    expect(a.raw).toBe("");
    expect(a.files.view.note).toContain("получил");
    await b.files.receive(a.raw);
    expect(b.files.view.phase).toBe("ready");
    let matches = false;
    await b.files.save(async (name, bytes) => {
      matches = name === "Архив.PDF" && bytes.length === data.length && bytes.every((byte, i) => byte === data[i]);
      return "Архив (2).PDF";
    });
    expect(matches).toBe(true);
    expect(b.files.view.note).toContain("Архив (2).PDF");
  }, 15_000);

  it("accepts only a single save action after verification and allows retry after failure", async () => {
    const { a, b } = await accepted();
    const write = vi.fn(async () => "Отчёт.pdf");
    await b.files.save(write);
    await b.files.receive(a.raw);
    expect(write).not.toHaveBeenCalled();
    await b.files.save(async () => { throw new Error(); });
    expect(b.files.view.phase).toBe("ready");
    await Promise.all([b.files.save(write), b.files.save(write)]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(b.files.view.phase).toBe("idle");
  });

  it("retains a verified document when another offer arrives before saving", async () => {
    const { a, b } = await accepted();
    await b.files.receive(a.raw);
    await a.files.receive(b.raw);
    await a.offer("Заменить.txt", Uint8Array.of(7));
    await b.files.receive(a.raw);
    expect(b.frame.reply.kind).toBe("busy");
    expect(b.files.view).toMatchObject({ phase: "ready", name: "Отчёт.pdf" });
    let saved: Uint8Array | undefined;
    await b.files.save(async (name, data) => { saved = data.slice(); return name; });
    expect(saved).toEqual(Uint8Array.of(1, 2, 3));
  });

  it("preserves the final acknowledgement if a reverse offer replaces that snapshot", async () => {
    const { a, b } = await accepted();
    await b.files.receive(a.raw);
    b.files.cancel(); // discard without saving
    await b.offer("В ответ.xlsx");
    await a.files.receive(b.raw);
    expect(a.files.view).toMatchObject({ phase: "offered", name: "В ответ.xlsx" });
    a.files.accept();
    await b.files.receive(a.raw);
    expect(b.frame.send.kind).toBe("part");
  });

  it("declines crossing offers and recovers without waiting for a lost snapshot", async () => {
    const a = endpoint(), b = endpoint();
    await Promise.all([a.offer(), b.offer()]);
    for (let i = 0; i < 3; i++) {
      await a.files.receive(b.raw);
      await b.files.receive(a.raw);
    }
    for (const endpoint of [a, b]) {
      expect(endpoint.raw).toBe("");
      expect(endpoint.files.view.phase).toBe("idle");
      expect(endpoint.files.view.note).toContain("позже");
    }
    await a.offer();
    await b.files.receive(a.raw);
    expect(b.files.view.phase).toBe("offered");
  });

  it("requires a fresh confirmation when the sender cancels and immediately replaces a file", async () => {
    const { a, b } = await accepted();
    const delayed = a.raw;
    a.files.cancel();
    await a.offer("Другой.csv");
    await b.files.receive(a.raw);
    await b.files.receive(delayed);
    expect(b.raw).toBe("");
    expect(b.files.view).toMatchObject({ name: "Другой.csv", phase: "offered" });
    await a.files.receive(b.raw);
    expect(a.frame.send.kind).toBe("offer");
  });

  it("cancels a partial transfer from either side", async () => {
    for (const senderCancels of [true, false]) {
      const { a, b } = await accepted();
      (senderCancels ? a : b).files.cancel();
      await a.files.receive(b.raw);
      await b.files.receive(a.raw);
      expect(a.files.view.phase).toBe("idle");
      expect(b.files.view.phase).toBe("idle");
    }
  });

  it("disposes pending reads, verifications and save buffers when leaving the session", async () => {
    const reader = endpoint();
    const pending = reader.offer();
    reader.files.dispose();
    await pending;
    expect(reader.raw).toBe("");

    const { a, b } = await accepted();
    const checking = b.files.receive(a.raw);
    const previous = b.raw;
    b.files.dispose();
    b.ui.mockClear();
    await checking;
    expect(b.raw).toBe(previous);
    expect(b.ui).not.toHaveBeenCalled();

    const pair = await accepted();
    await pair.b.files.receive(pair.a.raw);
    let held: Uint8Array | undefined;
    const saving = pair.b.files.save(async (name, bytes) => { held = bytes; return name; });
    pair.b.files.dispose();
    await saving;
    expect(held).toEqual(Uint8Array.of(0, 0, 0));
    expect(pair.b.files.view).toEqual({ phase: "idle" });
  });
});

describe("file boundary checks", () => {
  it("accepts only permitted file names and sizes on both sides", async () => {
    for (const ext of ["pdf", "txt", "png", "jpg", "jpeg", "docx", "xlsx", "pptx", "csv"]) {
      expect(validRemoteFileName("Счёт №2.v3." + ext.toUpperCase())).toBe(true);
    }
    const a = endpoint();
    await a.offer();
    const packet = a.frame;
    const invalidNames = ["", "c:\\a.txt", "a.txt:stream", ".hidden.txt", "a.txt.exe", "file.docm", "../a.png", "CON.txt",
      "lpt0.docx", "COM¹.1.jpg", "NUL .x.jpg", "x\u202e.php.png", "a\0.txt", "a..txt", "a .txt", " f.csv", "я".repeat(119) + ".txt"];
    for (const name of invalidNames) {
      expect(validRemoteFileName(name), name).toBe(false);
      const b = endpoint();
      await b.offer(name);
      expect(b.raw).toBe("");
      await b.files.receive(JSON.stringify({ ...packet, send: { ...packet.send, name } }));
      expect(b.files.view.phase).toBe("idle");
    }
    for (const size of [0, -1, 0.1, remoteFileLimit + 1, "7"]) {
      const b = endpoint();
      await b.files.receive(JSON.stringify({ ...packet, send: { ...packet.send, size } }));
      expect(b.files.view.phase).toBe("idle");
    }
    for (const size of [0, remoteFileLimit + 1]) {
      const b = endpoint();
      await b.offer("Файл.csv", new Uint8Array(size));
      expect(b.raw).toBe("");
    }
  });

  it("rejects data arriving before acceptance and refuses modified offers", async () => {
    for (const change of [{ name: "new.txt" }, { size: 5 }, { hash: "a".repeat(64) }, { extra: true }]) {
      const a = endpoint(), b = endpoint();
      await a.offer();
      await b.files.receive(a.raw);
      await b.files.receive(JSON.stringify({ rev: 2, send: { ...a.frame.send, ...change } }));
      expect(b.frame.reply.kind).toBe("error");
    }
    const a = endpoint(), b = endpoint();
    await a.offer();
    await b.files.receive(a.raw);
    await b.files.receive(JSON.stringify({ rev: 2, send: { id: a.frame.send.id, kind: "part", data: "AQID", index: 0 } }));
    expect(b.frame.reply.kind).toBe("error");
  });

  it("never acknowledges a bad digest, invalid base64, extra bytes or out-of-sequence data", async () => {
    const write = vi.fn();
    for (const change of [{ data: "AQIE" }, { data: "AQI=" }, { data: "!!!!" }, { data: "AQIDAAAA" }, { index: 1 }, { index: -1 }]) {
      const { a, b } = await accepted();
      await b.files.receive(JSON.stringify({ ...a.frame, send: { ...a.frame.send, ...change } }));
      expect(b.frame.reply.kind).toBe("error");
      await a.files.receive(b.raw);
      expect(a.raw).toBe("");
      await b.files.save(write);
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("ignores an unrelated acceptance and fails closed on impossible acknowledgements", async () => {
    const a = endpoint();
    await a.offer();
    const { id } = a.frame.send;
    await a.files.receive(JSON.stringify({ rev: 1, reply: { id: crypto.randomUUID(), kind: "accept" } }));
    expect(a.frame.send.kind).toBe("offer");
    await a.files.receive(JSON.stringify({ rev: 2, reply: { id, kind: "ack", index: 0 } }));
    expect(a.raw).toBe("");
    for (const reply of [{ kind: "ack", index: 0 }, { kind: "done", index: 1 }]) {
      const pair = await accepted();
      await pair.a.files.receive(JSON.stringify({ rev: 2, reply: { id: pair.a.frame.send.id, ...reply } }));
      expect(pair.a.files.view.note).toContain("Не удалось");
    }
  });
});

it("exchanges confirmed blocks through active Session snapshots alongside a presentation and text", async () => {
  const storage = new Map<string, string>();
  const exchange: Exchange = {
    get: async (room, slot) => storage.get(room + slot) ?? null,
    put: async (room, slot, value) => {
      expect(value.length).toBeLessThanOrEqual(96 * 1024);
      storage.set(room + slot, value);
    },
    remove: async (room, slot) => { storage.delete(room + slot); },
  };
  const host = await Session.invite("Ирина", undefined, exchange, { device: "111111111111", platform: "Mac" });
  const guest = await Session.join("Олег", host.view().code, undefined, exchange, { device: "222222222222", platform: "Windows" });
  await host.tick();
  await host.accept();
  await guest.tick();
  await host.tick();

  const a = endpoint(), b = endpoint();
  const share = "A".repeat(32_000), text = "Я".repeat(1000);
  const poll = async (session: Session, local: ReturnType<typeof endpoint>) => {
    await session.tick(() => ({ file: local.raw, share, text }), packet => local.files.receive(packet));
  };
  const bytes = new Uint8Array(41_001).fill(127);
  await a.offer("Проект.docx", bytes);
  await poll(host, a);
  await poll(guest, b);
  await poll(host, a);
  expect(a.files.view.phase).toBe("waiting");
  expect(b.files.view).toMatchObject({ phase: "offered", name: "Проект.docx" });
  b.files.accept();
  // Three chunks plus the final acknowledgement and withdrawal.
  for (let round = 0; round < 5 && (a.raw || b.raw); round++) {
    await poll(guest, b);
    await poll(host, a);
  }
  expect(a.raw).toBe("");
  expect(b.raw).toBe("");
  expect(a.files.view.note).toContain("получил");
  expect(b.files.view.phase).toBe("ready");
  expect(guest.view().remote).toMatchObject({ share, text, file: "" });
  let copy: Uint8Array | undefined;
  await b.files.save(async (name, data) => { copy = data.slice(); return name; });
  expect(copy).toEqual(bytes);
  a.files.dispose();
  b.files.dispose();
  await Promise.all([host.close(), guest.close()]);
  expect(storage.size).toBe(0);
});
