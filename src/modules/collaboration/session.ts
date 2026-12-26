import { invoke } from "../../lib/networkDiagnostics";
import { meshOrigin } from "../devices/meshCentralPortal";
import type { SearchTool } from "../search";

type Slot = "host" | "guest";
export const sections = {
  dashboard: "Главная", scanner: "Сканер документов", calculator: "Калькулятор",
  staff: "Кадры", contracts: "Реестр договоров", procurement: "Закупки",
  counterparties: "Контрагенты", proposals: "Коммерческие предложения",
} as const;
export type Section = keyof typeof sections;

export function isSection(value: unknown): value is Section {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(sections, value);
}

export type Content =
  | { kind: "message" | "task"; text: string }
  | { kind: "section"; tool: Section }
  | { kind: "record"; tool: SearchTool; id: string };
export type Post = Content & { seq: number; time: number };

export interface Exchange {
  get(room: string, slot: Slot): Promise<string | null>;
  put(room: string, slot: Slot, data: string, create: boolean): Promise<void>;
  remove(room: string, slot: Slot): Promise<void>;
}

const folder: Exchange = {
  get: (room, slot) => invoke("collaboration_get", { room, slot }),
  put: (room, slot, data, create) => invoke("collaboration_put", { room, slot, data, create }),
  remove: (room, slot) => invoke("collaboration_remove", { room, slot }),
};

const originSetting = "sbk-tools:cowork:origin-v1";

export async function savedOrigin() {
  try {
    const saved = meshOrigin(window.localStorage.getItem(originSetting) ?? "");
    if (saved) return saved;
  } catch { /* The address can also be supplied for one session. */ }
  return meshOrigin((await invoke<string | null>("collaboration_web_origin")) ?? "") ?? "";
}

export function rememberOrigin(address: string) {
  if (address) window.localStorage.setItem(originSetting, relayOrigin(address));
  else window.localStorage.removeItem(originSetting);
}

export function relayOrigin(address: string) {
  const origin = meshOrigin(address);
  if (!origin) throw new Error("Укажите публичный адрес сервера в формате https://example.org без пути, параметров и пароля.");
  return origin;
}

function internet(origin: string, token: string): Exchange {
  const timeout = "Сервер совместной работы не ответил вовремя. Проверьте подключение.";
  // Only retry a timed-out read or an idempotent close. Each call goes through
  // both network gates again, including after a pause or application shutdown.
  async function onceMore<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error !== "SBK_COLLAB_TIMEOUT") throw error;
      try { return await operation(); }
      catch (retry) {
        if (retry === "SBK_COLLAB_TIMEOUT") throw new Error(timeout);
        throw retry;
      }
    }
  }
  const get = (room: string, slot: Slot) => onceMore(() =>
    invoke<string | null>("collaboration_web_get", { origin, room, slot, token }));
  return {
    get,
    async put(room, slot, data, create) {
      try { await invoke<void>("collaboration_web_put", { origin, room, slot, token, data, create }); }
      catch (error) {
        if (error !== "SBK_COLLAB_TIMEOUT") throw error;
        // A lost acknowledgement does not mean the relay lost the update.
        // We must see our exact encrypted envelope with its fresh random IV.
        if (await get(room, slot) !== data) throw new Error(timeout);
      }
    },
    remove: (room, slot) => onceMore(() => invoke<void>("collaboration_web_remove", { origin, room, slot, token })),
  };
}

export type RemoteIdentity = { device: string; platform: "Mac" | "Windows" | "СБК" };
export type RemoteData = { file: string; share: string; text: string; joint?: string; screen?: string };
type RemoteFrame = RemoteIdentity & RemoteData;

interface Frame {
  id: string;
  to: string;
  name: string;
  accepted: boolean;
  created: number;
  rev: number;
  posts: Post[];
  done: number[];
  remote?: RemoteFrame;
}

export type Phase = "inviting" | "request" | "waiting" | "confirming" | "active";
export interface SessionView {
  phase: Phase;
  online: boolean;
  done: number[];
  peerDone: number[];
  peer: string;
  verification: string;
  code: string;
  mine: Post[];
  theirs: Post[];
  remote?: RemoteFrame;
  created?: number;
  remoteHost?: boolean;
}

export const inviteLifetime = 5 * 60_000;
const sessionLifetime = 2 * 60 * 60_000;
const keepAlive = 15_000;
const staleAfter = 60_000;
const maxPosts = 24;
const invalid = "Не удалось проверить данные сеанса. Создайте новое приглашение.";
const expired = "Срок приглашения истёк. Создайте новое приглашение.";
const ended = "Второй участник завершил сеанс или отменил подключение.";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error(invalid);
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function generateCode() {
  return base64(crypto.getRandomValues(new Uint8Array(16))).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);
}

async function channel(raw: string, remote = false) {
  const code = raw.trim();
  if (!/^[\w-]{21}[AQgw]$/.test(code)) throw new Error("Вставьте код приглашения целиком, сохранив регистр.");
  const secret = Uint8Array.from(atob(code.replace(/-/g, "+").replace(/_/g, "/") + "=="), c => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", secret));
  const room = Array.from(digest.slice(0, 16), n => n.toString(16).padStart(2, "0")).join("");
  // Relay authorization and the room name are distinct from the private content key.
  const purpose = remote ? "sbk-remote" : "sbk-cowork";
  const bearer = await crypto.subtle.digest("SHA-256", encoder.encode(purpose + "-server-v1:" + code));
  const token = Array.from(new Uint8Array(bearer), n => n.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt", "decrypt"]);
  secret.fill(0);
  // A snapshot from one side must not be valid as the other side's request or approval.
  const params = (slot: Slot, iv: Uint8Array<ArrayBuffer>) => ({
    name: "AES-GCM", iv, additionalData: encoder.encode(`${purpose}-v1:${room}:${slot}`),
  });
  return {
    room, token,
    async seal(slot: Slot, frame: Frame) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(params(slot, iv), key, encoder.encode(JSON.stringify(frame)));
      const bytes = new Uint8Array(iv.length + cipher.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(cipher), iv.length);
      requireValid(bytes.byteLength <= 72 * 1024);
      return base64(bytes);
    },
    async read(slot: Slot, data: string) {
      try {
        requireValid(data.length <= 96 * 1024);
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const plain = await crypto.subtle.decrypt(params(slot, bytes.slice(0, 12)), key, bytes.slice(12));
        return parseFrame(JSON.parse(decoder.decode(plain)), remote);
      } catch {
        throw new Error(invalid);
      }
    },
  };
}

export function nameError(name: string): string {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 40) return "Укажите имя до 40 символов.";
  return /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name)
    ? "Удалите управляющие символы из имени." : "";
}

function displayName(name: string) {
  const error = nameError(name);
  if (error) throw new Error(error);
  return name.trim();
}

export function messageError(text: string): string {
  if (typeof text !== "string" || !text.trim() || text.length > 500) return "Введите сообщение до 500 символов.";
  return /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text) ? "Удалите управляющие символы из сообщения." : "";
}

// Only these references may cross the boundary. Never send titles, fields, file paths or URLs.
export function contentOf(value: Content): Content {
  if (value.kind === "message" || value.kind === "task") {
    const error = messageError(value.text);
    if (error) throw new Error(error);
    return { kind: value.kind, text: value.text.trim() };
  }
  requireValid("tool" in value && isSection(value.tool));
  if (value.kind === "section") return { kind: "section", tool: value.tool };
  requireValid(value.kind === "record" && !["dashboard", "scanner"].includes(value.tool));
  requireValid(typeof value.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value.id));
  return { kind: "record", tool: value.tool, id: value.id };
}

function checkedRemote(frame: RemoteFrame, active: boolean): RemoteFrame {
  const { device, platform, file, share, text, joint, screen } = frame;
  requireValid(typeof device === "string" && /^[A-F0-9]{12}$/.test(device));
  requireValid(platform === "Mac" || platform === "Windows" || platform === "СБК");
  requireValid(typeof file === "string" && typeof share === "string" && typeof text === "string");
  requireValid(active || (!file && !share && !text && !joint && !screen));
  requireValid(encoder.encode(file).length <= 30000 && encoder.encode(share).length <= 32500 && text.length <= 1000);
  // Count nested JSON escaping as well. Keep space for a simultaneous file block, picture and text.
  requireValid(joint === undefined || (typeof joint === "string" && encoder.encode(JSON.stringify(joint)).length <= 4000));
  // Only short presentation status messages are allowed, independent of the draft and the image.
  requireValid(screen === undefined || (typeof screen === "string" && /^[a-z0-9:]{1,48}$/.test(screen)));
  return { device, platform, file, share, text, ...(joint ? { joint } : {}), ...(screen ? { screen } : {}) };
}

function parseFrame(data: Frame, remote: boolean): Frame {
  const id = /^[a-f0-9-]{36}$/;
  requireValid(typeof data.id === "string" && id.test(data.id) && typeof data.to === "string" && (!data.to || id.test(data.to)));
  requireValid(typeof data.accepted === "boolean" && (!data.accepted || data.to));
  requireValid(Number.isSafeInteger(data.rev) && data.rev > 0 && Number.isSafeInteger(data.created));
  requireValid(Array.isArray(data.posts) && data.posts.length <= maxPosts && (data.accepted || data.posts.length === 0));
  requireValid(Array.isArray(data.done) && data.done.length <= maxPosts && (data.accepted || !data.done.length)
    && data.done.every(n => Number.isSafeInteger(n) && n > 0));
  let prev = 0;
  const posts = data.posts.map(item => {
    requireValid(Number.isSafeInteger(item.time) && Number.isSafeInteger(item.seq) && item.seq > prev && item.seq <= data.rev);
    prev = item.seq;
    return { ...contentOf(item), time: item.time, seq: item.seq };
  });
  requireValid(remote === Boolean(data.remote));
  if (remote) requireValid(!posts.length && !data.done.length);
  return { id: data.id, to: data.to, name: displayName(data.name), accepted: data.accepted, created: data.created, rev: data.rev,
    posts, done: data.done, remote: data.remote && checkedRemote(data.remote, data.accepted) };
}

/** Each instance owns one encrypted snapshot. All writes are serialized with reads and termination. */
export class Session {
  private other: Frame | null = null;
  private mine: Frame;
  private heard = Date.now();
  private sent = 0;
  private closed = false;
  private tail = Promise.resolve();
  private constructor(
    private readonly store: Exchange, private readonly box: Awaited<ReturnType<typeof channel>>,
    private readonly slot: Slot, private invitation: string, name: string, private readonly online: boolean, identity?: RemoteIdentity,
  ) {
    this.mine = { id: crypto.randomUUID(), to: "", name: displayName(name), accepted: false, posts: [], done: [], rev: 0, created: Date.now() };
    if (identity) this.mine.remote = checkedRemote({ ...identity, share: "", file: "", text: "" }, false);
  }

  static async invite(name: string, origin?: string, exchange?: Exchange, identity?: RemoteIdentity) {
    const secret = generateCode();
    const box = await channel(secret, !!identity);
    const store = exchange ?? (origin === undefined ? folder : internet(relayOrigin(origin), box.token));
    const prefix = identity ? (origin === undefined ? "SBK-L-" : "SBK-W-") : (origin === undefined ? "" : "WEB-");
    const session = new Session(store, box, "host", prefix + secret, name, origin !== undefined, identity);
    await session.publish(session.mine, true);
    return session;
  }

  static async join(name: string, raw: string, origin?: string, exchange?: Exchange, identity?: RemoteIdentity) {
    let code = raw.trim();
    const online = origin !== undefined;
    if (identity) {
      if (!code.startsWith(online ? "SBK-W-" : "SBK-L-")) {
        throw new Error(online ? "Для интернета нужен код СБК Remote с началом SBK-W-." : "Для общей папки нужен код СБК Remote с началом SBK-L-.");
      }
      code = (online ? "WEB-" : "") + code.slice(6);
    }
    if (online !== (code.length > 22 && code.startsWith("WEB-"))) {
      throw new Error(online ? "Вставьте интернет-приглашение с префиксом WEB-." : "Для этого приглашения выберите «Через интернет».");
    }
    const box = await channel(online ? code.slice(4) : code, !!identity);
    const store = exchange ?? (online ? internet(relayOrigin(origin), box.token) : folder);
    const session = new Session(store, box, "guest", "", name, online, identity);
    await session.request();
    return session;
  }

  private async request() {
    const host = await this.readPeer();
    if (!host) throw new Error(this.online
      ? "Приглашение не найдено. Проверьте код, адрес сервера и срок приглашения."
      : "Приглашение не найдено. Проверьте код и общую рабочую папку.");
    if (host.accepted || host.to) throw new Error("Участники уже подключены. Попросите новое приглашение.");
    if (host.remote && host.remote.device === this.mine.remote?.device)
      throw new Error("Откройте приглашение на другом устройстве.");
    this.other = host;
    this.mine.to = host.id;
    this.mine.created = host.created;
    this.checkTime();
    await this.publish(this.mine, true);
  }

  view(): SessionView {
    if (this.closed) throw new Error("Сеанс уже закрыт.");
    const ready = this.mine.accepted && this.other?.accepted;
    const phase = ready ? "active" : this.slot === "guest" ? "waiting" : this.mine.accepted ? "confirming" : this.other ? "request" : "inviting";
    return {
      online: this.online, done: this.mine.done, peerDone: this.other?.done ?? [],
      verification: (this.slot === "guest" ? this.mine : this.other)?.id.slice(0, 6).toUpperCase() ?? "",
      peer: this.other?.name ?? "", phase, code: phase === "inviting" ? this.invitation : "",
      mine: ready ? this.mine.posts : [], theirs: ready ? this.other!.posts : [],
      ...(this.mine.remote ? { created: this.mine.created, remoteHost: this.slot === "host", remote: this.other?.remote && {
        ...this.other.remote, ...(!ready ? { file: "", share: "", text: "", joint: undefined, screen: undefined } : {}),
      } } : {}),
    };
  }

  private checkTime() {
    const age = Date.now() - this.mine.created;
    if (this.closed) throw new Error("Сеанс уже закрыт.");
    if (age < -60_000) throw new Error("Проверьте время на обоих компьютерах.");
    if (age >= sessionLifetime) throw new Error("Сеанс завершён через два часа. Для продолжения создайте новое приглашение.");
    if (this.view().phase !== "active" && age >= inviteLifetime) throw new Error(expired);
    if (this.other && Date.now() - this.heard > staleAfter) throw new Error("Связь с участником потеряна. Создайте новое приглашение.");
  }

  private async readPeer() {
    const slot = this.slot === "host" ? "guest" : "host";
    const data = await this.store.get(this.box.room, slot);
    return data === null ? null : this.box.read(slot, data);
  }

  private async publish(frame: Frame, create = false, stillCurrent?: () => boolean) {
    const next = { ...frame, rev: this.mine.rev + 1 };
    const data = await this.box.seal(this.slot, next);
    this.checkTime();
    if (stillCurrent && !stillCurrent()) return;
    await this.store.put(this.box.room, this.slot, data, create);
    this.mine = next;
    this.sent = Date.now();
  }

  private run(action: () => Promise<void>) {
    const job = this.tail.then(async () => {
      this.checkTime();
      await action();
      this.checkTime();
      return this.view();
    });
    this.tail = job.then(() => undefined, () => undefined);
    return job;
  }

  private async sync() {
    const peer = await this.readPeer();
    this.checkTime();
    if (!peer) {
      if (this.other) throw new Error(ended);
      return;
    }
    const previous = this.other;
    if (peer.remote) requireValid(peer.remote.device !== this.mine.remote?.device);
    requireValid(peer.created === this.mine.created && peer.id !== this.mine.id);
    requireValid(peer.to === this.mine.id || (this.slot === "guest" && !peer.to && !peer.accepted));
    requireValid(!previous || (previous.id === peer.id && previous.name === peer.name && peer.rev >= previous.rev && (!previous.accepted || peer.accepted)));
    if (previous?.remote) requireValid(previous.remote.device === peer.remote?.device && previous.remote.platform === peer.remote.platform);
    if (this.slot === "host") requireValid(!peer.accepted || this.mine.accepted);
    if (previous?.rev === peer.rev) return;
    this.heard = Date.now();
    requireValid(!this.online || peer.posts.every(p => p.kind !== "record"));
    this.other = peer;
    this.invitation = "";
    if (this.slot === "guest" && peer.accepted && !this.mine.accepted) {
      await this.publish({ ...this.mine, accepted: true });
    }
  }

  tick(outgoing?: RemoteData | (() => RemoteData), receiveFile?: (file: string) => Promise<void>) {
    return this.run(async () => {
      if (outgoing || receiveFile) requireValid(this.mine.remote && this.view().phase === "active");
      await this.sync();
      // Include the acknowledgement (or next block) in this same round trip.
      if (receiveFile) await receiveFile(this.other!.remote!.file);
      const current = this.mine.remote;
      // The sender may have stopped showing an image or withdrawn a document during a slow read.
      const read = () => typeof outgoing === "function" ? outgoing() : outgoing;
      const latest = read();
      const changed = current && latest && (latest.share !== current.share || latest.file !== current.file ||
        latest.text !== current.text || latest.screen !== current.screen || (latest.joint || "") !== (current.joint || ""));
      if (current && latest && (changed || Date.now() - this.sent >= keepAlive)) {
        const remote = checkedRemote({ ...current, share: latest.share, file: latest.file, text: latest.text, joint: latest.joint, screen: latest.screen }, true);
        await this.publish({ ...this.mine, remote }, false, () => {
          const now = read();
          return now?.share === remote.share && now.file === remote.file && now.text === remote.text && now.screen === remote.screen &&
            (now.joint || "") === (remote.joint || "");
        });
      } else if (Date.now() - this.sent >= keepAlive) await this.publish(this.mine);
    });
  }

  accept() {
    return this.run(async () => {
      requireValid(this.view().phase === "request");
      await this.sync();
      await this.publish({ ...this.mine, to: this.other!.id, accepted: true });
    });
  }

  send(content: Content) {
    return this.run(async () => {
      requireValid(!this.mine.remote && this.view().phase === "active");
      requireValid(!this.online || content.kind !== "record");
      const item = { ...contentOf(content), time: Date.now(), seq: this.mine.rev + 1 };
      await this.sync();
      await this.publish({ ...this.mine, posts: [...this.mine.posts, item].slice(-maxPosts) });
    });
  }

  complete(seq: number) {
    return this.run(async () => {
      requireValid(this.view().phase === "active");
      await this.sync();
      const tasks = this.other!.posts.filter(p => p.kind === "task").map(p => p.seq);
      requireValid(tasks.includes(seq));
      const done = this.mine.done.filter(n => tasks.includes(n) && n !== seq);
      if (!this.mine.done.includes(seq)) done.push(seq);
      await this.publish({ ...this.mine, done });
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.tail;
    this.invitation = "";
    this.other = null;
    this.mine = { ...this.mine, name: "", posts: [], done: [], accepted: false, remote: undefined };
    await this.store.remove(this.box.room, this.slot);
  }
}
