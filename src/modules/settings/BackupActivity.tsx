import { useEffect, useState } from "react";

const labels = {
  create: "Создаём резервную копию…",
  verify: "Проверяем целостность резервной копии…",
  restore: "Восстанавливаем данные…",
};

export type BackupTask = { operation: keyof typeof labels; startedAt: number };

function elapsedTime(startedAt: number) {
  const seconds = Math.max(0, Math.floor((performance.now() - startedAt) / 1000));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map((value) => String(value).padStart(2, "0")).join(":");
}

export function BackupActivity({ operation, startedAt }: BackupTask) {
  const [elapsed, setElapsed] = useState(() => elapsedTime(startedAt));
  useEffect(() => {
    // Recompute from the original start after a delayed tick or a background tab.
    const timer = setInterval(() => setElapsed(elapsedTime(startedAt)), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div className="backup-activity" data-operation={operation}>
      <span className="backup-activity-spinner" aria-hidden="true" />
      <span role="status">{labels[operation]}</span>
      <span role="timer" aria-label="Прошло времени" aria-live="off">{elapsed}</span>
    </div>
  );
}
