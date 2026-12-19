import { useEffect, useRef, useState } from "react";
import { ToolIcon } from "../../components/ToolIcon";
import { invoke, networkAccessIsPaused } from "../../lib/networkDiagnostics";
import { meshOrigin } from "./meshCentralPortal";

type Status = { running: boolean; origin: string | null; bundled: boolean };
type Action = "open" | "stop";
interface View {
  status: Status | null;
  pending: Action | null;
  failed: { action: Action; message: string } | null;
  stale: boolean;
}
const initial: View = { status: null, pending: null, failed: null, stale: false };

function failureMessage(action: Action, reason: unknown) {
  if (action === "stop") return "Остановка не подтверждена. Закройте Ассистент вручную или повторите попытку.";
  switch (reason) {
    case "BAD_INVITE": return "Проверьте адрес и ссылку. На портале оператор должен выбрать только «MeshCentral Ассистент».";
    case "EXPIRED_INVITE": return "Приглашение недействительно или истекло. Попросите новое приглашение.";
    case "SERVER_UNAVAILABLE": return "Не удалось проверить приглашение на сервере. Проверьте связь и повторите попытку.";
    case "ALREADY_RUNNING": return "Ассистент уже запущен. Проверьте его окно перед новым запросом.";
    case "ASSISTANT_FILES": return "Не удалось проверить файлы Ассистента в СБК. Обратитесь к администратору.";
    default: return "Запуск не подтверждён. Для повторной попытки вставьте приглашение заново.";
  }
}

// Check the literal path and query before URL normalization. Never infer the
// trusted server from the invitation, a saved portal entry or the clipboard.
const invitationPattern = /^([a-zA-Z]+:\/\/[a-zA-Z0-9.-]{1,253}(?::443)?)\/agentinvite\?c=[A-Za-z0-9@$_-]{32,2048}={0,2}$/;

export function watchMeshAssistant(changed: (view: View) => void) {
  let view = initial;
  let active = true;
  let generation = 0;
  let timer: number | undefined;

  function publish(next: View) {
    view = next;
    changed(next);
  }

  async function run(action: Action | "status", send: () => Promise<Status>) {
    if (!active || view.pending) return;
    window.clearTimeout(timer);
    const request = ++generation;
    if (action !== "status") publish({ ...view, pending: action, failed: null });
    try {
      const result = await send();
      if (!active || request !== generation) return;
      const { running, bundled } = result;
      const origin = running && result.origin ? meshOrigin(result.origin) : null;
      const failed = view.failed?.action === (running ? "stop" : "open") ? view.failed : null;
      publish({ status: { running, bundled, origin }, pending: null, failed, stale: false });
    } catch (reason) {
      if (!active || request !== generation) return;
      // Do not surface native error text. A rejected launch/stop does not
      // determine whether the owned child is still running.
      if (action !== "status") {
        publish({ ...view, pending: null, failed: { action, message: failureMessage(action, reason) } });
        refresh();
        return;
      }
      publish({ ...view, stale: true });
    }
    if (view.status?.running) timer = window.setTimeout(refresh, 3000);
  }

  function refresh() { void run("status", () => invoke<Status>("mesh_assistant_status")); }
  refresh();
  window.addEventListener("focus", refresh);
  return {
    refresh,
    open(address: string, invitation: string) {
      if (!active || view.pending || view.stale || !view.status?.bundled || view.status.running || networkAccessIsPaused()) return;
      const origin = meshOrigin(address);
      if (!origin) return "address";
      const server = invitationPattern.exec(invitation)?.[1];
      if (!server || meshOrigin(server) !== origin) return "invitation";
      void run("open", () => invoke<Status>("mesh_assistant_open", { origin, invitation }));
    },
    stop() {
      if (view.status?.running || view.stale) void run("stop", () => invoke<Status>("mesh_assistant_stop"));
    },
    dispose() {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    },
  };
}

type Controller = ReturnType<typeof watchMeshAssistant>;

export function MeshAssistant({ paused }: { paused: boolean }) {
  const [view, setView] = useState(initial);
  const controller = useRef<Controller | null>(null);
  useEffect(() => {
    const current = watchMeshAssistant(setView);
    controller.current = current;
    return () => { controller.current = null; current.dispose(); };
  }, []);
  return <MeshAssistantPanel view={view} paused={paused}
    open={(address, invitation) => controller.current?.open(address, invitation)}
    stop={() => controller.current?.stop()} refresh={() => controller.current?.refresh()} />;
}

export function MeshAssistantPanel({ view, paused, open, stop, refresh }: {
  view: View; paused: boolean;
} & Pick<Controller, "open" | "stop" | "refresh">) {
  const { status, stale, pending, failed } = view;
  const running = status?.running;
  return <section className="devices-panel mesh-assistant" aria-labelledby="mesh-assistant-title">
    <h2 id="mesh-assistant-title">Получить помощь на этом ПК</h2>
    {stale ? <p role="alert">Не удалось проверить состояние Ассистента. Если вы открывали его через СБК, его можно остановить.</p>
      : !status ? <p role="status">Проверяем Ассистент…</p>
      : running ? <p role="status">
        {pending === "stop" ? "Останавливаем Ассистент…" : "Ассистент запущен."}
        {status.origin && <> Сервер <bdi>{status.origin}</bdi>.</>} Состояние сеанса смотрите в окне Ассистента.
      </p>
      : !status.bundled ? <p role="status">В этой сборке СБК Ассистент недоступен. Обратитесь к администратору.</p>
      : paused ? <p role="status">Чтобы запросить помощь, возобновите доступ к сети.</p>
      : <InvitationFields open={open} busy={pending === "open"} />}
    {(running || stale) && <div className="devices-actions">
      <button type="button" className="secondary devices-close" data-network-offline-allowed
        disabled={!!pending} onClick={stop}>Остановить Ассистент</button>
      {stale && <button type="button" className="secondary" data-network-offline-allowed
        disabled={!!pending} onClick={refresh}>Обновить статус</button>}
    </div>}
    {failed && <p className="devices-server-error" role="alert">{failed.message}</p>}
    {!stale && !paused && (running || status?.bundled) && <div className="devices-note mesh-assistant-consent">
      <ToolIcon name="lock" />
      <p>В Ассистенте нажмите «Запросить помощь». Подтвердите показ экрана и доступ к файлам по отдельности только для доверенного оператора. Оставьте флажок повторного доступа на 5 минут снятым. Если запроса согласия нет, остановите Ассистент.</p>
    </div>}
  </section>;
}

function InvitationFields({ open, busy }: { open: Controller["open"]; busy: boolean }) {
  const address = useRef<HTMLInputElement>(null);
  const link = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState<ReturnType<Controller["open"]>>();

  function submit() {
    if (busy || !address.current || !link.current) return;
    // Keep the private link out of React state, form submissions and history.
    const issue = open(address.current.value, link.current.value);
    if (issue !== "address") link.current.value = "";
    setInvalid(issue);
    if (issue === "address") address.current.focus();
    if (issue === "invitation") link.current.focus();
  }

  return <>
    <p id="mesh-assistant-hint">Сверьте адрес сервера с оператором отдельно от ссылки. Вставьте приглашение и подтвердите запуск встроенного Ассистента в окне СБК.</p>
    <div className="devices-actions mesh-assistant-fields" onInput={() => setInvalid(undefined)}>
      <label>HTTPS-адрес доверенного сервера
        <input ref={address} type="text" inputMode="url" autoCapitalize="none" spellCheck={false} autoComplete="off"
          placeholder="https://mesh.example.org" disabled={busy} aria-invalid={invalid === "address"}
          aria-describedby={invalid === "address" ? "mesh-assistant-error" : "mesh-assistant-hint"} />
      </label>
      <label>Личная ссылка-приглашение
        <input ref={link} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
          placeholder="Вставьте ссылку" disabled={busy} aria-invalid={invalid === "invitation"}
          aria-describedby={invalid === "invitation" ? "mesh-assistant-error" : "mesh-assistant-hint"} />
      </label>
      <button type="button" className="primary" disabled={busy} onClick={submit} aria-live="polite">
        {busy ? "Ожидаем подтверждения…" : "Открыть Ассистент"}
      </button>
    </div>
    {invalid && <p className="devices-server-error" id="mesh-assistant-error" role="alert">{invalid === "address"
      ? "Укажите публичный HTTPS-адрес сервера без пути и данных входа. Допустим только порт 443."
      : "Вставьте полную ссылку от указанного сервера. Если адреса различаются, уточните их у оператора."}</p>}
  </>;
}
