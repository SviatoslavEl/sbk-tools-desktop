import { useEffect, useState, type ReactNode } from "react";

export function analysisStage(label: string, index: number, total: number) {
  return total > 1 ? `Этап ${index} из ${total} · ${label}` : label;
}

export function contractStage(progress: {
  phase: "prepare" | "extraction" | "review" | "assemble";
  completedRequests: number;
  totalRequests: number;
}) {
  if (progress.phase === "prepare") return "Разделяем договор на части";
  if (progress.phase === "assemble") return "Собираем черновик КП";
  // A block has two requests. The callback fires before each request.
  const label = progress.phase === "extraction" ? "Извлекаем факты" : "Проверяем факты и условия";
  const blocks = progress.totalRequests / 2;
  return blocks > 1 ? `Часть ${Math.floor(progress.completedRequests / 2) + 1} из ${blocks} · ${label}` : label;
}

export function elapsedTime(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const digits = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  return [hours ? digits(hours) : "", digits(Math.floor(seconds / 60) % 60), digits(seconds % 60)].filter(Boolean).join(":");
}

// Keep the clock local so that waiting for a model does not re-render the
// document, the chat history and every result card once a second.
export function AnalysisProgress({ startedAt, children }: { startedAt: number; children: ReactNode }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const clock = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(clock);
  }, []);
  return <div className="iw-analysis-status">
    <span className="iw-spinner" aria-hidden="true" />
    <span role="status">{children}</span>
    <span role="timer" aria-label="Прошло времени" aria-live="off">{elapsedTime(now - startedAt)}</span>
  </div>;
}
