export type ServerProfile = { host: string; key: string };
export type ServerState =
  | { kind: "saved"; profile: ServerProfile }
  | { kind: "public" | "invalid" | "unavailable" };

export const serverProfileKey = "sbk.devices.rustdesk.server.v1";
export const maxProfileSize = 4096;

function validHost(host: string) {
  const parts = host.split(".");
  if (parts.length === 4 && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return true;
  return host.length <= 253 && parts.length > 1 && /^[a-z]{2,63}$/.test(parts[parts.length - 1])
    && parts.every((p) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p));
}

export function validateProfile(data: unknown): ServerProfile {
  const value = data as Partial<ServerProfile> | null;
  const host = typeof value?.host === "string" ? value.host.trim().toLowerCase() : "";
  const key = typeof value?.key === "string" ? value.key.trim() : "";
  if (!validHost(host)) throw new Error("Укажите домен или IPv4 сервера ID без протокола, порта и пути.");
  // A 32-byte public key has 43 base64 digits and exactly one padding character.
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key) || btoa(atob(key)) !== key) {
    throw new Error("Нужен открытый ключ Ed25519 сервера в Base64 (44 символа, включая = в конце).");
  }
  return { host, key };
}

export function importProfile(text: string): ServerProfile {
  if (text.length > maxProfileSize) throw new Error("Файл настроек слишком большой. Выберите экспорт сервера RustDesk до 4 КБ.");
  let data;
  try {
    const source = text.trim();
    // RustDesk ServerConfig.encode reverses a base64url-encoded JSON string.
    data = JSON.parse(source.startsWith("{") ? source : atob(source.split("").reverse().join("").replace(/-/g, "+").replace(/_/g, "/")));
    if (!data || typeof data !== "object" || Object.keys(data).some((k) => !["host", "key", "relay", "api"].includes(k))) {
      throw new Error();
    }
  } catch {
    throw new Error("Не удалось прочитать настройки. Вставьте строку экспорта сервера RustDesk целиком.");
  }
  if (data.api || data.relay) throw new Error("СБК поддерживает единый сервер без отдельных адресов API и ретранслятора.");
  return validateProfile(data);
}

// Called only in the main macOS webview. A read failure must never route the
// operator through the public service.
export function readServer(): ServerState {
  let raw;
  try {
    raw = window.localStorage.getItem(serverProfileKey);
  } catch {
    return { kind: "unavailable" };
  }
  if (raw === null) return { kind: "public" };
  try {
    const data = JSON.parse(raw);
    if (Object.keys(data).length !== 2) return { kind: "invalid" };
    return { kind: "saved", profile: validateProfile(data) };
  } catch {
    return { kind: "invalid" };
  }
}

export function saveServer(draft: ServerProfile | null): ServerState {
  const profile = draft === null ? null : validateProfile(draft);
  try {
    if (profile === null) {
      window.localStorage.removeItem(serverProfileKey);
      return { kind: "public" };
    }
    window.localStorage.setItem(serverProfileKey, JSON.stringify(profile));
    return { kind: "saved", profile };
  } catch {
    throw new Error("Не удалось сохранить настройки на этом Mac. Проверьте доступ к локальному хранилищу.");
  }
}
