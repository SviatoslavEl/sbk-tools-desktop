// MeshCentral Assistant can send the first block before the HTTP download
// headers. For a single small file use the portal's own in-session downloader.
// The operator still has to connect, get consent, and explicitly click Download.
(() => {
  "use strict";
  if (window !== window.top || location.origin !== "__SBK_ORIGIN__") return;
  const maxBytes = 64 * 1024 * 1024; // The portal assembles the entire Blob in memory.

  function download(channel, path, name, size) {
    // Assistant serializes the numeric request id with the Windows locale.
    // A decimal comma makes its JSON reply invalid. Normalize just the one
    // synchronous start message and its matching in-memory progress record.
    const send = channel.sendText;
    channel.sendText = function (message, ...args) {
      const transfer = window.gdownloadFile;
      if (message?.action === "download" && message.sub === "start" &&
          transfer && transfer.id === message.id && message.path === transfer.path &&
          encodeURIComponent(transfer.path) === path && !Number.isInteger(message.id)) {
        transfer.id = 1 + Math.floor(message.id * 2147483646);
        message = { ...message, id: transfer.id };
      }
      return send.call(this, message, ...args);
    };
    try {
      window.p13downloadfile(path, name, size);
    } finally {
      channel.sendText = send;
    }
  }

  document.addEventListener("click", event => {
    if (!event.isTrusted || event.defaultPrevented || window.xxcurrentView !== 13) return;
    const channel = window.files;
    const node = window.filesNode;
    if (node?.agent?.id !== 34 || !node._id || node._id !== window.currentNode?._id ||
        channel?.State !== 3 || channel.contype === 2 || window.xxdialogMode ||
        window.gdownloadFile || typeof window.p13downloadfile !== "function") return;

    const target = event.target;
    let selection;
    if (target?.id === "p13DownloadButton" && !target.disabled) {
      selection = document.querySelectorAll('#p13files input[name="fd"]:checked');
    } else {
      const row = target?.closest?.('#p13files .filelist[file="3"] a')?.closest(".filelist");
      if (!row) return;
      selection = row.querySelectorAll('input[name="fd"]');
    }
    if (selection.length !== 1) return;
    const folder = window.p13filetreelocation;
    const file = window.p13filetree?.dir?.[selection[0].value];
    if (!Array.isArray(folder) || !folder.length || file?.t !== 3 ||
        !Number.isSafeInteger(file.s) || file.s < 1 || file.s > maxBytes ||
        typeof file.n !== "string" || !file.n || file.n.startsWith(".") ||
        /[\\/:\x00-\x1f\x7f]/.test(file.n)) return;

    const path = encodeURIComponent(folder.join("/") + "/" + file.n);
    const name = encodeURIComponent(file.n);
    event.preventDefault();
    event.stopImmediatePropagation();
    download(channel, path, name, file.s);
  }, true);
})();
