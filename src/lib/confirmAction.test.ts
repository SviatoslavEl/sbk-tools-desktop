import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Vitest runs under Node.
import { readFileSync } from "node:fs";
import { confirmAction } from "./confirmAction";

afterEach(() => vi.unstubAllGlobals());

describe("explicit consent", () => {
  it.each(["Ok", "Cancel", "No", "Close", null, undefined, true, false])(
    "requires the native Ok response, received %s", async (response) => {
      const invoke = vi.fn().mockResolvedValue(response);
      vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
      expect(await confirmAction("Продолжить?")).toBe(response === "Ok");
      expect(invoke.mock.calls[0].slice(0, 2)).toEqual([
        "plugin:dialog|message",
        { message: "Продолжить?", title: "СБК Инструменты", kind: "warning", buttons: "OkCancel" },
      ]);
    },
  );

  it("denies a second request until the first is answered and recovers after failure", async () => {
    let finish!: (value: string) => void;
    const invoke = vi.fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce("Ok");
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const first = confirmAction("Продолжить?");
    expect(await confirmAction("Повторить?")).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
    finish("Cancel");
    expect(await first).toBe(false);
    expect(await confirmAction("Повторить?")).toBe(false);
    expect(await confirmAction("Повторить?")).toBe(true);
  });

  it("waits for preview answers and fails closed on non-boolean values", async () => {
    const confirm = vi.fn().mockResolvedValueOnce(false).mockReturnValueOnce(false)
      .mockReturnValueOnce("true").mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    for (const result of [false, false, false, true]) {
      expect(await confirmAction("Продолжить?")).toBe(result);
    }
  });

  it("only grants the main window the required message permission", () => {
    const capability = JSON.parse(readFileSync(new URL("../../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
    expect(capability.windows).toEqual(["main"]);
    expect(capability.permissions).toContain("dialog:allow-message");
    expect(capability.permissions).not.toContain("dialog:default");
  });
});
