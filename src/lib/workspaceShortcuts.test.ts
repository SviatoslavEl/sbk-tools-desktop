import { afterEach, expect, it, vi } from "vitest";
import { matchesWorkspaceShortcut } from "./workspaceShortcuts";

afterEach(() => vi.unstubAllGlobals());

it.each(["input", "textarea", "select", '[role="textbox"]', '[contenteditable]:not([contenteditable="false"])'])(
  "reserves both shortcuts for the focused %s", selector => {
    class Field extends EventTarget {
      closest(selectors: string) { return selectors.split(", ").includes(selector) ? this : null; }
    }
    vi.stubGlobal("Element", Field);
    const target = new Field();
    for (const code of ["KeyK", "KeyZ"] as const) {
      expect(matchesWorkspaceShortcut({ target, code, key: code === "KeyK" ? "л" : "я",
        ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false }, code)).toBe(false);
    }
  });
