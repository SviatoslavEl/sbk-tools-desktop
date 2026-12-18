import { useRef, useState } from "react";
import { importProfile, maxProfileSize, saveServer, type ServerState } from "./serverProfile";

interface Props {
  server: ServerState;
  locked: boolean;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onSave: (server: ServerState) => void;
}

export function ServerSettings({ server, locked, editing, onEdit, onSave }: Props) {
  const profile = server.kind === "saved" ? server.profile : null;
  const [host, setHost] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  function edit() {
    setHost(profile?.host ?? "");
    setKey(profile?.key ?? "");
    setError("");
    onEdit(true);
  }

  function save(reset: boolean) {
    if (locked || loading) return;
    try {
      onSave(saveServer(reset ? null : { host, key }));
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  function load(text: string) {
    try {
      const next = importProfile(text);
      setHost(next.host);
      setKey(next.key);
      setError("");
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  async function loadFile(file: File) {
    setLoading(true);
    try {
      if (file.size > maxProfileSize) setError("Выберите файл настроек RustDesk до 4 КБ.");
      else load(await file.text());
    } catch {
      setError("Не удалось открыть файл. Скопируйте и вставьте строку экспорта.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="devices-server" data-workspace-managed-disabled="true">
      <div className="devices-server-title">
        <span>Сервер ID · <strong>{profile?.host ?? (server.kind === "public" ? "Публичный RustDesk" : "Недоступен")}</strong></span>
        {!editing && !locked && <button className="secondary" type="button" onClick={edit}>Настроить</button>}
      </div>
      {server.kind === "invalid" && <p role="alert" className="devices-server-error">Профиль повреждён. Сохраните настройки заново или выберите публичный сервер.</p>}
      {server.kind === "unavailable" && <p role="alert" className="devices-server-error">Хранилище Mac недоступно. Проверьте доступ и сохраните настройки заново.</p>}
      {editing && !locked && <form onSubmit={(event) => { event.preventDefault(); save(false); }}>
        <fieldset disabled={loading}>
          <div className="devices-server-import">
            <input ref={picker} hidden type="file" accept=".txt,.json" onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void loadFile(file);
            }} />
            <label>Строка экспорта RustDesk
              <input type="text" autoComplete="off" spellCheck={false} placeholder="Вставьте строку экспорта"
                value="" onChange={(e) => load(e.target.value)} />
            </label>
            <button type="button" className="secondary" onClick={() => picker.current?.click()}>{loading ? "Чтение…" : "Из файла"}</button>
          </div>
          <label>Сервер ID
            <input type="text" autoComplete="off" spellCheck={false} placeholder="Домен или IPv4 без порта" required
              value={host} onChange={(e) => { setHost(e.target.value); setError(""); }} />
          </label>
          <label>Открытый ключ (Key)
            <input type="text" autoComplete="off" spellCheck={false} placeholder="Открытый ключ сервера в Base64" required
              value={key} onChange={(e) => { setKey(e.target.value); setError(""); }} />
          </label>
          <p>Проверьте адрес и ключ перед сохранением. Профиль действует только в окне СБК на этом Mac.</p>
          {error && <p className="devices-server-error" role="alert">{error}</p>}
          <div className="devices-actions">
            <button type="submit" className="primary">Сохранить</button>
            <button type="button" className="secondary" onClick={() => onEdit(false)}>Отмена</button>
            {server.kind !== "public" && <button type="button" className="secondary" onClick={() => save(true)}>Вернуть публичный сервер</button>}
          </div>
        </fieldset>
      </form>}
      {!editing && server.kind === "public" && <p className="devices-licence">Только для тестов. Не передавайте рабочие документы через публичный сервер.</p>}
      {!editing && profile && <p>Внешний браузер использует собственные настройки.</p>}
    </div>
  );
}
