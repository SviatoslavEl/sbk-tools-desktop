// RustDesk Web V2 reads wc-* during bootstrap. This storage belongs to the
// selected RustDesk webview, never the default browser's profile.
((profile) => {
  "use strict";
  if (window !== window.top ||
      !["https://rustdesk.com", "https://www.rustdesk.com"].includes(location.origin) ||
      !/^\/web(?:\/index\.html|\/)?$/.test(location.pathname)) return;
  try {
    localStorage.removeItem("wc-relay-server");
    localStorage.removeItem("wc-api-server");
    localStorage.setItem("wc-key", profile.key);
    localStorage.setItem("wc-custom-rendezvous-server", profile.host);
    if (localStorage.getItem("wc-custom-rendezvous-server") !== profile.host ||
        localStorage.getItem("wc-key") !== profile.key) throw new Error();
  } catch {
    // Don't silently connect via public infrastructure on a storage failure.
    window.stop();
    document.open();
    document.write('<!doctype html><meta charset="utf-8"><p role="alert">СБК не смогла настроить сервер RustDesk. Закройте это окно и проверьте настройки сервера в разделе «Мои устройства».</p>');
    document.close();
  }
})(/*SERVER_PROFILE*/);
