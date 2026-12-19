import { listen } from "@tauri-apps/api/event";
import { invoke } from "../../lib/networkDiagnostics";

export interface MeshStatus {
  platform: string;
  open: boolean;
  origin: string | null;
  received: number;
  notice: "blocked" | "downloadFailed" | null;
  revision: number;
}

const addressKey = "sbk.devices.meshcentral.origin.v1";
const localDomains = new Set(["local", "localhost", "localdomain", "lan", "internal", "home", "corp",
  "intranet", "test", "invalid", "example", "arpa", "onion"]);

// Match the native public-server policy. The native command checks the origin independently.
function publicIPv4(parts: string[]) {
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return false;
  const [a, b, c] = parts.map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

export function meshOrigin(address: string): string | null {
  // Check raw input before URL can fold a path, credentials or unusual IPv4 syntax into an origin.
  const host = /^https:\/\/([a-z0-9.-]{1,253})(?::443)?\/?$/i.exec(address.trim())?.[1].toLowerCase();
  if (!host) return null;
  const parts = host.split(".");
  const tld = parts[parts.length - 1];
  const domain = parts.length > 1 && !localDomains.has(tld) && (/^[a-z]{2,}$/.test(tld) || tld.startsWith("xn--"))
    && parts.every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
  if (!domain && !publicIPv4(parts)) return null;
  try {
    const url = new URL("https://" + host);
    return url.hostname === host ? url.origin : null;
  } catch { return null; }
}

export function readMeshAddress() {
  try {
    return meshOrigin(window.localStorage.getItem(addressKey) ?? "") ?? "";
  } catch { return ""; }
}

export function rememberMeshAddress(address: string, checked: boolean, opened: MeshStatus) {
  if (!checked || !opened.open || !opened.origin) return;
  const origin = meshOrigin(address);
  if (origin && meshOrigin(opened.origin) === origin) window.localStorage.setItem(addressKey, origin);
}

export const forgetMeshAddress = () => window.localStorage.removeItem(addressKey);

export function latestMeshStatus(previous: MeshStatus | null, next: MeshStatus) {
  return previous && previous.revision > next.revision ? previous : next;
}

export const readMeshStatus = () => invoke<MeshStatus>("mesh_portal_status");

export function watchMeshPortal(accept: (next: MeshStatus) => void, failed: () => void) {
  let active = true;
  let generation = 0;
  const refresh = () => {
    if (!active) return;
    const request = ++generation;
    void readMeshStatus().then(
      next => { if (active) accept(next); },
      () => { if (active && request === generation) failed(); },
    );
  };
  const subscription = listen<MeshStatus>("mesh-portal-changed", ({ payload }) => {
    if (!active) return;
    // A delayed failed poll must not discredit an intervening window event.
    generation++;
    accept(payload);
  });
  void subscription.then(refresh, refresh);
  window.addEventListener("focus", refresh);
  return () => {
    active = false;
    window.removeEventListener("focus", refresh);
    void subscription.then(dispose => dispose()).catch(() => undefined);
  };
}

export const closeMeshPortal = () => invoke<MeshStatus>("mesh_portal_close");
export const openMeshDownloads = () => invoke<MeshStatus>("mesh_portal_downloads");
export function openMeshPortal(address: string) {
  const origin = meshOrigin(address);
  if (!origin) throw new Error("Проверьте адрес сервера MeshCentral.");
  return invoke<MeshStatus>("mesh_portal_open", { origin });
}
