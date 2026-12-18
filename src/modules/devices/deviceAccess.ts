import { invoke } from "../../lib/networkDiagnostics";

export type Provider = "rustdesk" | "kontur";
export type Target = "operator" | "client" | "browser";
export type Action = Target | "close" | "downloads";

export interface DeviceStatus {
  platform: string;
  window: Provider | null;
  notice: "browserRequired" | "downloadFailed" | null;
  received: number;
  revision: number;
}

export const services = {
  rustdesk: {
    name: "RustDesk",
    site: "Открыть сайт RustDesk",
    windows: "Скачайте EXE для Windows x64, запустите без установки и оставьте окно открытым.",
    credentials: "ID и одноразовый пароль",
    mac: "На Mac нажмите «Подключиться» и заполните «Удалённый ID». Подтвердите запрос на ПК или введите одноразовый пароль.",
    transfer: "В меню RustDesk откройте передачу файлов. Выберите файлы на рабочем ПК и скачайте их на Mac.",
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

export const readDeviceStatus = () => invoke<DeviceStatus>("device_access_status");
export function deviceAction(action: Action, provider: Provider) {
  switch (action) {
    case "downloads": return invoke<DeviceStatus>("device_access_downloads");
    case "close": return invoke<DeviceStatus>("device_access_close");
    default: return invoke<DeviceStatus>("device_access_open", { provider, target: action });
  }
}

export function latestStatus(old: DeviceStatus | null, next: DeviceStatus) {
  return old && old.revision > next.revision ? old : next;
}
