// RustDesk Web V2 normally owns the reconnect countdown. Its current client
// excludes "failed" errors from hasRetry. Allow one extra attempt only for
// two verified transport failures after video was flowing on this session.
(() => {
  "use strict";
  let disposed = false;
  function operator() {
    return !disposed && window === window.top && location.origin === "https://rustdesk.com" &&
      location.pathname === "/web/";
  }
  if (!operator()) return;

  const observed = new WeakSet();
  const playing = new WeakMap();
  let outage;

  function cancel() {
    outage?.button?.remove();
    outage = undefined;
  }

  function desktop(conn) {
    return conn?.isNormalRemoteSession?.() === true &&
      Number.isSafeInteger(conn._closeGeneration) &&
      conn._restartingRemoteDevice === false && !conn._continueInsecureConnection &&
      typeof window.setByName === "function";
  }

  function failedRTC(ws) {
    return ws?._opened === true && ws._closed === true &&
      ws._status instanceof Error && ws._status.message === "WebRTC connection failed";
  }

  function lostSocket(ws) {
    return ws?._status instanceof CloseEvent && ws._status.code === 1006 &&
      !ws._status.reason;
  }

  function markPlaying(conn) {
    playing.set(conn, {
      generation: conn._closeGeneration,
      transport: new WeakSet([conn._ws]),
    });
  }

  function notice(conn, type, title, text) {
    const previous = outage;
    cancel();
    const generation = conn._closeGeneration;
    const stream = playing.get(conn);
    playing.delete(conn);
    if (!operator() || !desktop(conn)) return;
    const ws = conn._ws;
    // handleVideoFrame dismisses the connecting dialog on the first frame.
    // _firstFrame alone may still be true while reconnect awaits approval.
    if (type === "" && title === "" && conn._firstFrame === false && ws?._status === "open") {
      markPlaying(conn);
      return;
    }
    if (document.hidden || type !== "error" || title !== "Connection Error" || !ws) return;

    const now = Date.now();
    const live = stream?.generation === generation &&
      stream.transport.has(ws) && conn._firstFrame === true;
    // WebKit can dispatch error before close. Only the subsequent close
    // with an explicit abnormal code is evidence of a lost relay socket.
    if (live && ws._tag === "relay" && ws._status instanceof Event && ws._status.type === "error") {
      playing.set(conn, stream);
      return;
    }
    const dropped = live && ws._tag === "relay" && lostSocket(ws) &&
      text === "Connection closed, code: 1006";
    const rtc = live && failedRTC(ws) && text === "WebRTC connection failed";
    const server = previous?.native && previous.session.has(conn) &&
      now < previous.expires && generation === previous.generation + 1 &&
      ws._tag === "rendezvous" && ws._isRendezvous === true &&
      typeof text === "string" && text.startsWith("Failed to connect to rendezvous server, wss://");
    if (!dropped && !rtc && !server) return;

    // An ordinary socket loss belongs exclusively to RustDesk. Only a
    // subsequent, explicit failure of its own retry can enable our timer.
    outage = {
      session: new WeakSet([conn]), transport: new WeakSet([ws]),
      generation, native: dropped, rtc, expires: now + 60000,
    };
  }

  function observe(conn) {
    if (observed.has(conn) || conn._firstFrame !== true || conn._ws?._status !== "open" ||
        typeof conn.msgbox !== "function") return;
    const original = conn.msgbox;
    conn.msgbox = function (type, title, text) {
      const result = original.apply(this, arguments);
      if (this === window.curConn) {
        try {
          notice(this, type, title, text);
        } catch {
          cancel();
        }
      }
      return result;
    };
    observed.add(conn);
    if (conn._closeGeneration === 0) markPlaying(conn);
  }

  function check() {
    const conn = window.curConn;
    if (!operator() || !desktop(conn)) return cancel();
    observe(conn);
    if (!outage) return;
    const now = Date.now();
    if (document.hidden || !outage.session.has(conn) || now >= outage.expires) return cancel();
    if (outage.native) return;
    const ws = conn._ws;
    if (conn._closeGeneration !== outage.generation || !outage.transport.has(ws) ||
        !(outage.rtc ? failedRTC(ws) : lostSocket(ws))) return cancel();

    if (!outage.button) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.cssText = "position:fixed;bottom:16px;left:16px;z-index:2147483647;padding:12px 16px;border:0;border-radius:8px;background:#1f3651;color:white;font:15px system-ui;cursor:pointer";
      button.addEventListener("click", cancel);
      document.body.appendChild(button);
      outage.button = button;
    }
    if (outage.button.isConnected === false) return cancel();
    if (!navigator.onLine) {
      outage.retryAt = undefined;
      outage.button.textContent = "СБК ждёт восстановления сети · Отменить";
      return;
    }
    outage.retryAt ??= now + 5000;
    const seconds = Math.ceil((outage.retryAt - now) / 1000);
    if (seconds > 0) {
      outage.button.textContent = `СБК повторит подключение через ${seconds} с · Отменить`;
      return;
    }
    cancel();
    // Same command as the Flutter reconnect button. RustDesk keeps control
    // of credentials, remote acceptance and all security prompts.
    window.setByName("reconnect", "");
  }

  function tick() {
    try {
      check();
    } catch {
      cancel();
    }
  }
  const timer = setInterval(tick, 500);
  window.addEventListener("offline", tick);
  window.addEventListener("online", tick);
  window.addEventListener("pointerdown", cancel, true);
  window.addEventListener("keydown", cancel, true);
  document.addEventListener("visibilitychange", cancel);
  window.addEventListener("pagehide", () => {
    disposed = true;
    clearInterval(timer);
    cancel();
  });
})();
