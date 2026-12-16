import { readLegacyChatThreads, type ChatLibrary, type ChatThread, type ChatDraft, writeDraft } from "./chatModel";

const storeName = "workspaces";
let database: Promise<IDBDatabase> | undefined;

function openChatDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open("sbk-intelligence-chats", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(storeName);
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  }).catch((error) => { database = undefined; throw error; });
  return database;
}

/** Read/migrate and update under one transaction, also when two windows share a workspace. */
export async function updateChatLibrary(workspaceRoot: string, change?: (library: ChatLibrary) => ChatLibrary): Promise<ChatLibrary> {
  const db = await openChatDatabase();
  const legacyKey = `sbk-intelligence-chat-v1:${workspaceRoot}`;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, "readwrite");
    const store = transaction.objectStore(storeName);
    const read = store.get(workspaceRoot);
    let next: ChatLibrary;
    let failure: unknown;
    transaction.onabort = () => reject(failure || transaction.error || new Error("Не удалось сохранить историю чатов."));
    transaction.oncomplete = () => {
      // Remove the old copy only after the new history commits. An empty
      // library remains stored after deletion, so legacy chats cannot reappear.
      try { localStorage.removeItem(legacyKey); } catch { /* IndexedDB is authoritative. */ }
      resolve(next);
    };
    read.onsuccess = () => {
      try {
        const current: ChatLibrary = read.result || { threads: readLegacyChatThreads(localStorage.getItem(legacyKey) || "[]"), projects: [] };
        next = change ? change(current) : current;
        if (!read.result || change) store.put(next, workspaceRoot);
      } catch (reason) {
        failure = reason;
        transaction.abort();
      }
    };
  });
}

/** One ordered queue per mounted chat. Coalesce only adjacent edits of the same
 * draft. A submitted message, move or delete always runs after the last edit. */
type Change = (library: ChatLibrary) => ChatLibrary;
export function libraryQueue(
  run: (change: Change) => Promise<ChatLibrary>,
  publish: (library: ChatLibrary) => void,
  fail: (reason: unknown) => void,
) {
  type Job = { change: Change; prior?: ChatThread; isNew?: boolean; resolve?: (library: ChatLibrary) => void; reject?: (reason: unknown) => void };
  const jobs: Job[] = [];
  let writing = false;
  const drain = async () => {
    if (writing) return;
    writing = true;
    while (jobs.length) {
      const job = jobs.shift()!;
      try {
        const updated = await run(job.change);
        if (!jobs.length) publish(updated);
        job.resolve?.(updated);
      } catch (reason) {
        if (job.reject) job.reject(reason);
        else fail(reason);
      }
    }
    writing = false;
  };
  return {
    busy: () => writing,
    edit(before: ChatThread, draft: ChatDraft, isNew: boolean) {
      const pending = jobs[jobs.length - 1];
      if (pending?.prior?.id === before.id) {
        const first = pending.prior;
        pending.change = (current) => writeDraft(current, first, draft, Boolean(pending.isNew));
      } else {
        jobs.push({ prior: before, isNew, change: (current) => writeDraft(current, before, draft, isNew) });
      }
      void drain();
    },
    commit(change: Change) {
      return new Promise<ChatLibrary>((resolve, reject) => {
        jobs.push({ change, resolve, reject });
        void drain();
      });
    },
  };
}
