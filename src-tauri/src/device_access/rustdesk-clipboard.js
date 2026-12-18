// Installed at document start in the embedded RustDesk Web V2 operator.
(() => {
  "use strict";
  if (window !== window.top ||
      !["https://rustdesk.com", "https://www.rustdesk.com"].includes(location.origin) ||
      !/^\/web(?:\/index\.html|\/)?$/.test(location.pathname)) return;

  // RustDesk probes both methods before connecting, on focus and after a
  // click. Even a click supplies user activation in WebKit. Report an empty
  // clipboard without asking macOS to read it. Leave native writes intact.
  const clipboard = navigator.clipboard;
  if (clipboard) {
    Object.defineProperties(clipboard, {
      read: { value: async () => [] },
      readText: { value: async () => "" },
    });
  }

  function keyboardEnabled(session) {
    return session?._serverPerms?.keyboardEnabled === true && session._firstFrame === true &&
      session.isNormalRemoteSession?.() === true && session.getToggleOption?.("view-only") === false;
  }

  // Flutter can move focus to its accessibility tree after RustDesk focuses
  // the input on the first frame or when the operator clicks the desktop.
  // In Map mode the client never refocuses it on the next key.
  const firstFocus = new WeakMap();
  const observed = new WeakSet();
  let pending;
  const dialogs = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const controls = 'input,textarea,select,button,a[href],[contenteditable],[role="textbox"],' +
    '[role="searchbox"],[role="combobox"],[role="menu"],[role="menuitem"],' + dialogs;

  function desktopTarget(clicked) {
    let node = document.activeElement;
    while (node) {
      if (node.isContentEditable || node.closest(controls)) return false;
      if (!node.shadowRoot?.activeElement) break;
      node = node.shadowRoot.activeElement;
    }
    if (!node || Array.from(document.querySelectorAll(dialogs)).some(el => el.getClientRects().length)) return false;
    if (node === document.body) return true;
    // A semantic node representing the desktop can itself have a button
    // role. Only a mouse event actually sent to the peer identifies it.
    if (!clicked && node.closest('[role="button"]')) return false;
    return node.matches("canvas,flutter-view,flt-glass-pane,flt-scene-host,flt-semantics,flt-semantics-host");
  }

  function restoreAfterPaint(request) {
    // Wait for the default mouse action and Flutter's next semantics update.
    // Do not cancel, replay or change the order of mouse down/up events.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (pending !== request) return;
      pending = undefined;
      const { session, generation, surface, clicked } = request;
      if ((!request.initial && !clicked) || session !== window.curConn ||
          generation !== session._closeGeneration || session._ws?._status !== "open" ||
          !keyboardEnabled(session) || document.hidden || !document.hasFocus() ||
          !surface?.isContentEditable || surface !== document.getElementById("hiddenInput") ||
          document.activeElement === surface || !desktopTarget(clicked)) return;
      surface.focus({ preventScroll: true });
    }));
  }

  // Source 1 creates and focuses its editable div on the first video frame.
  // Repair a lost initial focus once per connection, never on a timer loop.
  window.addEventListener("focusin", event => {
    const session = window.curConn;
    if (!event.isTrusted || event.target?.id !== "hiddenInput" || !keyboardEnabled(session) ||
        firstFocus.get(session) === session._closeGeneration) return;
    firstFocus.set(session, session._closeGeneration);
    if (pending) return;
    pending = { session, generation: session._closeGeneration, surface: event.target, initial: true };
    restoreAfterPaint(pending);
  }, true);

  function cancelFocus() { pending = undefined; }
  window.addEventListener("blur", cancelFocus);
  window.addEventListener("pointercancel", cancelFocus, true);
  window.addEventListener("pointerdown", event => {
    if (!event.isTrusted) return;
    cancelFocus();
    const session = window.curConn;
    if (!keyboardEnabled(session) || typeof session.inputMouse !== "function" ||
        event.composedPath().some(node => node.matches?.(controls))) return;
    if (!observed.has(session)) {
      const inputMouse = session.inputMouse;
      session.inputMouse = function (mask) {
        const result = inputMouse.apply(this, arguments);
        // V2 sends seven arguments for an actual pointer packet. Exclude
        // movement, wheel events and the client's shorter OS wake-up calls.
        if (pending?.session === this && arguments.length === 7 && (mask & 7) === 1) {
          pending.clicked = true;
        }
        return result;
      };
      observed.add(session);
    }
    pending = { session, generation: session._closeGeneration, pointerId: event.pointerId,
      surface: document.getElementById("hiddenInput") };
  }, true);
  window.addEventListener("pointerup", event => {
    if (event.isTrusted && pending && !pending.initial && pending.pointerId === event.pointerId) {
      restoreAfterPaint(pending);
    }
  }, true);

  function onDesktop(event) {
    const surface = event.target;
    return event.isTrusted && !event.defaultPrevented && document.hasFocus() &&
      surface === document.activeElement && surface?.id === "hiddenInput" && surface.isContentEditable;
  }

  // The client's document keydown handler cancels the system paste and
  // forwards V as a remote key. Keep WebKit's default action for Command+V.
  function focusForShortcut(event) {
    // VoiceOver / Flutter can move the focus again after pointerup. Only
    // retarget a real shortcut on a neutral surface of a live desktop.
    // Do this on the modifier itself if WebKit delivers a separate event.
    if (!event.isTrusted || event.defaultPrevented || event.isComposing ||
        document.hidden || !document.hasFocus() || event.target !== document.activeElement) return false;
    const session = window.curConn;
    if (!keyboardEnabled(session) || session._ws?._status !== "open" ||
        event.composedPath().some(node => node.matches?.(controls)) ||
        !desktopTarget(false)) return false;
    const surface = document.getElementById("hiddenInput");
    if (!surface?.isContentEditable) return false;
    surface.focus({ preventScroll: true });
    return document.activeElement === surface;
  }

  function allowPaste(event) {
    if (event.isComposing || event.altKey || !event.isTrusted || event.defaultPrevented) return;
    const paste = event.code === "KeyV" && event.metaKey && !event.ctrlKey && !event.shiftKey;
    const modifier = /^(Meta|Control)(Left|Right)$/.test(event.code);
    const chord = event.ctrlKey && !event.metaKey && /^Key[A-Z]$/.test(event.code);
    if (!paste && !modifier && !chord) return;
    const focused = onDesktop(event) || (event.type === "keydown" && focusForShortcut(event));
    if (paste && focused) {
      event.stopImmediatePropagation();
    }
  }
  window.addEventListener("keydown", allowPaste, true);
  window.addEventListener("keyup", allowPaste, true);

  window.addEventListener("paste", (event) => {
    if (!onDesktop(event)) return;
    // Never leave pasted content in the offscreen editable element.
    event.preventDefault();
    event.stopImmediatePropagation();

    // inputString handles held modifiers, but does not check permissions.
    // Require the known V2 session and permission flags before reading text.
    const session = window.curConn;
    if (!keyboardEnabled(session) || session._serverPerms.clipboardEnabled !== true ||
        session.getToggleOption("disable-clipboard") !== false ||
        typeof session.inputString !== "function") return;
    const data = event.clipboardData;
    if (!data || data.files?.length) return;
    const text = data.getData("text/plain");
    if (text) session.inputString(text);
  }, true);
})();
