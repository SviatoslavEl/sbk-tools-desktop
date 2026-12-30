import { invoke } from "./networkDiagnostics";
import { trackedOperation } from "./activity";
import { beginUiListMutation, invalidateUiLists, setUiListWorkspace } from "./uiListCache";

export type ModuleId =
  | "settings"
  | "calculator"
  | "scanner"
  | "contract-experience"
  | "staff"
  | "procurement"
  | "tender-calendar"
  | "commercial-proposals";

export interface StoredRecord<T = unknown> {
  id: string;
  title: string;
  payload: T;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceInfo {
  root: string;
  portable: boolean;
  configured: boolean;
  warning?: string;
  writable: boolean;
  editor: boolean;
  editorBusy: boolean;
  editorStateMessage?: string | null;
  editorCleanupPending?: boolean;
  editorCleanupMessage?: string | null;
  accessControlled: boolean;
  accessMessage: string;
  ownerConfigured?: boolean;
  administrationNotice?: string;
  editorOwner?: {
    displayName: string;
    userName: string;
    deviceName: string;
    startedAt: string;
  };
  schemaVersion: number;
  freeSpaceBytes: number;
}

export interface StartupStatus {
  stage: string;
  stageIndex: number;
  ready: boolean;
  failed: boolean;
  needsWorkspace: boolean;
  error?: string;
}

export interface AttachmentInfo {
  relativePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
}

export interface AttachmentAudit {
  referencedFiles: number;
  storedFiles: number;
  orphanedFiles: number;
  orphanedBytes: number;
  removedFiles: number;
}

export interface BackupInfo {
  path: string;
  fileName: string;
  sizeBytes: number;
}

export interface BackupListItem extends BackupInfo {
  modifiedAt: string;
  pinned: boolean;
}
export interface BackupVerification {
  records?: Record<string, number>;
  attachments?: number;
  missingLinks?: number;
  missingByModule?: Record<string, number>;
  sha256: string;
  createdAt: string;
  modules: string[];
  files: number;
  unpackedBytes: number;
}

export interface SpreadsheetData {
  /** When supplied, non-date columns are literal text and the table gets filters. */
  dateColumns?: number[];
  sheetName?: string;
  rows: string[][];
}

export interface HistoryEntry {
  id: number;
  action: "created" | "updated" | "archived" | "restored" | "version-restored";
  createdAt: string;
  snapshot?: Record<string, unknown> | null;
}

const isTauri = () => "__TAURI_INTERNALS__" in window;
const fallbackKey = (module: ModuleId) => `sbk-tools:records:${module}`;
export const workspaceAccessInvalidatedEvent =
  "sbk-workspace-access-invalidated";

export function isWorkspaceAccessError(reason: unknown): boolean {
  const message = String(reason);
  return (
    message.includes("Блокировка общей папки потеряна") ||
    message.includes("отозвал текущий режим редактора") ||
    message.includes("Не удалось проверить управление сессией редактора") ||
    message.includes("Редактирование отключено, но освобождение сессии не подтверждено") ||
    message.includes("Общая база открыта только для просмотра") ||
    message.includes("нужны права записи на папку")
  );
}

async function invokeMutation<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const module = typeof args?.module === "string" ? args.module : undefined;
  const affectsRecords = ["upsert_record", "import_records_atomic", "update_records_atomic", "archive_record", "archive_records", "delete_record", "delete_records", "restore_history_version"].includes(command);
  const affectsContracts = ["save_payment_changes", "import_contracts_with_company_directory_atomic", "update_contracts_and_company_directory_atomic", "save_contract_with_company_directory_atomic"].includes(command)
    || (["save_draft", "clear_draft"].includes(command) && module === "contract-experience" && args?.key === "company-directory-v1");
  const affectsWorkspace = ["restore_backup", "restore_encrypted_backup"].includes(command);
  const endMutation = affectsContracts ? beginUiListMutation("contract-experience") : affectsRecords || affectsWorkspace ? beginUiListMutation(affectsWorkspace ? undefined : module) : undefined;
  try {
    const labels: Record<string, string> = { create_backup: "Резервная копия", create_encrypted_backup: "Зашифрованная копия", restore_backup: "Восстановление копии", restore_encrypted_backup: "Восстановление зашифрованной копии", upsert_record: "Сохранение карточки", save_draft: "Сохранение черновика", rotate_backups: "Ротация резервных копий" };
    return await trackedOperation(labels[command] || "Обновление рабочих данных", () => invoke<T>(command, args));
  } catch (reason) {
    if (isWorkspaceAccessError(reason))
      window.dispatchEvent(new Event(workspaceAccessInvalidatedEvent));
    throw reason;
  } finally { endMutation?.(); }
}

function checkRecordIds(records: {id: string}[], existing: {id: string}[] = []) {
  const ids = new Set(existing.map(record => record.id));
  for (const record of records) {
    if (typeof record?.id !== "string" || !record.id.trim() || ids.has(record.id)) {
      throw new Error("Пустой или повторный идентификатор записи. Проверьте список перед импортом.");
    }
    ids.add(record.id);
  }
}

function readFallback<T>(module: ModuleId): StoredRecord<T>[] {
  try {
    const rows = JSON.parse(localStorage.getItem(fallbackKey(module)) ?? "[]");
    if (!Array.isArray(rows)) throw new Error("Повреждён список записей");
    checkRecordIds(rows);
    return rows;
  } catch {
    // All reads, including the read part of a write, must fail closed.
    throw new Error("Не удалось прочитать записи в хранилище предпросмотра. Проверьте доступ и целостность данных.");
  }
}

function nextStamp(now: string, previous?: string) {
  const last = previous ? Date.parse(previous) : NaN;
  return last >= Date.parse(now) ? new Date(last + 1).toISOString() : now;
}

const directoryDraft = "company-directory-v1";
const paymentDraft = "payments-ledger-v1";

function protectedDraft(key: ModuleId, draftKey: string) {
  return key === "contract-experience" && (draftKey === directoryDraft || draftKey === paymentDraft);
}

function checkDraft(value: unknown, kind: string) {
  if (kind === directoryDraft) {
    const data = value as {companies?: {name?: string}[]};
    if (!Array.isArray(data?.companies) ||
        data.companies.some(c => typeof c?.name !== "string" || !c.name.trim())) {
      throw new Error("Повреждён справочник. Проверьте список компаний.");
    }
  } else if (kind === paymentDraft) {
    const data = value as import("../modules/payments/types").Ledger;
    if (!Number.isSafeInteger(data?.revision) || data.revision < 0 ||
        !Array.isArray(data.operations) || !Array.isArray(data.audit) ||
        data.operations.some(op => !Array.isArray(op?.allocations) ||
          op.allocations.some(item => typeof item?.contractId !== "string" || !item.contractId.trim()))) {
      throw new Error("Повреждён журнал оплат. Проверьте операции и их привязку к договорам.");
    }
    checkRecordIds(data.operations);
  }
}

function draftValue<T>(raw: string | null, kind?: string): T | null {
  if (raw === null) return null;
  try {
    const draft = JSON.parse(raw);
    if (kind) checkDraft(draft?.value, kind);
    return draft?.value ?? null;
  } catch {
    if (kind) throw new Error("Не удалось прочитать справочник или журнал оплат. Проверьте данные перед записью.");
    return null;
  }
}

function writeFallback<T>(module: ModuleId, records: StoredRecord<T>[]) {
  localStorage.setItem(fallbackKey(module), JSON.stringify(records));
  invalidateUiLists(module);
}

export async function getWorkspaceInfo(): Promise<WorkspaceInfo> {
  if (isTauri()) {
    const workspace = await invoke<WorkspaceInfo>("workspace_info");
    setUiListWorkspace(workspace);
    return workspace;
  }
  const workspace: WorkspaceInfo = {
    root: "ProductData (режим предпросмотра)",
    portable: true,
    configured: true,
    writable: true,
    editor: true,
    editorBusy: true,
    editorStateMessage: null,
    accessControlled: false,
    accessMessage: "Режим предпросмотра",
    editorOwner: { displayName: "Локальный предпросмотр", userName: "", deviceName: "", startedAt: "" },
    schemaVersion: 1,
    freeSpaceBytes: 0,
  };
  setUiListWorkspace(workspace);
  return workspace;
}

export async function getStartupStatus(): Promise<StartupStatus> {
  if (isTauri()) return invoke<StartupStatus>("startup_status");
  return {
    stage: "Готово",
    stageIndex: 4,
    ready: true,
    failed: false,
    needsWorkspace: false,
  };
}

export async function reportStartupUiVisible(): Promise<void> {
  if (isTauri()) await invoke<void>("report_startup_ui_visible");
}

export async function retryWorkspaceInitialization(): Promise<StartupStatus> {
  if (isTauri())
    return invoke<StartupStatus>("retry_workspace_initialization");
  return getStartupStatus();
}

export async function switchWorkspaceMode(editor: boolean, password: string): Promise<void> {
  if (!isTauri()) return;
  const endMutation = beginUiListMutation();
  try {
    await invoke<void>("switch_workspace_mode", { editor, password });
    // The full refresh already updates both the access monitor and lists.
    // The invalidation event is for refused writes, which block editing now.
    window.dispatchEvent(new Event("sbk-workspace-refresh"));
  } finally { endMutation(); }
}

export async function setWorkspaceAccessPassword(currentPassword: string, newPassword: string): Promise<void> {
  if (!isTauri()) return;
  await invoke<void>("set_workspace_access_password", { currentPassword, newPassword });
  window.dispatchEvent(new Event("sbk-workspace-refresh"));
}

export async function setWorkspaceLocation(
  path: string,
  reopen = false,
): Promise<string> {
  if (!isTauri())
    throw new Error("Выбор рабочей папки доступен в desktop-версии");
  return invoke<string>("set_workspace_location", { path, reopen });
}

export async function quitApplication(): Promise<void> {
  if (isTauri()) await invoke("quit_application");
}

export async function readXlsx(path: string): Promise<SpreadsheetData> {
  if (!isTauri()) throw new Error("Импорт XLSX доступен в desktop-версии");
  return invoke<SpreadsheetData>("read_xlsx", { path });
}

export async function readDocxTable(path: string): Promise<SpreadsheetData> {
  if (!isTauri()) throw new Error("Импорт DOCX доступен в desktop-версии");
  return invoke<SpreadsheetData>("read_docx_table", { path });
}

export interface ContractReportData {
  title: string;
  criteria: string;
  rows: Array<{
    legalEntity: string;
    number: string;
    date: string;
    customer: string;
    subject: string;
    amount: string;
    amountValue: number | null;
    period: string;
    disclosureStatus: string;
  }>;
}
export async function writeContractOutput(
  path: string,
  output: {kind:"csv"|"listing"} | {kind:"workbook"; data:SpreadsheetData} | {kind:"docx"|"pdf"; data:ContractReportData},
  records: StoredRecord[],
) {
  if(!isTauri()) throw Error("Экспорт доступен в настольном приложении.");
  const versions=records.map(({id,updatedAt,payload})=>({id,updatedAt,payload}));
  await invoke("write_contract_output", {path,output,versions});
}

export async function writeXlsx(
  path: string,
  data: SpreadsheetData,
): Promise<void> {
  if (!isTauri()) throw new Error("Экспорт XLSX доступен в desktop-версии");
  await invoke("write_xlsx", { path, data });
}

export async function listRecords<T>(
  module: ModuleId,
  includeArchived = false,
): Promise<StoredRecord<T>[]> {
  if (isTauri())
    return invoke<StoredRecord<T>[]>("list_records", {
      module,
      includeArchived,
    });
  return readFallback<T>(module).filter(
    (record) => includeArchived || !record.archived,
  );
}

/** A fresh readonly native snapshot; only UI consumers may cache its result. */
export async function readContractWorkspace<T, D>(): Promise<{ records: StoredRecord<T>[]; directory: D | null; ledger?:import("../modules/payments/types").Ledger }> {
  if (isTauri()) return invoke("read_contract_workspace");
  const [records, directory] = await Promise.all([
    listRecords<T>("contract-experience"),
    readDraft<D>("contract-experience", "company-directory-v1"),
  ]);
  const ledger = await readDraft<import("../modules/payments/types").Ledger>("contract-experience","payments-ledger-v1");
  return ledger ? { records, directory, ledger } : { records, directory };
}

export async function recordHistory(
  module: ModuleId,
  id: string,
): Promise<HistoryEntry[]> {
  if (!isTauri()) return [];
  return invoke<HistoryEntry[]>("record_history", { module, id });
}

export async function restoreHistoryVersion<T>(
  module: ModuleId,
  id: string,
  historyId: number,
): Promise<StoredRecord<T>> {
  if (!isTauri()) throw new Error("История версий доступна в desktop-версии");
  return invokeMutation<StoredRecord<T>>("restore_history_version", {
    module,
    id,
    historyId,
  });
}

export async function saveRecord<T>(
  module: ModuleId,
  title: string,
  payload: T,
  id?: string,
  expectedUpdatedAt?: string,
): Promise<StoredRecord<T>> {
  if (isTauri())
    return invokeMutation<StoredRecord<T>>("upsert_record", {
      module,
      id: id || null,
      title,
      payload,
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    });
  const records = readFallback<T>(module);
  if (expectedUpdatedAt && !records.some(r => r.id === id && !r.archived && r.updatedAt === expectedUpdatedAt)) throw new Error("Запись изменилась. Сравните с последней версией.");
  const now = nextStamp(new Date().toISOString(), records.find(item => item.id === id)?.updatedAt);
  const record: StoredRecord<T> = {
    id: id || crypto.randomUUID(),
    title,
    payload,
    archived: false,
    createdAt: records.find((item) => item.id === id)?.createdAt || now,
    updatedAt: now,
  };
  const index = records.findIndex((item) => item.id === record.id);
  if (index >= 0) records[index] = record;
  else records.unshift(record);
  writeFallback(module, records);
  return record;
}

export async function importRecordsAtomic<T>(
  module: ModuleId,
  records: Array<{ id: string; title: string; payload: T }>,
): Promise<number> {
  if (isTauri())
    return invokeMutation<number>("import_records_atomic", { module, records });
  const existing = readFallback<T>(module);
  checkRecordIds(records, existing);
  const now = new Date().toISOString();
  writeFallback(module, [
    ...records.map((record) => ({
      ...record,
      archived: false,
      createdAt: now,
      updatedAt: now,
    })),
    ...existing,
  ]);
  return records.length;
}

export async function updateRecordsAtomic<T>(module: ModuleId, records: RecordMutation<T>[]): Promise<number> {
  if (isTauri()) return invokeMutation<number>("update_records_atomic", { module, records });
  const existing = readFallback<T>(module);
  checkRecordIds(records);
  const updates = new Map(records.map((record) => [record.id, record]));
  const now = new Date().toISOString();
  if (records.some((record) => !existing.some((item) => item.id === record.id && !item.archived))) throw new Error("Запись для обновления не найдена");
  writeFallback(module, existing.map((record) => {
    const update = updates.get(record.id);
    return update ? { ...record, title: update.title, payload: update.payload, updatedAt: nextStamp(now, record.updatedAt) } : record;
  }));
  return records.length;
}

export interface RecordMutation<T> {
  id: string;
  title: string;
  payload: T;
}

type CompanyLinkUpdate<T> = RecordMutation<T> & { expectedUpdatedAt: string };

function applyCompanyLinks<T>(records: StoredRecord<T>[], links: CompanyLinkUpdate<T>[], now: string) {
  if (!links.length) return records;
  checkRecordIds(links);
  const changes = new Map(links.map(link => [link.id, link]));
  const updated = records.map(record => {
    const link = changes.get(record.id);
    if (!link) return record;
    if (record.archived || link.expectedUpdatedAt !== record.updatedAt)
      throw new Error("Связанный договор изменился. Обновите реестр и повторите операцию.");
    changes.delete(record.id);
    return { ...record, payload: link.payload, title: link.title, updatedAt: nextStamp(now, record.updatedAt) };
  });
  if (changes.size) throw new Error("Связанный договор не найден.");
  return updated;
}

export async function importContractsWithCompanyDirectoryAtomic<T, D>(
  records: RecordMutation<T>[],
  directory: D,
  linkUpdates: CompanyLinkUpdate<T>[] = [],
): Promise<number> {
  if (isTauri())
    return invokeMutation<number>(
      "import_contracts_with_company_directory_atomic",
      { records, directory, linkUpdates },
    );
  const recordsKey = fallbackKey("contract-experience");
  const draftKey = "sbk-tools:draft:contract-experience:company-directory-v1";
  const previousRecords = localStorage.getItem(recordsKey);
  const previousDirectory = localStorage.getItem(draftKey);
  draftValue(previousDirectory, directoryDraft);
  checkDraft(directory, directoryDraft);
  try {
    const existing = readFallback<T>("contract-experience");
    checkRecordIds(records, existing);
    const now = new Date().toISOString();
    writeFallback("contract-experience", [
      ...records.map((record) => ({
        ...record,
        archived: false,
        createdAt: now,
        updatedAt: now,
      })),
      ...applyCompanyLinks(existing, linkUpdates, now),
    ]);
    localStorage.setItem(
      draftKey,
      JSON.stringify({ value: directory, savedAt: now }),
    );
    return records.length;
  } catch (reason) {
    if (previousRecords === null) localStorage.removeItem(recordsKey);
    else localStorage.setItem(recordsKey, previousRecords);
    if (previousDirectory === null) localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, previousDirectory);
    throw reason;
  }
}

export async function updateContractsAndCompanyDirectoryAtomic<T, D>(
  records: (RecordMutation<T> & { expectedUpdatedAt?: string })[],
  directory: D,
  options: { attachmentSessionId?: string; restoreCompanyId?: string } = {},
): Promise<number> {
  if (isTauri())
    return invokeMutation<number>(
      "update_contracts_and_company_directory_atomic",
      { records, directory, ...options },
    );
  const recordsKey = fallbackKey("contract-experience");
  const draftKey = "sbk-tools:draft:contract-experience:company-directory-v1";
  const previousRecords = localStorage.getItem(recordsKey);
  const previousDirectory = localStorage.getItem(draftKey);
  draftValue(previousDirectory, directoryDraft);
  checkDraft(directory, directoryDraft);
  try {
    const existing = readFallback<T>("contract-experience");
    checkRecordIds(records);
    const byId = new Map(records.map((record) => [record.id, record]));
    if (
      records.some(
        (record) =>
          !existing.some((item) => item.id === record.id && !item.archived),
      )
    )
      throw new Error("Связанный договор не найден");
    for (const previous of existing) {
      const expected = byId.get(previous.id)?.expectedUpdatedAt;
      if (expected !== undefined && expected !== previous.updatedAt)
        throw new Error("Договор изменился после проверки. Обновите реестр и повторите импорт.");
    }
    const now = new Date().toISOString();
    writeFallback(
      "contract-experience",
      existing.map((record) => {
        const update = byId.get(record.id);
        return update
          ? {
              ...record,
              title: update.title,
              payload: update.payload,
              updatedAt: nextStamp(now, record.updatedAt),
            }
          : record;
      }),
    );
    localStorage.setItem(
      draftKey,
      JSON.stringify({ value: directory, savedAt: now }),
    );
    return records.length;
  } catch (reason) {
    if (previousRecords === null) localStorage.removeItem(recordsKey);
    else localStorage.setItem(recordsKey, previousRecords);
    if (previousDirectory === null) localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, previousDirectory);
    throw reason;
  }
}

export async function saveContractWithCompanyDirectoryAtomic<T, D>(
  title: string,
  payload: T,
  directory: D,
  id?: string,
  expectedUpdatedAt?: string,
  linkUpdates: CompanyLinkUpdate<T>[] = [],
): Promise<StoredRecord<T>> {
  if (isTauri())
    return invokeMutation<StoredRecord<T>>(
      "save_contract_with_company_directory_atomic",
      { id: id || null, title, payload, directory, linkUpdates, expectedUpdatedAt: expectedUpdatedAt??null },
    );
  const recordsKey = fallbackKey("contract-experience");
  const draftKey = "sbk-tools:draft:contract-experience:company-directory-v1";
  const previousRecords = localStorage.getItem(recordsKey);
  const previousDirectory = localStorage.getItem(draftKey);
  draftValue(previousDirectory, directoryDraft);
  checkDraft(directory, directoryDraft);
  try {
    const records = readFallback<T>("contract-experience");
    const now = new Date().toISOString();
    const recordId = id || crypto.randomUUID();
    const existing = records.find((record) => record.id === recordId);
    if(expectedUpdatedAt!==undefined&&(existing?.archived||(existing?.updatedAt??"")!==expectedUpdatedAt)) throw new Error("Карточка изменилась. Повторите сверку.");
    const saved: StoredRecord<T> = {
      id: recordId,
      title,
      payload,
      archived: false,
      createdAt: existing?.createdAt || now,
      updatedAt: nextStamp(now, existing?.updatedAt),
    };
    writeFallback("contract-experience", [
      saved,
      ...applyCompanyLinks(records.filter((record) => record.id !== recordId), linkUpdates, now),
    ]);
    localStorage.setItem(
      draftKey,
      JSON.stringify({ value: directory, savedAt: now }),
    );
    return saved;
  } catch (reason) {
    if (previousRecords === null) localStorage.removeItem(recordsKey);
    else localStorage.setItem(recordsKey, previousRecords);
    if (previousDirectory === null) localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, previousDirectory);
    throw reason;
  }
}

export async function archiveRecord(
  module: ModuleId,
  id: string,
  archived = true,
): Promise<void> {
  if (isTauri()) {
    await invokeMutation("archive_record", { module, id, archived });
    return;
  }
  await archiveRecords(module, [id], archived);
}

function checkedArchiveSelection(
  module: ModuleId,
  ids: string[],
  archived: boolean,
  expectedUpdatedAt?: string[],
) {
  if (ids.length > 50_000) throw new Error("Слишком много записей для одной операции");
  const records = readFallback(module);
  const versions = new Map(ids.map((id, index) => [id, expectedUpdatedAt?.[index]]));
  const selected = records.filter((row) => versions.has(row.id));
  if (
    versions.size !== ids.length || ids.some((id) => !id.trim()) ||
    (expectedUpdatedAt && expectedUpdatedAt.length !== ids.length) ||
    new Set(selected.map((row) => row.id)).size !== ids.length || selected.length !== ids.length ||
    selected.some((row) => row.archived !== archived || (expectedUpdatedAt && versions.get(row.id) !== row.updatedAt))
  ) throw new Error("Состав или состояние записей изменилось. Обновите архив и проверьте выбор.");
  return { records, selected, versions };
}

export async function archiveRecords(module: ModuleId, ids: string[], archived = true): Promise<number> {
  if (isTauri()) return invokeMutation<number>("archive_records", { module, ids, archived });
  if (!ids.length) return 0;
  const { records, selected } = checkedArchiveSelection(module, ids, !archived);
  const now = new Date().toISOString();
  for (const row of selected) {
    row.archived = archived;
    row.updatedAt = nextStamp(now, row.updatedAt);
  }
  writeFallback(module, records);
  return selected.length;
}

export async function deleteRecord(
  module: ModuleId,
  id: string,
  expectedUpdatedAt?: string,
): Promise<void> {
  if (isTauri()) {
    await invokeMutation("delete_record", { module, id, expectedUpdatedAt });
    return;
  }
  await deleteRecords(module, [id], expectedUpdatedAt === undefined ? undefined : [expectedUpdatedAt]);
}

function checkPaymentLinks(
  ledger: import("../modules/payments/types").Ledger,
  selected: StoredRecord[],
  ids: ReadonlyMap<string, unknown>,
) {
  const damaged = "Не удалось проверить журнал оплат. Удаление отменено.";
  const linked = "Договор связан с журналом оплат. Его можно восстановить или оставить в архиве.";
  const proofs = new Set<string>();
  const check = (op: import("../modules/payments/types").Operation) => {
    if (!op || (op.history !== undefined && !Array.isArray(op.history))) throw new Error(damaged);
    for (const version of [op, ...(op.history || [])]) {
      if (!Array.isArray(version?.allocations)) throw new Error(damaged);
      for (const part of version.allocations) {
        if (typeof part?.contractId !== "string" || !part.contractId.trim()) throw new Error(damaged);
        if (ids.has(part.contractId)) throw new Error(linked);
      }
    }
    if (op.attachmentId) proofs.add(op.attachmentId);
  };
  ledger.operations.forEach(check);
  for (const entry of ledger.audit) {
    if (!entry || (entry.prior !== undefined && !Array.isArray(entry.prior))) throw new Error(damaged);
    entry.prior?.forEach(check);
  }
  if (!proofs.size) return;
  for (const row of selected) {
    const docs = (row.payload as import("../modules/contracts/types").ContractData)?.documents;
    if (docs?.some(doc => proofs.has(doc.id))) throw new Error(linked);
  }
}

export async function deleteRecords(module: ModuleId, ids: string[], expectedUpdatedAt?: string[]): Promise<number> {
  if (isTauri()) return invokeMutation<number>("delete_records", { module, ids, expectedUpdatedAt });
  if (!ids.length) return 0;
  const { records, selected, versions } = checkedArchiveSelection(module, ids, true, expectedUpdatedAt);
  if (module === "contract-experience") {
    const raw = localStorage.getItem("sbk-tools:draft:contract-experience:payments-ledger-v1");
    if (raw !== null) {
      const ledger = draftValue<import("../modules/payments/types").Ledger>(raw, paymentDraft)!;
      checkPaymentLinks(ledger, selected, versions);
    }
  }
  writeFallback(module, records.filter((row) => !versions.has(row.id)));
  return ids.length;
}

export async function copyAttachment(
  sourcePath: string,
  module: ModuleId,
  recordId: string,
): Promise<AttachmentInfo> {
  if (!isTauri()) throw new Error("Вложения доступны в desktop-версии");
  return invokeMutation<AttachmentInfo>("copy_attachment", {
    sourcePath,
    module,
    recordId,
  });
}

export async function deleteAttachment(relativePath: string): Promise<void> {
  if (!isTauri()) throw new Error("Вложения доступны в desktop-версии");
  await invokeMutation("delete_attachment", { relativePath });
}

export async function discardStagedAttachments(
  module: ModuleId,
  recordId: string,
): Promise<void> {
  if (!isTauri()) return;
  await invokeMutation("discard_staged_attachments", { module, recordId });
}

export async function auditAttachments(
  remove = false,
): Promise<AttachmentAudit> {
  if (!isTauri())
    return {
      referencedFiles: 0,
      storedFiles: 0,
      orphanedFiles: 0,
      orphanedBytes: 0,
      removedFiles: 0,
    };
  return remove
    ? invokeMutation<AttachmentAudit>("audit_attachments", { remove })
    : invoke<AttachmentAudit>("audit_attachments", { remove });
}

export async function writeTextFile(
  path: string,
  content: string,
): Promise<void> {
  if (!isTauri()) {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = path.split(/[\\/]/).pop() || "export.csv";
    link.click();
    URL.revokeObjectURL(link.href);
    return;
  }
  await invoke("write_text_file", { path, content });
}

export async function readTextFile(path: string): Promise<string> {
  if (!isTauri()) throw new Error("Импорт по пути доступен в desktop-версии");
  return invoke<string>("read_text_file", { path, maxBytes: 20 * 1024 * 1024 });
}

export async function setBackupSessionPassword(password: string, mirror?: string): Promise<void> {
  if (!isTauri()) throw new Error("Защита доступна в установленном приложении.");
  await invokeMutation("set_backup_session_password", { password, mirror: mirror || null });
}

export async function createBackup(module?: ModuleId, automaticProtection?: "session-password" | "plain"): Promise<BackupInfo> {
  if (!isTauri()) throw new Error("Резервные копии доступны в desktop-версии");
  return invokeMutation<BackupInfo>("create_backup", {
    automaticProtection: automaticProtection ?? null,
    module: module || null,
  });
}
export async function createRegistryArchive(
  module: ModuleId,
  path: string,
  recordIds?: string[],
  attachmentPaths?: string[],
  records?: StoredRecord[],
): Promise<BackupInfo> {
  if (!isTauri())
    throw new Error("Архив со вложениями доступен в desktop-версии");
  return invoke<BackupInfo>("create_registry_archive", {
    module,
    path,
    recordIds: recordIds || null,
    attachmentPaths: attachmentPaths || null,
    ...(records ? {versions:records.map(({id,updatedAt,payload})=>({id,updatedAt,payload}))} : {}),
  });
}
export async function createEncryptedBackup(
  password: string,
  module?: ModuleId,
): Promise<BackupInfo> {
  if (!isTauri())
    throw new Error("Зашифрованные копии доступны в desktop-версии");
  return invokeMutation("create_encrypted_backup", {
    module: module || null,
    password,
  });
}
export async function verifyEncryptedBackup(
  path: string,
  password: string,
): Promise<BackupVerification> {
  if (!isTauri()) throw new Error("Проверка доступна в desktop-версии");
  return invoke("verify_encrypted_backup", { path, password });
}
export async function restoreEncryptedBackup(
  path: string,
  password: string,
): Promise<void> {
  if (!isTauri()) throw new Error("Восстановление доступно в desktop-версии");
  await invokeMutation("restore_encrypted_backup", { path, password });
}

export async function restoreBackup(path: string): Promise<void> {
  if (!isTauri()) throw new Error("Восстановление доступно в desktop-версии");
  await invokeMutation("restore_backup", { path });
}

export async function listBackups(): Promise<BackupListItem[]> {
  return isTauri() ? invoke("list_backups") : [];
}
export async function setBackupPinned(
  fileName: string,
  pinned: boolean,
): Promise<void> {
  if (!isTauri()) return;
  await invokeMutation("set_backup_pinned", { fileName, pinned });
}
export async function deleteBackup(fileName: string): Promise<void> {
  if (!isTauri()) return;
  await invokeMutation("delete_backup", { fileName });
}
export async function rotateBackups(
  keep: number,
  maxAgeDays: number,
): Promise<number> {
  if (!isTauri()) return 0;
  return invokeMutation<number>("rotate_backups", { keep, maxAgeDays });
}
export async function verifyBackup(path: string): Promise<BackupVerification> {
  if (!isTauri()) throw new Error("Проверка доступна в desktop-версии");
  return invoke("verify_backup", { path });
}

export async function saveDraft<T>(
  key: ModuleId,
  value: T,
  draftKey = "current",
): Promise<void> {
  if (isTauri()) {
    await invokeMutation("save_draft", {
      module: key,
      key: draftKey,
      payload: value,
    });
    return;
  }
  if (protectedDraft(key, draftKey)) {
    draftValue(localStorage.getItem(`sbk-tools:draft:${key}:${draftKey}`), draftKey);
    checkDraft(value, draftKey);
  }
  localStorage.setItem(
    `sbk-tools:draft:${key}:${draftKey}`,
    JSON.stringify({ value, savedAt: new Date().toISOString() }),
  );
  if (key === "contract-experience" && draftKey === "company-directory-v1") invalidateUiLists(key);
}

export async function readDraft<T>(
  key: ModuleId,
  draftKey = "current",
): Promise<T | null> {
  if (isTauri())
    return invoke<T | null>("read_draft", { module: key, key: draftKey });
  const required = protectedDraft(key, draftKey);
  try {
    return draftValue<T>(localStorage.getItem(`sbk-tools:draft:${key}:${draftKey}`), required ? draftKey : undefined);
  } catch (error) {
    if (required) throw error;
    return null;
  }
}

export async function clearDraft(
  key: ModuleId,
  draftKey = "current",
): Promise<void> {
  if (isTauri()) {
    await invokeMutation("clear_draft", { module: key, key: draftKey });
    return;
  }
  localStorage.removeItem(`sbk-tools:draft:${key}:${draftKey}`);
  if (key === "contract-experience" && draftKey === "company-directory-v1") invalidateUiLists(key);
}

export async function pruneHistory(limit: number): Promise<number> {
  if (!isTauri()) return 0;
  return invokeMutation<number>("prune_history", { limit });
}

export interface ReceiptRequest {
  firstTransfer?: boolean;
  timeZone?:string;
  root:string;
  revision:number;
  records:{id:string;expectedUpdatedAt:string;recheckedAt?:string;fields:Partial<import("../modules/contracts/types").ContractData>}[];
  operations:import("../modules/payments/types").Operation[];
  action:string; source:string; batchId?:string;
}

/** Desktop commits records, their history and the journal in one transaction. */
export async function savePaymentChanges(request:ReceiptRequest){
  if(isTauri())return invokeMutation<number>("save_payment_changes",{request});
  const module="contract-experience", key=fallbackKey(module), ledgerKey="sbk-tools:draft:contract-experience:payments-ledger-v1";
  const before=localStorage.getItem(key), old=localStorage.getItem(ledgerKey);
  const ledger=draftValue<import("../modules/payments/types").Ledger>(old,paymentDraft)??{revision:0,operations:[],audit:[]} as import("../modules/payments/types").Ledger;
  const source=readFallback<import("../modules/contracts/types").ContractData>(module);
  const byId=new Map(source.filter(s=>!s.archived).map(s=>[s.id,s]));
  const now=new Date().toISOString();
  if(ledger.revision!==request.revision)throw new Error("Журнал изменился. Обновите список.");
  for(const change of request.records){
    const row=byId.get(change.id);
    if(!row||row.updatedAt!==change.expectedUpdatedAt)throw new Error("Карточка изменилась. Обновите список.");
    row.payload={...row.payload,...change.fields};row.updatedAt=nextStamp(now, row.updatedAt);
  }
  checkRecordIds(request.operations);
  const ops=new Map(ledger.operations.map(o=>[o.id,o]));
  for(const op of request.operations)ops.set(op.id,op);
  ledger.operations=[...ops.values()];ledger.revision++;
  ledger.timeZone??=request.timeZone;
  ledger.audit.push({at:now,author:"Предпросмотр",source:request.source,action:request.action,batchId:request.batchId,ids:request.operations.map(o=>o.id)});
  checkDraft(ledger, paymentDraft);
  try{
    localStorage.setItem(ledgerKey,JSON.stringify({value:ledger,savedAt:now}));
    writeFallback(module,source);
  }catch(e){
    for(const [k,v] of [[key,before],[ledgerKey,old]] as const)if(v==null)localStorage.removeItem(k);else localStorage.setItem(k,v);
    throw e;
  }
  invalidateUiLists(module);
  return ledger.revision;
}
