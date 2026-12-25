import type { SharedBackupPolicySnapshot } from "../../lib/sharedWorkspace";
import type { WorkspaceHealth } from "./health";

const names: Record<string, string> = {
  other: "Прочие",
  settings: "Настройки",
  calculator: "Калькулятор",
  scanner: "Сканер",
  "contract-experience": "Договоры и контрагенты",
  staff: "Кадры",
  procurement: "Закупки",
  "tender-calendar": "Календарь",
  "commercial-proposals": "КП",
};

export function describeBackupModules(modules: string[], records?: Record<string, number>) {
  return modules
    .map((module) => {
      const count = records?.[module];
      return (names[module] ?? module) + (count === undefined ? "" : ` (${count})`);
    })
    .join(", ");
}

export function backupSummary(
  backup: WorkspaceHealth["backup"] | undefined,
  snapshot: SharedBackupPolicySnapshot | null,
  editor: boolean,
  now = Date.now(),
) {
  const policy = snapshot?.policy;
  const full = backup?.verification.lastFull;
  const whole = full?.check.createdAt ? Date.parse(full.check.createdAt) : NaN;
  const interval = (policy?.backupHours || 24) * 3_600_000;
  const stale = !Number.isFinite(whole) || whole > now || now - whole > interval;
  const passwordMissing = !!(editor && policy?.protection && !backup?.sessionReady);
  let warning = "";
  if (policy) {
    if (policy.backupHours === 0) {
      warning =
        "Автоматические копии выключены. Выберите расписание, место хранения, защиту и срок хранения в настройках.";
    } else if (policy.lastSuccessAt > now || policy.lastAttemptAt > now) {
      warning = "Время автоматической копии находится в будущем. Проверьте часы компьютера.";
    } else if (!policy.lastSuccessAt || now - policy.lastSuccessAt >= interval) {
      const remaining = policy.lastAttemptAt - now + 600_000;
      const reason = !editor
        ? "В просмотре копии не создаются. Задание ждёт редактора."
        : passwordMissing
          ? "В настройках задайте пароль копий для текущего сеанса редактора."
          : policy.lastAttemptAt > policy.lastSuccessAt && remaining > 0
            ? `Попытка ещё не подтверждена. Следующая проверка через ${Math.ceil(remaining / 60_000)} мин.`
            : "Редактор проверит возможность запуска в течение минуты.";
      warning = `Срок автоматической копии наступил. ${reason}`;
    } else if (passwordMissing) {
      warning = "Пароль защиты для текущего сеанса не задан. Включите защиту в настройках до следующего запуска.";
    }
  }
  return { warning, stale, full, maxHours: interval / 3_600_000 };
}
