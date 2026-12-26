import { invoke } from "../../lib/networkDiagnostics";
import { validateProfile, type ServerProfile } from "./serverProfile";

export type Target = "operator" | "client" | "browser";
export type Action = Target | "close" | "downloads";

export type WindowsAction = "inspect" | "choose" | "enable" | "disable" | "open";
export type WindowsPreferences = { path: string | null; enabled: boolean; running: boolean };

// The native picker owns the path. UI calls take no command line or connection settings.
export function windowsClient(action: WindowsAction) {
  return action === "open"
    ? invoke<WindowsPreferences>("device_access_windows_open")
    : invoke<WindowsPreferences>("device_access_windows_settings", { action });
}

export interface DeviceStatus {
  platform: string;
  window: "rustdesk" | null;
  notice: "browserRequired" | "loginFailed" | "downloadFailed" | null;
  received: number;
  revision: number;
}

export interface SavedComputerStatus {
  supported: boolean;
  computer: { revision: string; name: string; suffix: string; matches: boolean } | null;
}

export function deviceNotice(notice: DeviceStatus["notice"]) {
  switch (notice) {
    case "loginFailed":
      return "Не удалось открыть страницу входа. Проверьте подключение и браузер по умолчанию. Оставьте окно RustDesk открытым.";
    case "browserRequired":
      return "СБК заблокировала неподдерживаемую ссылку. Если запрос входа уже отправлен, дождитесь его завершения или истечения срока действия.";
    case "downloadFailed":
      return "Не удалось сохранить файл. Проверьте имя и права на папку загрузок или повторите передачу в браузере.";
    default:
      return "";
  }
}

export const readDeviceStatus = () => invoke<DeviceStatus>("device_access_status");

export function readSavedComputer(profile: ServerProfile | null) {
  return invoke<SavedComputerStatus>("device_access_saved", { profile: profile && validateProfile(profile) });
}

export function saveComputer(profile: ServerProfile, name: string, peerId: string) {
  const label = name.trim();
  const id = peerId.replace(/[ \u00a0\u2009\u202f]/g, "");
  if (!label || [...label].length > 48 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(label)) {
    throw new Error("Укажите название ПК от 1 до 48 символов без управляющих знаков.");
  }
  if (!/^[1-9][0-9]{5,15}$/.test(id)) {
    throw new Error("Введите ID RustDesk из 6–16 цифр. Первая цифра не может быть нулём.");
  }
  return invoke<SavedComputerStatus>("device_access_save", { profile: validateProfile(profile), name: label, peerId: id });
}

export const forgetComputer = (bookmarkRevision: string) => invoke<SavedComputerStatus>("device_access_forget", { bookmarkRevision });

// Only the initial save sends the full ID. RustDesk manages authentication
// inside its own window, including the option to remember a password.
export function openSavedComputer(profile: ServerProfile, bookmarkRevision: string, mode: "desktop" | "fileTransfer" = "desktop") {
  return invoke<DeviceStatus>("device_access_open", {
    provider: "rustdesk", target: "operator", profile: validateProfile(profile), bookmarkRevision,
    ...(mode === "fileTransfer" ? { savedMode: mode } : {}),
  });
}

export function deviceAction(action: Action, profile: ServerProfile | null = null) {
  switch (action) {
    case "downloads": return invoke<DeviceStatus>("device_access_downloads");
    case "close": return invoke<DeviceStatus>("device_access_close");
    default: {
      const options = action === "operator"
        ? { profile: profile === null ? null : validateProfile(profile) } : {};
      return invoke<DeviceStatus>("device_access_open", { provider: "rustdesk", target: action, ...options });
    }
  }
}

export function latestStatus(old: DeviceStatus | null, next: DeviceStatus) {
  return old && old.revision > next.revision ? old : next;
}
