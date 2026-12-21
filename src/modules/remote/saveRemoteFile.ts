import { invoke } from "../../lib/networkDiagnostics";
import { remoteFileLimit, validRemoteFileName } from "./fileTransfer";

/** Called only when the recipient chooses to save a completed transfer. */
export async function saveRemoteFile(name: string, data: Uint8Array): Promise<string> {
  if (!validRemoteFileName(name)) throw new Error("Недопустимое имя файла для сохранения.");
  if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > remoteFileLimit) {
    throw new Error("Можно сохранить непустой файл размером до 8 МиБ.");
  }

  // Keep the IPC payload bounded. Each non-final block contains whole base64 triples.
  const block = 3 * 4096;
  const parts: string[] = [];
  for (let offset = 0; offset < data.length; offset += block) {
    parts.push(btoa(String.fromCharCode(...data.subarray(offset, offset + block))));
  }
  return invoke<string>("remote_save_document", { name, dataBase64: parts.join("") });
}
