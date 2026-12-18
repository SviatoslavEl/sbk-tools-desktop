import { invoke } from "../../lib/networkDiagnostics";
import { validateProfile, type ServerProfile } from "./serverProfile";

export type Provider = "rustdesk" | "kontur";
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
  window: Provider | null;
  notice: "browserRequired" | "loginFailed" | "downloadFailed" | null;
  received: number;
  revision: number;
}

export interface SavedComputerStatus {
  supported: boolean;
  computer: { revision: string; name: string; suffix: string; matches: boolean } | null;
}

export const services = {
  rustdesk: {
    name: "RustDesk",
    site: "Открыть сайт RustDesk",
    windows: "Скачайте EXE для Windows x64, запустите без установки и оставьте окно открытым.",
    credentials: "ID и одноразовый пароль",
    mac: "В RustDesk откройте «Настройки» → «Аккаунт» → «Войти». Выберите Google или GitHub один раз и нажмите «Открыть браузер».",
    transfer: "В меню компьютера в RustDesk выберите «Передать файлы». Отметьте нужный файл на ПК и нажмите «Скачать».",
  },
  kontur: {
    name: "Контур.Админ",
    site: "Открыть сайт Контура",
    windows: "Скачайте и запустите приложение абонента. Оставьте окно с портом и паролем открытым.",
    credentials: "порт и временный пароль",
    mac: "На Mac нажмите «Подключиться», войдите в Контур и введите порт и временный пароль с рабочего ПК.",
    transfer: "В окне оператора нажмите «Передача файлов». Выберите файлы на рабочем ПК и скачайте их на Mac.",
  },
} as const;

export function deviceNotice(notice: DeviceStatus["notice"], provider: Provider) {
  switch (notice) {
    case "loginFailed":
      return "Не удалось открыть страницу входа. Проверьте подключение и браузер по умолчанию. Оставьте окно RustDesk открытым.";
    case "browserRequired":
      return provider === "rustdesk"
        ? "СБК заблокировала неподдерживаемую ссылку. Если запрос входа уже отправлен, дождитесь его завершения или истечения срока действия."
        : "Сервис запросил переход за пределы встроенного окна. Если вход не завершён, выберите «Открыть в браузере».";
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
  if (!label || [...label].length > 48 || /[\u0000-\u001f\u007f-\u009f]/.test(label)) {
    throw new Error("Укажите название ПК от 1 до 48 символов.");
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

export function deviceAction(action: Action, provider: Provider, profile: ServerProfile | null = null) {
  switch (action) {
    case "downloads": return invoke<DeviceStatus>("device_access_downloads");
    case "close": return invoke<DeviceStatus>("device_access_close");
    default: {
      const options = action === "operator" && provider === "rustdesk"
        ? { profile: profile === null ? null : validateProfile(profile) } : {};
      return invoke<DeviceStatus>("device_access_open", { provider, target: action, ...options });
    }
  }
}

export function latestStatus(old: DeviceStatus | null, next: DeviceStatus) {
  return old && old.revision > next.revision ? old : next;
}
