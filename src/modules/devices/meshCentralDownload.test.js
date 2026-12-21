import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const origin = "https://desk.example.org";
const adapter = readFileSync(
  new URL("../../../src-tauri/src/device_access/meshcentral-download.js", import.meta.url), "utf8",
).replace('"__SBK_ORIGIN__"', JSON.stringify(origin));
const maxSize = 64 * 1024 * 1024;

function page(url = origin + "/?lang=ru", child = false) {
  const selected = [{ value: "2", checked: true }];
  const button = { id: "p13DownloadButton", type: "button", disabled: false };
  let onClick;
  const document = {
    addEventListener(name, fn, capture) {
      if (name === "click" && capture === true) onClick = fn;
    },
    querySelectorAll(selector) {
      expect(selector).toBe('#p13files input[name="fd"]:checked');
      return selected;
    },
  };
  const window = { document, location: new URL(url) };
  window.window = window;
  window.top = child ? {} : window;
  runInNewContext(adapter, window);

  // The portal populates the file view after the initialization script runs.
  const file = { n: "тест 1.txt", s: 12, t: 3 };
  const node = { _id: "node//test", agent: { id: 34 } };
  const download = vi.fn();
  Object.assign(window, {
    files: { State: 3, contype: 1, sendText: vi.fn() }, filesNode: node, currentNode: { ...node },
    xxcurrentView: 13, xxdialogMode: 0, gdownloadFile: null,
    p13filetree: { dir: { 2: file } }, p13filetreelocation: ["C:", "Test"],
    p13downloadfile: download,
  });
  function click(options = {}) {
    const event = {
      target: button, isTrusted: true, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(),
      ...options,
    };
    onClick?.(event);
    return event;
  }
  return { window, button, selected, file, download, click };
}

describe("MeshCentral Assistant file downloads", () => {
  it.each([12, maxSize])("downloads one file of %i bytes without submitting the portal form", size => {
    const p = page();
    p.file.s = size;
    const event = p.click();
    expect(p.download).toHaveBeenCalledOnce();
    expect(p.download).toHaveBeenCalledWith(
      encodeURIComponent("C:/Test/тест 1.txt"), encodeURIComponent("тест 1.txt"), size,
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  });

  it("uses the clicked filename's row even if a different file is checked", () => {
    const p = page();
    p.window.p13filetree.dir[3] = { n: "100%.txt", s: 7, t: 3 };
    const row = {
      querySelectorAll: selector => selector === 'input[name="fd"]' ? [{ value: "3" }] : [],
    };
    const link = {
      closest(selector) {
        if (selector === '#p13files .filelist[file="3"] a') return this;
        if (selector === ".filelist") return row;
        return null;
      },
    };
    const event = p.click({ target: link });
    expect(p.download).toHaveBeenCalledOnce();
    expect(p.download).toHaveBeenCalledWith("C%3A%2FTest%2F100%25.txt", "100%25.txt", 7);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  });

  it("uses the same integer in the start command and progress even on decimal-comma systems", () => {
    const { window, download, click } = page();
    const { files } = window;
    const original = files.sendText;
    download.mockImplementation(encoded => {
      const path = decodeURIComponent(encoded);
      window.gdownloadFile = { path, id: 0.125 };
      files.sendText({ action: "download", sub: "start", path, id: 0.125 });
    });
    click();
    const { id } = window.gdownloadFile;
    expect(Number.isInteger(id)).toBe(true);
    expect(id).toBeGreaterThan(0);
    expect(id).toBeLessThanOrEqual(2147483647);
    expect(original).toHaveBeenCalledOnce();
    expect(original).toHaveBeenCalledWith({ action: "download", sub: "start", path: "C:/Test/тест 1.txt", id });
    expect(files.sendText).toBe(original);
  });

  it("preserves unrelated commands, arguments, receiver and return value", () => {
    const { window, download, click } = page();
    const { files } = window;
    const original = files.sendText.mockReturnValue("sent");
    const start = { action: "download", sub: "start", path: "C:/Test/тест 1.txt", id: 0.25 };
    const commands = [
      { ...start, action: "upload" }, { ...start, sub: "ack" },
      { ...start, id: 0.75 }, { ...start, path: "C:/Test/other.txt" },
    ];
    download.mockImplementation(() => {
      window.gdownloadFile = { path: start.path, id: start.id };
      for (const command of commands) {
        expect(files.sendText(Object.freeze(command), 7)).toBe("sent");
        expect(original).toHaveBeenLastCalledWith(command, 7);
        expect(original.mock.lastCall[0]).toBe(command);
        expect(original.mock.contexts.at(-1)).toBe(files);
      }
    });
    click();
    expect(original).toHaveBeenCalledTimes(commands.length);
    expect(window.gdownloadFile.id).toBe(start.id);
    expect(files.sendText).toBe(original);
  });

  it.each([
    ["C:/Test/тест 1.txt", 42], ["C:/Test/other.txt", 0.125],
  ])("keeps an existing integer or a different transfer's id (%s, %s)", (path, id) => {
    const { window, download, click } = page();
    const start = { action: "download", sub: "start", path, id };
    download.mockImplementation(() => {
      window.gdownloadFile = { path, id };
      window.files.sendText(start);
    });
    click();
    expect(window.gdownloadFile.id).toBe(id);
    expect(window.files.sendText).toHaveBeenCalledWith(start);
  });

  it("restores the original sender if the portal throws", () => {
    const { window, download, click } = page();
    const original = window.files.sendText;
    download.mockImplementation(() => { throw new Error("session closed"); });
    expect(click).toThrow("session closed");
    expect(window.files.sendText).toBe(original);
  });

  it.each([
    [origin, true], ["http://desk.example.org", false],
    [origin + ":444", false], [origin + ".other.example", false],
  ])("ignores unrelated pages and subframes (%s, child=%s)", (url, child) => {
    const p = page(url, child);
    const event = p.click();
    expect(p.download).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  });

  it.each([
    ["an untrusted click", () => ({ isTrusted: false })],
    ["a cancelled click", () => ({ defaultPrevented: true })],
    ["a different button", () => ({ target: { id: "p13UploadButton" } })],
    ["a disabled button", p => { p.button.disabled = true; }],
    ["another agent", p => { p.window.filesNode.agent.id = 2; }],
    ["a different node", p => { p.window.currentNode._id = "node//other"; }],
    ["a disconnected session", p => { p.window.files.State = 0; }],
    ["an unsupported connection", p => { p.window.files.contype = 2; }],
    ["another view", p => { p.window.xxcurrentView = 11; }],
    ["an open dialog", p => { p.window.xxdialogMode = 1; }],
    ["an active download", p => { p.window.gdownloadFile = {}; }],
    ["no selection", p => { p.selected.length = 0; }],
    ["two files", p => {
      p.window.p13filetree.dir[3] = { n: "second.txt", t: 3, s: 4 };
      p.selected.push({ value: "3", checked: true });
    }],
    ["a missing entry", p => { p.selected[0].value = "4"; }],
    ["a directory", p => { p.file.t = 2; }],
    ["a hidden file", p => { p.file.n = ".test.txt"; }],
    ["a slash in the name", p => { p.file.n = "sub/test.txt"; }],
    ["a backslash in the name", p => { p.file.n = "sub\\test.txt"; }],
    ["an empty file", p => { p.file.s = 0; }],
    ["an invalid size", p => { p.file.s = 1.5; }],
    ["an oversized file", p => { p.file.s = maxSize + 1; }],
  ])("leaves the portal behavior intact for %s", (_, setup) => {
    const p = page();
    const event = p.click(setup(p));
    expect(p.download).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  });
});
