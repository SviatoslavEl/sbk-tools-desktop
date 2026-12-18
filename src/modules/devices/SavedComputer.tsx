import { useRef, useState } from "react";
import { ConfirmDialog } from "../../components/Dialog";
import { ToolIcon } from "../../components/ToolIcon";
import type { SavedComputerStatus } from "./deviceAccess";

interface Props {
  computer: SavedComputerStatus["computer"];
  paused: boolean;
  busy: boolean;
  onSave: (name: string, peerId: string) => void;
  onConnect: () => void;
  onTransfer: () => void;
  onForget: () => Promise<void>;
}

export function SavedComputer({ computer, paused, busy, onSave, onConnect, onTransfer, onForget }: Props) {
  const [confirming, setConfirming] = useState(false);
  const name = useRef<HTMLInputElement>(null);
  const peerId = useRef<HTMLInputElement>(null);

  if (!computer) return (
    <form className="devices-computer" autoComplete="off" data-workspace-managed-disabled="true" data-network-offline-allowed
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && name.current && peerId.current) onSave(name.current.value, peerId.current.value);
      }}>
      <h2>Сохранить рабочий ПК</h2>
      <p>Откройте RustDesk на рабочем ПК и скопируйте его ID.</p>
      <div className="devices-computer-fields">
        <label>Название ПК
          <input ref={name} type="text" defaultValue="Рабочий ПК" required disabled={busy}
            autoComplete="off" spellCheck={false} />
        </label>
        <label>ID RustDesk
          <input ref={peerId} type="text" inputMode="numeric" placeholder="123 456 789" required disabled={busy}
            autoComplete="off" spellCheck={false} />
        </label>
      </div>
      <p>При первом подключении введите постоянный пароль в окне RustDesk и выберите «Запомнить пароль».</p>
      <p className="devices-licence">Тогда любой, у кого есть доступ к разблокированному Mac, сможет подключиться к ПК.</p>
      <div className="devices-actions">
        <button type="submit" className="primary" disabled={busy}>
          {paused ? "Сохранить" : <>Сохранить и подключиться<ToolIcon name="arrow-right" /></>}
        </button>
      </div>
    </form>
  );

  const unavailable = paused || busy || !computer.matches || !computer.suffix;
  return (
    <div className="devices-computer" data-workspace-managed-disabled="true">
      <h2><bdi>{computer.name}</bdi>{computer.suffix && <span>ID ••• {computer.suffix}</span>}</h2>
      {!computer.suffix
        ? <p className="devices-server-error" role="alert">Запись о ПК повреждена. Нажмите «Забыть» и сохраните ПК заново.</p>
        : !computer.matches
          ? <p className="devices-server-error" role="alert">Адрес или ключ сервера изменился. Верните прежние настройки через «Настроить» или забудьте ПК.</p>
          : <p>Убедитесь, что на ПК запущен RustDesk. Если он запросит пароль, введите постоянный пароль и выберите «Запомнить пароль».</p>}
      <div className="devices-actions">
        <button className="primary" type="button" disabled={unavailable} onClick={onConnect}>
          Подключиться<ToolIcon name="arrow-right" />
        </button>
        <button className="secondary" type="button" disabled={unavailable} onClick={onTransfer}>
          Передать файлы<ToolIcon name="folder" />
        </button>
        <button className="secondary devices-close" type="button" data-network-offline-allowed disabled={busy}
          onClick={() => setConfirming(true)}>Забыть</button>
      </div>
      {confirming && <div data-network-offline-allowed>
        <ConfirmDialog title="Забыть компьютер?" confirmLabel="Забыть"
          message="С этого Mac будут удалены ID и отдельный профиль RustDesk с сохранёнными данными входа. Для нового подключения их придётся ввести заново."
          onClose={() => setConfirming(false)}
          onConfirm={async () => { await onForget(); setConfirming(false); }} />
      </div>}
    </div>
  );
}
