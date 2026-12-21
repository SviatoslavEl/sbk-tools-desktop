export const remoteFileLimit = 8 * 1024 * 1024;
const chunkSize = 20 * 1024;
const formats = ["txt", "pdf", "png", "jpg", "jpeg", "docx", "xlsx", "pptx", "csv"];
export const remoteFileAccept = formats.map(extension => "." + extension).join(",");
const encoder = new TextEncoder();
const invalidName = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/u;
const reserved = /^(?:con|prn|nul|aux|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i;

export function validRemoteFileName(name: unknown): name is string {
  if (typeof name !== "string" || name.length > 240 || encoder.encode(name).length > 240 ||
    name.startsWith(".") || invalidName.test(name) || reserved.test(name.split(".", 1)[0].trimEnd())) return false;
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot);
  return dot > 0 && stem.trim() === stem && !stem.endsWith(".") && formats.includes(name.slice(dot + 1).toLowerCase());
}

type Offer = { kind: "offer"; id: string; name: string; size: number; hash: string };
type Part = { kind: "part"; id: string; index: number; data: string };
type Reply = { id: string; kind: "accept" | "busy" | "reject" | "cancel" | "error" }
  | { id: string; kind: "ack" | "done"; index: number };

// A reply must survive even if its author immediately offers a file in the other
// direction. Otherwise the next snapshot can overwrite the final acknowledgement.
type Snapshot = { rev: number; send?: Offer | Part; reply?: Reply };

function validSize(size: number) {
  return Number.isSafeInteger(size) && size > 0 && size <= remoteFileLimit;
}

function validIndex(index: number) {
  return Number.isSafeInteger(index) && index >= 0 && index < Math.ceil(remoteFileLimit / chunkSize);
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Некорректные данные передачи.");
}

function parse(raw: string): Snapshot {
  check(raw.length <= 30_000 && encoder.encode(raw).length <= 30_000);
  const snapshot: Snapshot = JSON.parse(raw);
  const { rev, send, reply } = snapshot;
  check(Number.isSafeInteger(rev) && rev > 0 && (send || reply));
  check(Object.keys(snapshot).every(key => key === "rev" || key === "send" || key === "reply"));
  for (const item of [send, reply]) {
    if (item !== undefined) check(typeof item.id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(item.id));
  }
  if (send) {
    check(Object.keys(send).length === (send.kind === "offer" ? 5 : 4));
    if (send.kind === "offer") {
      check(validRemoteFileName(send.name) && validSize(send.size) && typeof send.hash === "string" && /^[0-9a-f]{64}$/.test(send.hash));
    } else {
      check(send.kind === "part" && validIndex(send.index) && typeof send.data === "string" && send.data.length <= Math.ceil(chunkSize / 3) * 4);
    }
  }
  if (reply) {
    if (reply.kind === "ack" || reply.kind === "done") check(Object.keys(reply).length === 3 && validIndex(reply.index));
    else check(Object.keys(reply).length === 2 && ["accept", "busy", "reject", "cancel", "error"].includes(reply.kind));
  }
  return snapshot;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export type FileView = { phase: "idle"; note?: string } | {
  phase: "selected" | "preparing" | "waiting" | "sending" | "offered" | "receiving" | "checking" | "ready" | "saving";
  name: string;
  size: number;
  transferred: number;
  offerId?: string;
  note?: string;
};

const invalid = "Не удалось проверить документ. Повторите передачу.";
const cancelled = "Передача отменена.";

/** One instance per active session. React only sees metadata, never file contents. */
export class FileTransfer {
  private rev = 0;
  private peerRev = 0;
  private closed = false;
  private file?: File;
  private bytes?: Uint8Array<ArrayBuffer>;
  private send?: Offer | Part;
  private reply?: Reply;
  private incoming?: Offer;
  view: FileView = { phase: "idle" };

  constructor(private publish: (raw: string) => void, private onChange: (view: FileView) => void) {}

  private show(view: FileView) {
    this.view = view;
    if (!this.closed) this.onChange(view);
  }

  private flush() {
    if (this.closed) return;
    this.publish(this.send || this.reply ? JSON.stringify({ rev: ++this.rev, send: this.send, reply: this.reply }) : "");
  }

  private clear(note?: string) {
    this.file = this.send = this.incoming = undefined;
    this.bytes?.fill(0);
    this.bytes = undefined;
    this.show({ phase: "idle", note });
  }

  dispose() {
    this.closed = true;
    this.reply = undefined;
    this.clear();
  }

  select(file: File) {
    if (this.closed || this.view.phase !== "idle") return;
    if (!validRemoteFileName(file.name)) return this.clear("Проверьте имя и формат файла. Имя должно занимать до 240 байт.");
    if (!validSize(file.size)) return this.clear("Выберите непустой файл размером до 8 МиБ.");
    this.file = file;
    this.show({ phase: "selected", name: file.name, size: file.size, transferred: 0 });
  }

  async offer() {
    const { file, view } = this;
    if (!file || view.phase !== "selected") return;
    const preparing = { ...view, phase: "preparing" as const };
    this.show(preparing);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (this.view !== preparing) { bytes.fill(0); return; }
      this.bytes = bytes;
      check(bytes.length === view.size);
      const hash = await sha256(bytes);
      if (this.bytes !== bytes) return;
      this.file = undefined;
      this.send = { kind: "offer", id: crypto.randomUUID(), name: view.name, size: view.size, hash };
      this.show({ ...view, phase: "waiting" });
      this.flush();
    } catch {
      if (this.view === preparing) this.clear("Не удалось прочитать документ. Выберите его заново.");
    }
  }

  accept() {
    if (this.view.phase !== "offered" || !this.incoming) return;
    this.bytes = new Uint8Array(this.incoming.size);
    this.reply = { id: this.incoming.id, kind: "accept" };
    this.show({ ...this.view, phase: "receiving" });
    this.flush();
  }

  cancel() {
    const { phase } = this.view;
    if (phase === "idle" || phase === "saving") return;
    const pending = this.send || this.incoming;
    if (this.incoming) this.reply = { id: this.incoming.id, kind: phase === "offered" ? "reject" : "cancel" };
    this.clear(phase === "offered" ? "Вы отклонили документ." : pending ? cancelled : undefined);
    if (pending) this.flush();
  }

  async save(write: (name: string, data: Uint8Array) => Promise<string>) {
    const { view, bytes } = this;
    if (view.phase !== "ready" || !bytes) return;
    this.show({ ...view, phase: "saving", note: undefined });
    try {
      const saved = await write(view.name, bytes);
      if (this.bytes === bytes) this.clear(`Сохранено в «Загрузки → СБК Инструменты» под именем «${saved}».`);
    } catch {
      if (this.bytes === bytes) this.show({ ...view, note: "Не удалось сохранить документ. Повторите попытку." });
    }
  }

  private handleReply(reply: Reply) {
    const { send, view, bytes } = this;
    if (!send || send.id !== reply.id || view.phase === "idle" || !bytes) return;
    if (reply.kind === "busy") return this.clear("У коллеги уже выбран документ. Повторите попытку позже.");
    if (reply.kind === "reject") return this.clear("Коллега отклонил документ.");
    if (reply.kind === "cancel") return this.clear(cancelled);
    if (reply.kind === "error") return this.clear(invalid);

    if (send.kind === "offer") check(reply.kind === "accept");
    else {
      if (reply.kind === "accept") return;
      check(reply.kind === "ack" || reply.kind === "done");
      if (reply.index < send.index) return;
      check(reply.index === send.index);
      const last = (send.index + 1) * chunkSize >= bytes.length;
      check(last === (reply.kind === "done"));
      if (last) return this.clear(`Коллега получил документ «${view.name}».`);
    }

    const index = send.kind === "offer" ? 0 : send.index + 1;
    const offset = index * chunkSize;
    const data = btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)));
    this.send = { kind: "part", id: send.id, index, data };
    this.show({ ...view, phase: "sending", transferred: offset });
  }

  private async handlePart(part: Part) {
    const { incoming, view, bytes } = this;
    check(incoming && bytes && (view.phase === "receiving" || view.phase === "checking"));
    const offset = part.index * chunkSize;
    if (offset < view.transferred) return;
    check(offset === view.transferred && offset < incoming.size);
    const length = Math.min(chunkSize, incoming.size - offset);
    check(part.data.length === Math.ceil(length / 3) * 4);
    const decoded = atob(part.data);
    check(decoded.length === length && btoa(decoded) === part.data);
    for (let i = 0; i < length; i++) bytes[offset + i] = decoded.charCodeAt(i);

    const transferred = offset + length;
    const { id, index } = part;
    if (transferred < incoming.size) {
      this.reply = { kind: "ack", id, index };
      this.show({ ...view, transferred });
      return;
    }

    this.show({ ...view, transferred, phase: "checking" });
    const hash = await sha256(bytes).catch(() => "");
    if (this.bytes !== bytes) return;
    check(hash === incoming.hash);
    this.reply = { kind: "done", id, index };
    this.incoming = undefined;
    this.show({ ...view, transferred, phase: "ready" });
  }

  async receive(raw: string) {
    if (this.closed) return;
    const oldSend = this.send;
    const oldReply = this.reply;
    try {
      const packet = raw === "" ? undefined : parse(raw);
      if (packet) {
        if (packet.rev <= this.peerRev) return;
        this.peerRev = packet.rev;
      }
      const { send, reply } = packet ?? {};
      const crossed = oldSend && send?.kind === "offer" && (!reply || reply.kind === "busy");
      if (reply) this.handleReply(reply);

      // A sender can withdraw its offer or replace it before we see the
      // cancellation. A new id always needs a new, explicit confirmation.
      if (this.incoming && this.incoming.id !== send?.id) this.clear(cancelled);
      if (this.reply?.id !== send?.id) this.reply = undefined;
      if (!send) return;

      if (!this.incoming) {
        if (this.reply) return; // still awaiting withdrawal after our final reply
        if (crossed || this.view.phase !== "idle") {
          this.reply = { kind: "busy", id: send.id };
        } else if (send.kind !== "offer") {
          this.reply = { kind: "error", id: send.id };
        } else {
          this.incoming = send;
          this.show({ phase: "offered", offerId: send.id, name: send.name, size: send.size, transferred: 0 });
        }
      } else if (send.kind === "offer") {
        check(send.name === this.incoming.name && send.size === this.incoming.size && send.hash === this.incoming.hash);
      } else {
        await this.handlePart(send);
      }
    } catch {
      if (this.incoming) this.reply = { id: this.incoming.id, kind: "error" };
      if (this.send || this.incoming || this.view.phase === "idle") this.clear(invalid);
    } finally {
      if (this.send !== oldSend || this.reply !== oldReply) this.flush();
    }
  }
}
