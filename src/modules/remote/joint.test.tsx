import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { JointActions, JointConsent, JointTools } from "./JointWorkspace";
import { canEdit, initialJoint, jointPacket, jointReducer as apply, type JointState } from "./joint";
import { Session, type Exchange, type RemoteData } from "../collaboration/session";

const grant = "02".repeat(16);
const changed = { price: "1220000", vat: 22, cost: "1100000" };
const receive = (state: JointState, from: JointState) => apply(state, { type: "receive", raw: jointPacket(from) });
function paired() {
  const host = initialJoint(true), guest = initialJoint(false);
  return { host: receive(host, guest), guest: receive(guest, host) };
}
function request() {
  const p = paired();
  const guest = apply(p.guest, { type: "request" });
  return { guest, host: receive(p.host, guest) };
}
function granted() {
  const p = request();
  const host = apply(p.host, { type: "approve", seq: 1, grant });
  return { host, guest: receive(p.guest, host) };
}
const edit = (s: JointState) => apply(s, { type: "change", patch: { numbers: changed, page: "numbers" }, grant: s.grant });

describe("shared draft editing", () => {
  it("keeps a visitor read-only before and during the request and after refusal", () => {
    const p = paired();
    expect(edit(p.guest)).toBe(p.guest);
    expect(canEdit(p.host)).toBe(true);
    const { guest, host } = request();
    expect(edit(guest)).toBe(guest);
    expect(apply(host, { type: "approve", seq: 2, grant })).toBe(host);
    const denied = apply(host, { type: "decline", seq: 1 });
    expect(receive(denied, guest)).toBe(denied);
    expect(denied.notice).toContain("Запрос на правку черновика отклонён");
    expect(receive(guest, denied).notice).toContain("отклонил запрос на правку черновика");
    expect(canEdit(receive(guest, denied))).toBe(false);
  });

  it("rejects out-of-order cancellation, edits before approval and delayed edits after revocation", () => {
    const { guest, host } = request();
    const accepted = apply(host, { type: "approve", seq: 1, grant });
    const cancel = apply(guest, { type: "cancel" });
    expect(canEdit(receive(cancel, accepted))).toBe(false);
    expect(canEdit(receive(accepted, cancel))).toBe(true);
    const updated = edit(receive(guest, accepted));
    expect(receive(host, updated).draft).toEqual(host.draft);
    expect(receive(accepted, { ...updated, grant: "9".repeat(32) }).draft).toEqual(host.draft);
    const revoked = apply(accepted, { type: "revoke" });
    expect(receive(revoked, updated)).toBe(revoked);
    expect(revoked.notice).toContain("только просматривать черновик");
    expect(receive(updated, revoked).notice).toContain("отозвал право на правку черновика");
    expect(canEdit(receive(updated, revoked))).toBe(false);
    const again = apply(receive(updated, revoked), { type: "request" });
    const next = apply(receive(revoked, again), { type: "approve", seq: 2, grant: "f".repeat(32) });
    expect(receive(next, updated)).toBe(next);
  });

  it("keeps the active editor's latest keystroke despite a delayed echo and handover", () => {
    const { host, guest } = granted();
    const local = edit(guest);
    expect(edit(host)).toBe(host);
    expect(receive(local, host)).toBe(local);
    expect(receive(host, local).draft.numbers).toEqual(changed);
    const returning = apply(local, { type: "return" });
    expect(canEdit(returning)).toBe(false);
    const restored = receive(host, returning);
    expect(canEdit(restored)).toBe(true);
    expect(restored.notice).toContain("завершил правку черновика");
    expect(restored.draft).toEqual(local.draft);
    const observer = receive(returning, restored);
    expect(observer.draft).toEqual(local.draft);
    expect(observer.notice).toContain("Правка черновика завершена");
    expect(observer.mode).toBe("owner");
    expect(JSON.parse(jointPacket(observer)).draft).toBeNull();
  });

  it("withdraws a cancelled request and requires a distinct response to the next one", () => {
    const { guest, host } = request();
    const cancelled = apply(guest, { type: "cancel" });
    const ready = receive(host, cancelled);
    expect(cancelled.notice).toContain("Запрос на правку черновика отменён");
    expect(ready.notice).toContain("отменил запрос на правку черновика");
    const again = apply(cancelled, { type: "request" });
    const next = receive(ready, again);
    expect(next.mode).toBe("ask");
    expect(apply(next, { type: "approve", seq: 1, grant })).toBe(next);
    const granted = apply(next, { type: "approve", seq: 2, grant });
    expect(canEdit(receive(again, granted))).toBe(true);
    expect(receive(granted, cancelled)).toBe(granted);
  });

  it("fails closed on malformed state and unexpected actions", () => {
    const { host, guest } = granted();
    const packet = JSON.parse(jointPacket(edit(guest)));
    for (const raw of ["", "not-json", jointPacket(host), JSON.stringify({ ...packet, command: "unrelated" }),
      ...[{ page: "settings" }, { image: { x: 10 } }, { memo: { note: [], items: [] } }, { numbers: { ...changed, extra: 1 } }]
        .map(p => JSON.stringify({ ...packet, draft: { ...packet.draft, ...p } }))]) {
      const stopped = apply(host, { type: "receive", raw });
      expect(stopped.grant).toBe("");
      expect(stopped.draft).toEqual(host.draft);
      expect(receive(stopped, edit(guest)).draft).toEqual(host.draft);
    }
    expect(canEdit(apply(guest, { type: "receive", raw: "" }))).toBe(false);
  });

  it("scopes the permission prompt, actions and editor status to the shared draft", () => {
    const act = vi.fn();
    const ui = (s: JointState) => renderToStaticMarkup(<>
      <JointActions state={s} act={act}/><JointConsent state={s} act={act} peer="Участник" />
      <JointTools current={s.draft.page} choose={() => {}} editable={canEdit(s)} />
    </>);
    const viewer = ui(paired().guest);
    expect(viewer).toContain("Запросить правку черновика");
    expect(viewer).toContain("Черновик редактирует ведущий");
    const prompt = ui(request().host);
    expect(prompt).toContain('aria-label="Запрос на правку черновика"');
    expect(prompt).toContain("редактировать расчёт, заметки и задачи");
    expect(prompt).toContain("не включает показ экрана или управление компьютером");
    expect(prompt).toContain("Разрешить правку");
    expect(prompt).toContain("Отказать");
    const pending = ui(request().guest);
    expect(pending).not.toContain("Разрешить правку");
    expect(pending).toContain("Отменить запрос на правку");
    expect(pending).toContain("Ждём разрешения на правку черновика");
    const { host, guest } = granted();
    const owner = ui(host), editor = ui(guest);
    expect(owner).toContain("Отозвать право на правку");
    expect(owner).toContain("Черновик редактирует собеседник");
    expect(owner.match(/disabled=""/g)).toHaveLength(3);
    expect(editor).toContain("Завершить правку");
    expect(editor).toContain("Черновик редактируете вы");
    expect(editor).toContain("Правка черновика не даёт доступа к рабочему столу");
    expect(editor).not.toContain('disabled=""');
    expect(ui(apply(guest, { type: "return" }))).toContain("Завершаем правку черновика");
    expect(ui(apply(guest, { type: "receive", raw: "" }))).toContain("Общий черновик недоступен");
    expect(act).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://relay.example.org"])("keeps both drafts, images, text and files within a single encrypted snapshot on %s", async origin => {
    const data = new Map<string,string>();
    const store: Exchange = {
      get: async (_, slot) => data.get(slot) ?? null,
      put: async (_, slot, s) => { data.set(slot, s); },
      remove: async (_, slot) => { data.delete(slot); },
    };
    const host = await Session.invite("Mac", origin, store, { device: "ACACAC121212", platform: "Mac" });
    const guest = await Session.join("Win", host.view().code, origin, store, { device: "ACACAC121213", platform: "Windows" });
    expect(host.view().remoteHost).toBe(true);
    expect(guest.view().remoteHost).toBe(false);
    const pack = (s: JointState): RemoteData => ({
      joint: jointPacket(s), file: "F".repeat(30000), share: "S".repeat(32500), text: "\u0001".repeat(1000),
    });
    let h = paired().host, g = paired().guest;
    const sync = async () => {
      const a = await host.tick(pack(h));
      const b = await guest.tick(pack(g));
      if (a.remote?.joint) h = apply(h, { type: "receive", raw: a.remote.joint });
      if (b.remote?.joint) g = apply(g, { type: "receive", raw: b.remote.joint });
    };
    await expect(guest.tick(pack(g))).rejects.toThrow();
    await host.tick();
    await host.accept();
    await guest.tick();
    await host.tick();
    g = apply(g, { type: "request" });
    await sync(); await sync();
    h = apply(h, { type: "approve", seq: 1, grant });
    await sync();
    const memo = { note: '"'.repeat(400), items: Array.from({ length: 5 }, () => ({ text: '"'.repeat(60), done: true })) };
    g = apply(edit(g), { type: "change", patch: { memo }, grant });
    await sync(); await sync();
    expect(h.draft.numbers).toEqual(changed);
    expect(h.draft.memo).toEqual(memo);
    h = apply(h, { type: "revoke" });
    await sync();
    expect(canEdit(g)).toBe(false);
    for (const value of data.values()) {
      expect(value.length).toBeLessThanOrEqual(96 * 1024);
      expect(value).not.toContain("1220000");
    }
    await Promise.all([host.close(), guest.close()]);
    expect(data.size).toBe(0);
  });
});
