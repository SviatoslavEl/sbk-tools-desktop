import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { manualCopyHint, writeClipboardText } from "./clipboard";

const build = vi.hoisted(() => ({ target: "" }));
vi.mock("./buildInfo", () => ({ applicationBuild: build }));

const text = "  СБК № 12\nСтрока 2\r\n  ";
const invoke = vi.fn();
const readText = vi.fn();
const writeText = vi.fn();
const bridge = (label = "main") => ({ invoke, metadata: { currentWindow: { label } } });

beforeEach(() => {
  vi.resetAllMocks();
  build.target = "";
  vi.stubGlobal("navigator", { clipboard: { readText, writeText } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(readText).not.toHaveBeenCalled();
});

describe("clipboard writes", () => {
  it.each(["", "x86_64-pc-windows-msvc"])("uses only the Windows command, target '%s'", async (target) => {
    build.target = target;
    vi.stubGlobal("window", { __TAURI_INTERNALS__: bridge(), chrome: target ? {} : { webview: {} } });
    invoke.mockResolvedValueOnce(target ? null : undefined);
    await writeClipboardText(text);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["write_clipboard_text", { text }]);
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each([
    ["no Tauri host", "", { chrome: { webview: {} } }],
    ["host without invoke", "", { chrome: { webview: {} }, __TAURI_INTERNALS__: {} }],
    ["missing window label", "", { chrome: { webview: {} }, __TAURI_INTERNALS__: { invoke } }],
    ["installed main without invoke", "x86_64-pc-windows-msvc", { __TAURI_INTERNALS__: { metadata: bridge().metadata } }],
  ] as const)("fails without a second attempt for %s", async (_, target, host) => {
    build.target = target;
    vi.stubGlobal("window", host);
    await expect(writeClipboardText(text)).rejects.toEqual(new Error(manualCopyHint));
    expect(invoke).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each([false, true, 0, "", {}, { ok: false }])("rejects unexpected native response %j", async result => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: bridge(), chrome: { webview: {} } });
    invoke.mockResolvedValueOnce(result);
    await expect(writeClipboardText(text)).rejects.toEqual(new Error(manualCopyHint));
    expect(invoke).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("never retries a native refusal via WebView2 or includes the native error", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: bridge(), chrome: { webview: {} } });
    invoke.mockRejectedValueOnce(new Error("QA_PRIVATE_PATH"));
    await expect(writeClipboardText(text)).rejects.toEqual(new Error(manualCopyHint));
    expect(invoke).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("rejects a Windows operator window without sending any data", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: bridge("operator"), chrome: { webview: {} } });
    await expect(writeClipboardText(text)).rejects.toThrow(manualCopyHint);
    expect(invoke).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each([
    ["macOS", "aarch64-apple-darwin", { __TAURI_INTERNALS__: bridge() }],
    ["Linux browser test host", "x86_64-unknown-linux-gnu", { __TAURI_INTERNALS__: bridge() }],
    ["regular browser", "x86_64-pc-windows-msvc", {}],
    ["browser test host", "x86_64-pc-windows-msvc", { __TAURI_INTERNALS__: { invoke } }],
    ["partial desktop stub", "", { __TAURI_INTERNALS__: {} }],
  ] as const)("keeps the web clipboard in %s", async (_, target, host) => {
    build.target = target;
    vi.stubGlobal("window", host);
    await writeClipboardText(text);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not pass browser errors to the interface", async () => {
    vi.stubGlobal("window", {});
    writeText.mockRejectedValueOnce(new Error("QA_BROWSER_ERROR"));
    await expect(writeClipboardText(text)).rejects.toEqual(new Error(manualCopyHint));
    expect(writeText).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
});
