import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnalysisProgress, analysisStage, contractStage, elapsedTime } from "./AnalysisProgress";

describe("analysis activity", () => {
  it("uses the real grouped prompt count and leaves single requests unnumbered", () => {
    expect(analysisStage("Кадры", 1, 1)).toBe("Кадры");
    expect(analysisStage("Кадры", 2, 4)).toBe("Этап 2 из 4 · Кадры");
  });

  it("shows the same block for both model passes and never adds a fictitious final block", () => {
    expect(contractStage({ phase: "prepare", completedRequests: 0, totalRequests: 0 })).toBe("Разделяем договор на части");
    expect(contractStage({ phase: "extraction", completedRequests: 0, totalRequests: 6 })).toBe("Часть 1 из 3 · Извлекаем факты");
    expect(contractStage({ phase: "review", completedRequests: 1, totalRequests: 6 })).toBe("Часть 1 из 3 · Проверяем факты и условия");
    expect(contractStage({ phase: "review", completedRequests: 5, totalRequests: 6 })).toContain("Часть 3 из 3");
    expect(contractStage({ phase: "assemble", completedRequests: 6, totalRequests: 6 })).toBe("Собираем черновик КП");
  });

  it("shows elapsed time rather than estimates and keeps the clock out of the live announcement", () => {
    expect(elapsedTime(-500)).toBe("00:00");
    expect(elapsedTime(61_999)).toBe("01:01");
    expect(elapsedTime(3_607_000)).toBe("01:00:07");
    const html = renderToStaticMarkup(<AnalysisProgress startedAt={performance.now()}>Ждём ответ модели</AnalysisProgress>);
    expect(html).toContain('role="status">Ждём ответ модели</span>');
    expect(html).toContain('role="timer"');
    expect(html).toContain('aria-live="off"');
    expect(html).not.toContain("%");
  });
});
