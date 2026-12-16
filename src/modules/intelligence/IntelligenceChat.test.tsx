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
    expect(markup).not.toContain("＋ Файлы");
  });
});
