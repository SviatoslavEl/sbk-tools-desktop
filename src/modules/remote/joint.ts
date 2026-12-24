import { initialNumbers, validJointNumbers, type JointNumbers } from "./JointCalculation";
import { initialMemo, validMemo, type JointMemo } from "./JointNotes";
import { initialImage, validJointImage, type JointImage } from "./jointImage";

export type JointPage = "document" | "numbers" | "notes";
export type JointDraft = { page: JointPage; image: JointImage; numbers: JointNumbers; memo: JointMemo };
type Mode = "owner" | "ask" | "edit" | "return";
export type JointState = {
  host: boolean; supported: boolean; mode: Mode; seq: number; grant: string;
  draft: JointDraft; notice: string;
};
type HostMessage = { v: 1; sender: "host"; answer: number; grant: string; draft: JointDraft };
type GuestMessage = { v: 1; sender: "guest"; seq: number; mode: Mode; grant: string; draft: JointDraft | null };
type Wire = HostMessage | GuestMessage;
type Action =
  | { type: "receive"; raw: string }
  | { type: "change"; patch: Partial<JointDraft>; grant: string }
  | { type: "request" | "cancel" | "return" | "revoke" }
  | { type: "approve" | "decline"; seq: number; grant?: string };

export function initialJoint(host: boolean): JointState {
  return {
    host, supported: false, mode: "owner", seq: 0, grant: "", notice: "",
    draft: { page: "document", image: initialImage, numbers: initialNumbers, memo: initialMemo },
  };
}

function isDraft(d: JointDraft | null): d is JointDraft {
  return !!d && Object.keys(d).length === 4 && ["document", "numbers", "notes"].includes(d.page)
    && validJointImage(d.image) && validJointNumbers(d.numbers) && validMemo(d.memo);
}

function validGrant(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function serial(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Only the three structured drafts cross the boundary. Never relay keystrokes,
// event targets, navigation URLs, filesystem names or commands.
function decode(raw: string): Wire | undefined {
  if (!raw || raw.length > 4000) return;
  try {
    const m: Wire = JSON.parse(raw);
    if (m.v !== 1 || !(m.grant === "" || validGrant(m.grant))) return;
    if (m.sender === "host" && Object.keys(m).length === 5 && serial(m.answer) &&
      (!m.grant || m.answer > 0) && isDraft(m.draft)) return m;
    if (m.sender === "guest" && Object.keys(m).length === 6 && serial(m.seq) && (m.seq || m.mode === "owner")) {
      if ((m.mode === "owner" || m.mode === "ask") && !m.grant && m.draft === null) return m;
      if ((m.mode === "edit" || m.mode === "return") && m.grant && isDraft(m.draft)) return m;
    }
  } catch { /* Treat incompatible data as read-only. */ }
}

export function jointPacket(s: JointState) {
  const message: Wire = s.host
    ? { v: 1, sender: "host", answer: s.mode === "ask" ? s.seq - 1 : s.seq, grant: s.grant, draft: s.draft }
    : { v: 1, sender: "guest", seq: s.seq, mode: s.mode, grant: s.grant, draft: s.grant ? s.draft : null };
  return JSON.stringify(message);
}

export const canEdit = (s: JointState) => s.host ? s.mode !== "edit" : s.supported && s.mode === "edit";

function fromGuest(s: JointState, m: GuestMessage): JointState {
  if (m.seq < s.seq) return s;
  if (m.mode === "owner") {
    if (m.seq === s.seq && s.mode === "owner") return s;
    return { ...s, seq: m.seq, mode: "owner", grant: "", notice: "Собеседник отменил запрос на правку черновика." };
  }
  if (m.mode === "ask") {
    if (m.seq <= s.seq) return s;
    return { ...s, seq: m.seq, mode: "ask", grant: "", notice: "" };
  }
  // An old snapshot arriving after revocation or a new handover has no authority.
  if (s.mode !== "edit" || m.seq !== s.seq || m.grant !== s.grant || !m.draft) return s;
  if (m.mode === "return") return { ...s, draft: m.draft, mode: "owner", grant: "", notice: "Собеседник завершил правку черновика." };
  return { ...s, draft: m.draft };
}

function fromHost(s: JointState, m: HostMessage): JointState {
  if (m.answer > s.seq) return { ...s, seq: m.answer, mode: "owner", grant: "", draft: m.draft, notice: "" };
  if (s.mode === "ask" && m.answer === s.seq) {
    return m.grant
      ? { ...s, mode: "edit", grant: m.grant, draft: m.draft, notice: "" }
      : { ...s, mode: "owner", draft: m.draft, notice: "Ведущий отклонил запрос на правку черновика." };
  }
  if (s.mode === "edit" || s.mode === "return") {
    // The local editor may be several keystrokes ahead of the server copy.
    if (m.answer === s.seq && m.grant === s.grant) return s;
    return { ...s, mode: "owner", grant: "", draft: m.draft,
      notice: s.mode === "return" ? "Правка черновика завершена." : "Ведущий отозвал право на правку черновика." };
  }
  return { ...s, draft: m.draft };
}

export function jointReducer(s: JointState, action: Action): JointState {
  switch (action.type) {
    case "receive": {
      const m = decode(action.raw);
      if (!m || (s.host ? m.sender !== "guest" : m.sender !== "host")) {
        return { ...s, mode: "owner", grant: "", supported: false, notice: "Общий черновик недоступен." };
      }
      const ready = s.supported ? s : { ...s, supported: true, notice: "" };
      return m.sender === "guest" ? fromGuest(ready, m) : fromHost(ready, m);
    }
    case "request":
      if (s.host || !s.supported || s.mode !== "owner") return s;
      return { ...s, seq: s.seq + 1, mode: "ask", notice: "" };
    case "cancel":
      if (s.host || s.mode !== "ask") return s;
      return { ...s, mode: "owner", notice: "Запрос на правку черновика отменён." };
    case "approve":
    case "decline":
      if (!s.host || s.mode !== "ask" || s.seq !== action.seq || !s.supported) return s;
      if (action.type === "decline") return { ...s, mode: "owner", notice: "Запрос на правку черновика отклонён." };
      if (!validGrant(action.grant)) return s;
      return { ...s, mode: "edit", grant: action.grant, notice: "" };
    case "revoke":
      if (!s.host || s.mode !== "edit") return s;
      return { ...s, mode: "owner", grant: "", notice: "Собеседник может только просматривать черновик." };
    case "return":
      if (s.host || s.mode !== "edit") return s;
      // Preserve the last edit until the host receives the handover.
      return { ...s, mode: "return", notice: "" };
    case "change": {
      if (!canEdit(s) || action.grant !== s.grant) return s;
      const draft = { ...s.draft, ...action.patch };
      return isDraft(draft) ? { ...s, draft, notice: "" } : s;
    }
  }
}
