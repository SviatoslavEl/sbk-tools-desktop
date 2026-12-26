import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IntelligenceChat } from "./IntelligenceChat";
import type { ConnectionProfile } from "./connectionApi";

const profile: ConnectionProfile = {
  id: "local", name: "Локальная модель", scope: "local", protocol: "ollama",
  endpoint: "http://127.0.0.1:11434", model: "test-model", timeoutSeconds: 30,
};

describe("new chat composer", () => {
  it("shows Send and the connection hint before a model is connected", () => {
    const markup = renderToStaticMarkup(<IntelligenceChat workspaceRoot="/test" profile={profile} apiKey="" tools={[]}
      attachmentsAllowed modelReady={false} onConfigureModel={vi.fn()} onOpenTool={vi.fn()} onPrepareDraft={vi.fn()} />);

    const send = markup.match(/<button[^>]+type="submit"[^>]+>Отправить/u)?.[0];
    expect(send).toBeDefined();
    expect(send).toContain('aria-describedby="iw-chat-model-required"');
    expect(markup).toContain('id="iw-chat-model-required"');
    expect(markup).not.toContain(">Файлы</button>");
    expect(markup).not.toContain("＋");
    for (const command of ["Новый чат", "Новый проект"]) {
      expect(markup).toContain("</svg>" + command + "</button>");
    }
  });

  it("uses decorative vector icons for adding files and creating chats and projects", () => {
    const markup = renderToStaticMarkup(<IntelligenceChat workspaceRoot="/test" profile={profile} apiKey="" tools={[]}
      attachmentsAllowed modelReady onConfigureModel={vi.fn()} onOpenTool={vi.fn()} onPrepareDraft={vi.fn()} />);
    for (const command of ["Новый чат", "Новый проект", "Файлы"]) {
      const button = markup.split("<button").find(part => part.includes(command + "</button>"));
      expect(button).toContain('<svg ');
      expect(button).toContain('aria-hidden="true" focusable="false"');
      expect(button).not.toContain("＋");
    }
  });
});
