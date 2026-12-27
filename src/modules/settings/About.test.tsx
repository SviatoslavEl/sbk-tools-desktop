import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { applicationBuild } from "../../lib/buildInfo";
import { ReadOnlyWorkspaceBoundary, WorkspaceAccessProvider } from "../../lib/workspaceAccess";
import { About } from "./Settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

// Drive the handlers without accessing the system clipboard or a working database.
const hooks = vi.hoisted(() => ({
  manual: false, index: 0, slots: [] as unknown[],
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      if (!hooks.manual) return actual.useState(initial);
      const index = hooks.index++;
      if (index >= hooks.slots.length) hooks.slots[index] = initial;
      return [hooks.slots[index], (next: unknown) => { hooks.slots[index] = next; }];
    },
    useRef(initial: unknown) {
      if (!hooks.manual) return actual.useRef(initial);
      return hooks.slots[hooks.index++] ??= { current: initial };
    },
  };
});

type Attributes = {
  children?: ReactNode; disabled?: boolean; open?: boolean;
  onClick?: (event: { detail: number }) => void;
  ref?: { current: unknown };
};
function nodes(element: ReactNode): ReactElement<Attributes>[] {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return isValidElement<Attributes>(element) ? [element, ...nodes(element.props.children)] : [];
}
const field = { select: vi.fn(), focus: vi.fn() };
const disclosure = { open: false };
function render() {
  hooks.manual = true;
  hooks.index = 0;
  const tree = About();
  const items = nodes(tree);
  const props = (type: string) => items.find((item) => item.type === type)!.props;
  props("textarea").ref!.current = field;
  props("details").ref!.current = disclosure;
  hooks.manual = false;
  return { button: props("button"), details: props("details"), html: renderToStaticMarkup(tree) };
}
beforeEach(() => {
  hooks.index = 0; hooks.slots = []; hooks.manual = false;
  disclosure.open = false;
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command !== "write_clipboard_text")).toEqual([]);
});

describe("About", () => {
  it.each([false, true])("shows the same local-only summary and licenses with editor=%s", (editor) => {
    const html = renderToStaticMarkup(
      <WorkspaceAccessProvider editor={editor} message="QA-private-user">
        <ReadOnlyWorkspaceBoundary><About /></ReadOnlyWorkspaceBoundary>
      </WorkspaceAccessProvider>,
    );
    expect(html).toContain(`data-workspace-access="${editor ? "editor" : "viewer"}"`);
    expect(html).not.toContain("QA-private-user");
    expect(html).toContain("Версия " + applicationBuild.label);
    expect(html).toContain('<details><summary>Техническая справка о сборке</summary>');
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*aria-label="Информация о сборке"/i);
    expect(html).toContain(applicationBuild.supportText);
    expect(html.match(/<button\b/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button[^>]*disabled|data-workspace-mutation/);
    expect(html).toContain("Приватность");
    expect(html).toContain("Компоненты и лицензии");
    expect(html.match(/<dt>/g)).toHaveLength(9);
    expect(html.match(/<dd>/g)).toHaveLength(9);
    expect(html).toMatch(/class="about-build-info"[^>]*data-network-offline-allowed/);
  });

  it("waits for the Windows clipboard result, selects the summary on lock and retries without WebView2", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("window", {
      chrome: { webview: {} },
      __TAURI_INTERNALS__: { invoke, metadata: { currentWindow: { label: "main" } } },
    });
    let refuse!: (error: Error) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; })).mockResolvedValueOnce(undefined);
    render().button.onClick!({ detail: 1 });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("write_clipboard_text", { text: applicationBuild.supportText });
    expect(render().button.disabled).toBe(true);
    refuse(new Error("QA-private-path"));
    await Promise.resolve(); await Promise.resolve();
    const denied = render();
    expect(denied.html).toContain("Ctrl+C");
    expect(denied.html).not.toMatch(/QA-private-path|Информация о сборке скопирована/);
    expect(denied.details.open).toBe(true);
    expect(field.focus).toHaveBeenCalledOnce();
    expect(field.select).toHaveBeenCalledOnce();
    denied.button.onClick!({ detail: 1 });
    await Promise.resolve(); await Promise.resolve();
    const ready = render();
    expect(ready.html).toContain("Информация о сборке скопирована.");
    expect(ready.html).not.toContain('role="alert"');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("allows just one copy while permission is pending and ignores a double click after completion", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const writeText = vi.fn().mockReturnValue(pending);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { button } = render();
    button.onClick!({ detail: 1 });
    button.onClick!({ detail: 0 });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(applicationBuild.supportText);
    const copying = render();
    expect(copying.button.disabled).toBe(true);
    expect(copying.html).toContain("Копируем");
    expect(copying.html).not.toContain("скопирована.");
    finish(); await pending; await Promise.resolve();
    const ready = render();
    expect(ready.button.disabled).toBeFalsy();
    expect(ready.html).toContain("Информация о сборке скопирована.");
    ready.button.onClick!({ detail: 2 });
    expect(writeText).toHaveBeenCalledOnce();
    ready.button.onClick!({ detail: 0 });
    await pending;
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  it("reopens the manual fallback on repeated failures when the clipboard API is absent", async () => {
    vi.stubGlobal("navigator", {});
    for (const count of [1, 2]) {
      disclosure.open = false;
      render().button.onClick!({ detail: 1 });
      await Promise.resolve();
      expect(disclosure.open).toBe(true);
      expect(field.focus).toHaveBeenCalledTimes(count);
      expect(field.select).toHaveBeenCalledTimes(count);
      expect(render().html).toContain("Не удалось скопировать автоматически");
    }
  });

  it.each([new Error("C:\\QA-private-folder"), ""])("offers manual copy after denial without displaying native details (%s)", async (reason) => {
    const writeText = vi.fn().mockRejectedValueOnce(reason).mockResolvedValueOnce(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render().button.onClick!({ detail: 0 });
    await Promise.resolve(); await Promise.resolve();
    const denied = render();
    expect(denied.html).toContain('role="alert"');
    expect(denied.html).not.toContain("QA-private-folder");
    expect(denied.html).toContain("Ctrl+C");
    expect(denied.details.open).toBe(true);
    expect(field.select).toHaveBeenCalledOnce();
    expect(denied.button.disabled).toBeFalsy();
    denied.button.onClick!({ detail: 1 });
    await Promise.resolve(); await Promise.resolve();
    const retried = render();
    expect(retried.html).not.toContain('role="alert"');
    expect(retried.html).toContain("Информация о сборке скопирована.");
    expect(writeText).toHaveBeenCalledTimes(2);
  });
});
