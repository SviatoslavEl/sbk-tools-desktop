// A request is only a prompt. Neither receipt nor acknowledgement starts a presentation.
export type ScreenStatus = "ready" | "busy" | "unavailable";
export type ScreenSignal = { status: ScreenStatus; ask: string; declined: string };

export const screenRequestLifetime = 60_000;

export function parseScreenSignal(value?: string): ScreenSignal | null {
  const match = /^(ready|busy|unavailable):([0-9a-f]{16})?:([0-9a-f]{16})?$/.exec(value ?? "");
  if (!match) return null;
  return { status: match[1] as ScreenStatus, ask: match[2] ?? "", declined: match[3] ?? "" };
}

export function screenSignal({ status, ask, declined }: ScreenSignal) {
  return [status, ask, declined].join(":");
}
