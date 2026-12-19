import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invoke as nativeInvoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyNetworkAccessStatus } from "../../lib/networkDiagnostics";
import { MeshAssistantPanel, watchMeshAssistant } from "./MeshAssistant";
import { MeshPortalPanel } from "./MeshCentral";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const origin = "https://support.example.org";
const path = "/agentinvite?c=";
const code = "X9@$_-".repeat(6) + "==";
const invitation = origin + path + code;
const idle = { running: false, bundled: true, origin: null };
const running = { ...idle, running: true, origin };
const invoke = vi.mocked(nativeInvoke);
const statusCall = ["mesh_assistant_status", undefined];
const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
const tick = () => vi.advanceTimersByTimeAsync(0);

function network(phase: "connected" | "disconnected") {
  applyNetworkAccessStatus({ phase, activeOperations: 0, changedAt: "", error: null, restartRequired: false });
}

type View = ComponentProps<typeof MeshAssistantPanel>["view"];
let controller: ReturnType<typeof watchMeshAssistant>;
let view: View;
async function start(status: View["status"] = idle) {
  invoke.mockResolvedValueOnce(status);
  controller = watchMeshAssistant(next => { view = next; });
  await tick();
}

function render(paused = false) {
  return renderToStaticMarkup(<MeshAssistantPanel {...controller} view={view} paused={paused} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, localStorage: storage }));
  network("connected");
});

afterEach(() => {
  controller?.dispose();
  network("connected");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("MeshCentral attended support", () => {
  it("keeps the operator tip separate from blank, masked invitation fields", async () => {
    await start();
    const html = render();
    expect(html).toContain("Получить помощь на этом ПК");
    expect(html).toContain("Открыть Ассистент");
    expect(html).toContain("Запросить помощь");
    expect(html).toContain("доступ к файлам по отдельности");
    expect(html).toContain("на 5 минут снятым");
    expect(html).toMatch(/<input[^>]*type="password"[^>]*autoComplete="off"/i);
    expect(html).not.toMatch(/<form|value=|name=|<a |href=|Скачать|Запомнить адрес/);
    expect(render(true)).not.toMatch(/<input|Открыть Ассистент/);
    expect(storage.getItem).not.toHaveBeenCalled();
    const mac = renderToStaticMarkup(<MeshPortalPanel status={{
      platform: "macos", open: true, origin, received: 0, notice: null, revision: 1,
    }} onUpdate={vi.fn()} paused={false} stale={false} />);
    expect(mac).toContain("«Пригласить» → «MeshCentral Ассистент» на 1 час");
    expect(mac).toContain("Передайте ссылку лично");
    expect(mac).not.toMatch(/type="password"|Открыть Ассистент/);
    expect(invoke.mock.calls).toEqual([statusCall]);
  });

  it("declines missing clients without downloading, launching or polling in the background", async () => {
    await start({ ...idle, bundled: false });
    expect(render()).toContain("Ассистент недоступен");
    expect(render()).not.toMatch(/<input|Открыть Ассистент|Скачать/);
    controller.open(origin, invitation);
    controller.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke.mock.calls).toEqual([statusCall]);
  });

  it("rejects ambiguous servers and malformed or cross-origin invitations locally", async () => {
    await start();
    for (const address of ["", "http://support.example.org", "https://127.0.0.1", origin + ":8080", invitation]) {
      expect(controller.open(address, invitation)).toBe("address");
    }
    for (const link of [
      "", path + code, "https://other.example.org" + path + code, "https://u@support.example.org" + path + code,
      origin + ":8443" + path + code, origin + ":0443" + path + code, origin + "/x/.." + path + code,
      origin + "/" + path + code, origin + "/meshagents?id=10006", origin + "/agentinvite?m=" + code,
      invitation + "&x=1", invitation + "#token", invitation + "\n", invitation + "=", origin + path + code.replace("@", "%40"),
      origin + path + "x".repeat(31), origin + path + "x".repeat(2049), origin + path + "x".repeat(32) + "+",
    ]) {
      expect(controller.open(origin, link)).toBe("invitation");
    }
    network("disconnected");
    controller.open(origin, invitation);
    network("connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke.mock.calls).toEqual([statusCall]);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("submits only on request, suppresses duplicates, polls until stopped and permits stop offline", async () => {
    await start();
    const link = origin + ":443" + path + code;
    invoke.mockResolvedValueOnce(running);
    controller.open(" HTTPS://SUPPORT.EXAMPLE.ORG:443/ ", link);
    controller.open(origin, link);
    window.dispatchEvent(new Event("focus"));
    expect(render()).toContain("Ожидаем подтверждения");
    await tick();
    expect(render()).toContain("Ассистент запущен");
    expect(render()).not.toMatch(/сеанс установлен|подключено|agentinvite/i);
    expect(JSON.stringify(view)).not.toContain(code);
    expect(storage.setItem).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce(running);
    await vi.advanceTimersByTimeAsync(3000);
    network("disconnected");
    expect(render(true)).toMatch(/<button(?![^>]*disabled)[^>]*data-network-offline-allowed="true">Остановить Ассистент/);
    invoke.mockResolvedValueOnce(idle);
    controller.stop();
    controller.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke.mock.calls).toEqual([
      statusCall, ["mesh_assistant_open", { origin, invitation: link }], statusCall, ["mesh_assistant_stop", undefined],
    ]);
    expect(view.status).toEqual(idle);
  });

  it("disregards stale focus checks, a late poll after stop, and responses after unmount", async () => {
    await start();
    let fail!: (e: unknown) => void;
    invoke.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValueOnce(running);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await tick();
    fail(invitation);
    await tick();
    expect(view.stale).toBe(false);
    let resolve!: (value: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(3000);
    invoke.mockResolvedValueOnce(idle);
    controller.stop();
    await tick();
    resolve(running);
    await tick();
    expect(view.status).toEqual(idle);
    invoke.mockResolvedValueOnce(running);
    window.dispatchEvent(new Event("focus"));
    controller.dispose();
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(view.status).toEqual(idle);
    expect(invoke.mock.calls).toEqual([statusCall, statusCall, statusCall, statusCall, ["mesh_assistant_stop", undefined], statusCall]);
  });

  it("keeps the local stop available if status fails and never echoes private links or native errors", async () => {
    await start({ ...running, origin: invitation });
    expect(render()).not.toContain(code);
    invoke.mockRejectedValueOnce(invitation);
    window.dispatchEvent(new Event("focus"));
    await tick();
    expect(render(true)).toContain("Остановить Ассистент");
    expect(render(true)).not.toMatch(/agentinvite|Ассистент запущен/);
    invoke.mockRejectedValueOnce(invitation).mockResolvedValueOnce(running);
    controller.stop();
    await tick();
    expect(render()).toContain("Остановка не подтверждена");
    expect(JSON.stringify(view)).not.toContain(code);
    invoke.mockResolvedValueOnce(idle);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(view.failed).toBeNull();
    expect(view.status).toEqual(idle);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["BAD_INVITE", "выбрать только"],
    ["EXPIRED_INVITE", "Попросите новое приглашение"],
    ["SERVER_UNAVAILABLE", "Проверьте связь"],
    ["ALREADY_RUNNING", "Ассистент уже запущен"],
    ["ASSISTANT_FILES", "проверить файлы"],
    [invitation, "Запуск не подтверждён"],
  ])("presents a safe launch failure message (%#)", async (reason, text) => {
    await start();
    invoke.mockRejectedValueOnce(reason).mockResolvedValueOnce(idle);
    controller.open(origin, invitation);
    await tick();
    expect(render()).toContain(text);
    expect(render()).not.toContain(reason);
    expect(JSON.stringify(view)).not.toContain(code);
    expect(vi.getTimerCount()).toBe(0);
  });
});
