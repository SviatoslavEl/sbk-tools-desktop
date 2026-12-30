use argon2::Argon2;
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use calamine::{Reader, open_workbook_auto};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use chrono::Utc;
use quick_xml::{Reader as XmlReader, events::Event};
use rusqlite::{Connection, DatabaseName, OptionalExtension, params};
use rust_xlsxwriter::{Format, Workbook};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
#[cfg(feature = "installed-fast-start")]
use std::ops::Deref;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use std::{collections::HashMap, io::BufRead, io::BufReader};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;
use walkdir::WalkDir;
use zeroize::Zeroizing;
use zip::write::SimpleFileOptions;

mod administration;
mod archive_store;
mod attachments;
mod backup_checks;
#[cfg(test)]
mod backup_regression_tests;
mod backup_restore;
mod chart_pdf;
mod collaboration;
mod collaboration_web;
mod company_excel;
mod contract_output;
mod contract_release;
mod contract_sources;
mod database;
mod device_access;
mod payment_excel;
mod payment_store;
mod quality_files;
#[cfg(windows)]
use device_access::mesh_assistant;
use device_access::mesh_portal;
use device_access::{enotdesk, enotdesk_operator};
mod bid_package;
#[cfg(any(windows, test))]
mod clipboard;
mod diagnostics;
mod diagnostics_commands;
mod file_sync;
mod intelligence;
mod intelligence_transport;
mod network_diagnostics;
#[cfg(test)]
mod network_transition_regression_tests;
mod proposal_working;
mod proposals;
mod publication;
mod scanner_outputs;
mod scanner_parts;
mod scanner_previews;
mod scanner_print;
mod scanner_warmup;
#[cfg(any(windows, test))]
mod window_visibility;
mod workspace;
#[cfg(test)]
mod workspace_read_regression_tests;
use attachments::AttachmentAudit;
use database::{MODULES, SCHEMA_VERSION, open_database, open_database_read_only, validated_module};
use intelligence::{
    DisabledProvider, IntelligenceProvider, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES,
    ProviderConfiguration, validate_provider_configuration,
};
use workspace::{
    EditorOwner, Workspace, open_workspace, prepare_workspace_location, validate_workspace_layout,
    workspace_pointer_path,
};

const GUI_READY_TOKEN_ENV: &str = "SBK_ONEFILE_GUI_READY_TOKEN";
// Preserve the previous ordering of synchronous IPC commands without running
// their file/database I/O on the GUI thread. Local diagnosis/status bypass this
// queue so they remain reachable even while an OS network call is waiting.
static COMMAND_DISPATCH: Mutex<()> = Mutex::new(());

fn gui_ready_marker_path_for(token: &str, temp: &Path) -> Option<PathBuf> {
    let token = Uuid::parse_str(token).ok()?;
    Some(temp.join(format!("SBKTools-ready-{}.marker", token.hyphenated())))
}

fn gui_ready_marker_path() -> Option<PathBuf> {
    let token = std::env::var(GUI_READY_TOKEN_ENV).ok()?;
    gui_ready_marker_path_for(&token, &std::env::temp_dir())
}

#[tauri::command]
fn report_startup_ui_visible(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Главное окно приложения не создано".to_string())?;
    if !window.is_visible().map_err(|error| error.to_string())? {
        return Err("Главное окно приложения ещё не показано".to_string());
    }
    if let Some(marker) = gui_ready_marker_path() {
        fs::write(marker, b"ready\n").map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Clone)]
struct AppState {
    #[cfg(feature = "installed-fast-start")]
    workspace: Arc<StartupWorkspace>,
    #[cfg(not(feature = "installed-fast-start"))]
    workspace: Arc<Workspace>,
    scanner_jobs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    scanner_outputs: Arc<scanner_outputs::ScannerOutputs>,
    maintenance: Arc<Mutex<()>>,
    workspace_observations: Arc<Mutex<WorkspaceObservationCache>>,
}

const WORKSPACE_OBSERVATION_TTL: Duration = Duration::from_secs(30);

/// Presentation-only observations. Editor ownership, authentication and write
/// admission are deliberately absent: those must always be checked freshly.
#[derive(Clone, Copy)]
struct WorkspaceObservations {
    owner_configured: bool,
    free_space_bytes: u64,
}

#[derive(Default)]
struct WorkspaceObservationCache {
    // One active root keeps memory bounded and prevents cross-workspace reuse.
    entry: Option<(PathBuf, Instant, WorkspaceObservations)>,
}

impl WorkspaceObservationCache {
    fn get_or_probe(
        &mut self,
        root: &Path,
        now: Instant,
        probe: impl FnOnce() -> WorkspaceObservations,
    ) -> WorkspaceObservations {
        if let Some((cached_root, checked_at, observations)) = &self.entry
            && cached_root == root
            && now.saturating_duration_since(*checked_at) < WORKSPACE_OBSERVATION_TTL
        {
            return *observations;
        }
        let observations = probe();
        self.entry = Some((root.to_path_buf(), now, observations));
        observations
    }

    fn invalidate(&mut self) {
        self.entry = None;
    }
}

impl AppState {
    fn active_workspace(&self) -> Result<Arc<Workspace>, String> {
        #[cfg(feature = "installed-fast-start")]
        {
            self.workspace.workspace()
        }
        #[cfg(not(feature = "installed-fast-start"))]
        {
            Ok(self.workspace.clone())
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupStatus {
    stage: String,
    stage_index: u8,
    ready: bool,
    failed: bool,
    needs_workspace: bool,
    error: Option<String>,
}

#[cfg(feature = "installed-fast-start")]
struct StartupWorkspace {
    value: OnceLock<Arc<Workspace>>,
    status: Mutex<StartupStatus>,
    initializing: AtomicBool,
}

#[cfg(feature = "installed-fast-start")]
impl StartupWorkspace {
    fn new() -> Self {
        Self {
            value: OnceLock::new(),
            status: Mutex::new(StartupStatus {
                stage: "Запускаем СБК Инструменты".to_string(),
                stage_index: 0,
                ready: false,
                failed: false,
                needs_workspace: false,
                error: None,
            }),
            initializing: AtomicBool::new(false),
        }
    }

    fn snapshot(&self) -> StartupStatus {
        self.status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_else(|_| StartupStatus {
                stage: "Не удалось прочитать состояние запуска".to_string(),
                stage_index: 0,
                ready: false,
                failed: true,
                needs_workspace: false,
                error: Some("Внутренняя ошибка состояния запуска".to_string()),
            })
    }

    fn workspace(&self) -> Result<Arc<Workspace>, String> {
        self.value.get().cloned().ok_or_else(|| {
            self.snapshot()
                .error
                .unwrap_or_else(|| "Рабочее пространство ещё загружается".to_string())
        })
    }

    fn begin(&self) -> bool {
        if self.value.get().is_some()
            || self
                .initializing
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
        {
            return false;
        }
        self.set_status("Запускаем СБК Инструменты", 0, false, false, None);
        true
    }

    fn set_stage(&self, stage: &str, stage_index: u8) {
        self.set_status(stage, stage_index, false, false, None);
    }

    fn set_status(
        &self,
        stage: &str,
        stage_index: u8,
        failed: bool,
        needs_workspace: bool,
        error: Option<String>,
    ) {
        if let Ok(mut status) = self.status.lock() {
            *status = StartupStatus {
                stage: stage.to_string(),
                stage_index,
                ready: false,
                failed,
                needs_workspace,
                error,
            };
        }
    }

    fn finish(&self, workspace: Workspace) -> Result<(), String> {
        self.value
            .set(Arc::new(workspace))
            .map_err(|_| "Рабочее пространство уже открыто".to_string())?;
        if let Ok(mut status) = self.status.lock() {
            *status = StartupStatus {
                stage: "Готово".to_string(),
                stage_index: 4,
                ready: true,
                failed: false,
                needs_workspace: false,
                error: None,
            };
        }
        self.initializing.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn fail(&self, error: String, needs_workspace: bool) {
        self.set_status(
            if needs_workspace {
                "Проверяем рабочую папку"
            } else {
                "Запуск не завершён"
            },
            1,
            true,
            needs_workspace,
            Some(error),
        );
        self.initializing.store(false, Ordering::SeqCst);
    }
}

#[cfg(feature = "installed-fast-start")]
impl Deref for StartupWorkspace {
    type Target = Workspace;

    fn deref(&self) -> &Self::Target {
        self.value
            .get()
            .expect("workspace commands are unavailable until startup completes")
            .as_ref()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceInfo {
    root: String,
    portable: bool,
    configured: bool,
    warning: Option<String>,
    writable: bool,
    editor: bool,
    access_controlled: bool,
    access_message: String,
    editor_owner: Option<EditorOwner>,
    editor_busy: bool,
    editor_state_message: Option<String>,
    editor_cleanup_pending: bool,
    editor_cleanup_message: Option<String>,
    owner_configured: bool,
    administration_notice: Option<String>,
    schema_version: i64,
    free_space_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceHealth {
    checked_at: String,
    app_version: String,
    schema_version: i64,
    root: String,
    available: bool,
    writable: bool,
    writable_basis: &'static str,
    read_latency_ms: u64,
    editor: HealthEditor,
    backup: HealthBackups,
    issues: Vec<HealthIssue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthEditor {
    busy: bool,
    owned_by_this_instance: bool,
    owner: Option<EditorOwner>,
    message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthBackup {
    file_name: String,
    path: String,
    size_bytes: u64,
    modified_at: String,
    pinned: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthBackups {
    session_ready: bool,
    mirror_enabled: bool,
    latest: Option<HealthBackup>,
    verification: HealthVerification,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthVerification {
    receipt: Option<backup_checks::Receipt>,
    last_full: Option<backup_checks::Receipt>,
    status: &'static str,
    message: String,
}

#[derive(Serialize)]
struct HealthIssue {
    code: &'static str,
    severity: &'static str,
    message: String,
}

fn workspace_health_impl(workspace: &Workspace) -> WorkspaceHealth {
    let started = Instant::now();
    let mut issues = Vec::new();
    let available =
        match fs::read_dir(&workspace.root).and_then(|mut entries| entries.next().transpose()) {
            Ok(_) => true,
            Err(error) => {
                issues.push(HealthIssue {
                    code: "root-unavailable",
                    severity: "error",
                    message: format!("Рабочая папка недоступна: {error}"),
                });
                false
            }
        };
    let read_latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    let pins = match pinned_backups(&workspace.root) {
        Ok(pins) => Some(pins),
        Err(error) => {
            issues.push(HealthIssue {
                code: "pins-invalid",
                severity: "error",
                message: error,
            });
            None
        }
    };
    let backup_rows = (|| -> Result<Vec<HealthBackup>, String> {
        let mut rows = Vec::new();
        for entry in fs::read_dir(workspace.root.join("backups")).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if !(name.ends_with(".sbkbackup") || name.ends_with(".sbkbackup.enc")) {
                continue;
            }
            let metadata = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if !metadata.is_file() {
                continue;
            }
            rows.push(HealthBackup {
                pinned: pins.as_ref().map(|pins| pins.contains(&name)),
                file_name: name,
                path: entry.path().to_string_lossy().into_owned(),
                size_bytes: metadata.len(),
                modified_at: chrono::DateTime::<Utc>::from(
                    metadata.modified().map_err(|e| e.to_string())?,
                )
                .to_rfc3339(),
            });
        }
        rows.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
        Ok(rows)
    })();
    let rows = match backup_rows {
        Ok(rows) => rows,
        Err(error) => {
            issues.push(HealthIssue {
                code: "backup-list-unavailable",
                severity: "error",
                message: format!("Не удалось прочитать список копий: {error}"),
            });
            Vec::new()
        }
    };
    let verification = backup_checks::health(&workspace.root, &rows);
    let (session_ready, mirror_enabled) = workspace
        .backup_secret
        .lock()
        .map(|guard| {
            (
                guard.is_some(),
                guard.as_ref().is_some_and(|s| s.mirror.is_some()),
            )
        })
        .unwrap_or_default();
    let latest = rows.into_iter().next();
    let editor = workspace.editor_state();
    if let Some(message) = editor.message.as_ref() {
        issues.push(HealthIssue {
            code: "editor-state-unknown",
            severity: "warning",
            message: message.clone(),
        });
    }
    WorkspaceHealth {
        checked_at: Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        schema_version: SCHEMA_VERSION,
        root: workspace.root.to_string_lossy().into_owned(),
        available,
        writable: workspace.can_write(),
        writable_basis: "last-known-os-access-not-a-write-probe",
        read_latency_ms,
        editor: HealthEditor {
            busy: editor.busy,
            owned_by_this_instance: workspace.is_editor(),
            owner: editor.presence.map(|p| p.owner),
            message: editor.message,
        },
        backup: HealthBackups {
            session_ready,
            mirror_enabled,
            latest,
            verification,
        },
        issues,
    }
}

#[tauri::command]
async fn workspace_health(state: State<'_, AppState>) -> Result<WorkspaceHealth, String> {
    let permit = network_diagnostics::enter_operation()?;
    // Deliberately no require_editor, lease cleanup, migrations or write probes.
    let workspace = state.active_workspace()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let diagnostic = diagnostics::begin(diagnostics::Operation::DirectoryScan);
        let result = workspace_health_impl(workspace.as_ref());
        diagnostic.success();
        result
    })
    .await
    .map_err(|error| format!("Проверка состояния недоступна: {error}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IntelligenceProviderStatus {
    enabled: bool,
    healthy: bool,
    capabilities: Vec<intelligence::Capability>,
    message: String,
    max_request_bytes: usize,
    max_response_bytes: usize,
}

#[tauri::command]
fn intelligence_provider_status() -> Result<IntelligenceProviderStatus, String> {
    let provider = DisabledProvider;
    Ok(IntelligenceProviderStatus {
        enabled: false,
        healthy: provider.health()?,
        capabilities: provider.capabilities()?,
        message: "AI-сервер не настроен. Все локальные функции продолжают работать.".to_string(),
        max_request_bytes: MAX_REQUEST_BYTES,
        max_response_bytes: MAX_RESPONSE_BYTES,
    })
}

#[tauri::command]
fn validate_intelligence_configuration(config: ProviderConfiguration) -> Result<(), String> {
    validate_provider_configuration(&config)
}

#[tauri::command]
fn analysis_job_list(
    state: State<'_, AppState>,
    procurement_id: String,
) -> Result<Vec<intelligence::AnalysisJobSummary>, String> {
    intelligence::list_analysis_jobs(&state.workspace.root, &procurement_id)
}

#[tauri::command]
fn analysis_job_cancel(
    state: State<'_, AppState>,
    procurement_id: String,
    job_id: String,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    intelligence::cancel_analysis_job(&state.workspace.root, &procurement_id, &job_id)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRecord {
    id: String,
    title: String,
    payload: Value,
    archived: bool,
    created_at: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportRecord {
    expected_updated_at: Option<String>,
    id: String,
    title: String,
    payload: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentInfo {
    relative_path: String,
    file_name: String,
    size_bytes: u64,
    sha256: String,
    mime_type: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupInfo {
    path: String,
    file_name: String,
    size_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupListItem {
    path: String,
    file_name: String,
    size_bytes: u64,
    modified_at: String,
    pinned: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupVerification {
    records: BTreeMap<String, u64>,
    attachments: usize,
    missing_links: usize,
    #[serde(default)]
    missing_by_module: BTreeMap<String, usize>,
    sha256: String,
    created_at: String,
    modules: Vec<String>,
    files: usize,
    unpacked_bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupFileMeta {
    size_bytes: u64,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest {
    product: String,
    backup_format_version: u32,
    schema_version: i64,
    created_at: String,
    modules: Vec<String>,
    files: BTreeMap<String, BackupFileMeta>,
}

#[derive(Clone, Copy)]
struct BackupLimits {
    archive_bytes: u64,
    unpacked_bytes: u64,
    file_bytes: u64,
    manifest_bytes: u64,
    entries: usize,
    compression_ratio: u64,
}

const BACKUP_LIMITS: BackupLimits = BackupLimits {
    archive_bytes: 2 * 1024 * 1024 * 1024,
    unpacked_bytes: 2 * 1024 * 1024 * 1024,
    file_bytes: 1024 * 1024 * 1024,
    manifest_bytes: 1024 * 1024,
    entries: 10_000,
    compression_ratio: 250,
};

impl BackupLimits {
    fn entries(self, count: usize) -> Result<(), String> {
        if count > self.entries {
            Err("В резервной копии слишком много файлов. Создайте отдельные копии разделов.".into())
        } else {
            Ok(())
        }
    }
    fn add_file(self, total: &mut u64, size: u64, compressed: Option<u64>) -> Result<(), String> {
        *total = total
            .checked_add(size)
            .ok_or("Некорректный размер резервной копии")?;
        if *total > self.unpacked_bytes || size > self.file_bytes {
            return Err("Размер данных превышает предел восстанавливаемой копии (2 ГБ всего, 1 ГБ на файл). Создайте отдельные копии разделов.".into());
        }
        if compressed
            .is_some_and(|compressed| size > compressed.saturating_mul(self.compression_ratio))
        {
            return Err("Резервная копия имеет небезопасно высокий коэффициент сжатия".into());
        }
        Ok(())
    }
}

// This same gate runs before publishing a new backup, before verification and
// before restoration. A green verification therefore cannot skip a restore-only
// budget. The archive is not extracted by this metadata-only preflight.
fn validate_backup_container(path: &Path) -> Result<(), String> {
    validate_backup_container_with_limits(path, BACKUP_LIMITS)
}

fn validate_backup_container_with_limits(path: &Path, limits: BackupLimits) -> Result<(), String> {
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size == 0 || size > limits.archive_bytes {
        return Err("Размер резервной копии превышает безопасный предел".into());
    }
    let mut archive = zip::ZipArchive::new(File::open(path).map_err(|e| e.to_string())?)
        .map_err(|_| "Файл не является резервной копией СБК")?;
    limits.entries(archive.len())?;
    let manifest: BackupManifest = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|_| "В резервной копии нет manifest.json")?;
        if entry.size() > limits.manifest_bytes {
            return Err("Manifest превышает безопасный предел".into());
        }
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes).map_err(|_| "Manifest повреждён")?
    };
    if manifest.product != "sbk-tools-desktop"
        || manifest.backup_format_version != 2
        || manifest.schema_version > SCHEMA_VERSION
    {
        return Err("Версия или тип резервной копии несовместимы".into());
    }
    let modules: HashSet<String> = manifest.modules.iter().cloned().collect();
    if modules.is_empty()
        || modules.len() != manifest.modules.len()
        || modules.iter().any(|name| validated_module(name).is_err())
    {
        return Err("Manifest содержит неизвестные, пустые или повторяющиеся разделы".into());
    }
    let mut total = 0;
    let mut found = HashSet::new();
    let mut manifests = 0;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|e| e.to_string())?;
        if entry.name() == "manifest.json" {
            manifests += 1;
            continue;
        }
        if entry.is_dir() {
            continue;
        }
        let relative = entry.enclosed_name().ok_or("Опасный путь внутри архива")?;
        if !valid_archive_path(&relative, &modules) {
            return Err("Недопустимый путь внутри резервной копии".into());
        }
        let name = relative.to_string_lossy().replace('\\', "/");
        if !found.insert(name.clone()) {
            return Err("Повторяющийся путь внутри резервной копии".into());
        }
        limits.add_file(&mut total, entry.size(), Some(entry.compressed_size()))?;
        let expected = manifest
            .files
            .get(&name)
            .ok_or_else(|| format!("Файл {name} не объявлен в manifest"))?;
        if entry.size() != expected.size_bytes {
            return Err(format!("Размер файла {name} не совпадает"));
        }
    }
    if manifests != 1 || found.len() != manifest.files.len() {
        return Err("Состав резервной копии не совпадает с manifest".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeFileMeta {
    size_bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    schema_version: u32,
    worker: RuntimeFileMeta,
    resources: BTreeMap<String, RuntimeFileMeta>,
}

const TRUSTED_RUNTIME_MANIFEST: &str =
    include_str!(concat!(env!("OUT_DIR"), "/trusted-runtime-manifest.json"));
struct VerifiedRuntime {
    worker: PathBuf,
    runtime: PathBuf,
    program: PathBuf,
}
static RUNTIME_VERIFICATION: OnceLock<Result<VerifiedRuntime, String>> = OnceLock::new();

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpreadsheetData {
    sheet_name: Option<String>,
    // None preserves the existing numeric detection for legacy exports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    date_columns: Option<Vec<usize>>,
    rows: Vec<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContractReportRow {
    legal_entity: String,
    number: String,
    date: String,
    customer: String,
    subject: String,
    amount: String,
    period: String,
    disclosure_status: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContractReportData {
    title: String,
    criteria: String,
    rows: Vec<ContractReportRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryEntry {
    id: i64,
    action: String,
    created_at: String,
    snapshot: Option<Value>,
}

fn parse_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredRecord> {
    let payload: String = row.get(2)?;
    Ok(StoredRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
        archived: row.get::<_, i64>(3)? != 0,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

#[cfg(feature = "installed-fast-start")]
fn initialize_workspace_in_background(startup: Arc<StartupWorkspace>) {
    if !startup.begin() {
        return;
    }
    thread::spawn(move || {
        let diagnostic = diagnostics::begin(diagnostics::Operation::Startup);
        startup.set_stage("Проверяем рабочую папку", 1);
        let workspace = match open_workspace() {
            Ok(workspace) => workspace,
            Err(error) => {
                diagnostic.failure(diagnostics::ErrorCategory::from_message(&error));
                startup.fail(error, false);
                return;
            }
        };
        if !workspace.configured {
            let message = workspace.warning.clone().unwrap_or_else(|| {
                "Выберите постоянную рабочую папку для баз, документов и резервных копий."
                    .to_string()
            });
            drop(workspace);
            diagnostic.failure(diagnostics::ErrorCategory::NotFound);
            startup.fail(message, true);
            return;
        }

        startup.set_stage("Открываем базы данных", 2);
        for module in MODULES {
            if workspace.recovery_view {
                break;
            }
            let result = if workspace.is_editor() {
                initialize_module(&workspace.root, module)
            } else {
                open_workspace_database_read_only(&workspace, module).map(|_| ())
            };
            if let Err(error) = result {
                diagnostic.failure(diagnostics::ErrorCategory::from_message(&error));
                startup.fail(
                    format!("Не удалось открыть раздел «{module}»: {error}"),
                    false,
                );
                return;
            }
        }

        startup.set_stage("Готовим модули", 3);
        if workspace.is_editor()
            && let Err(error) = intelligence::recover_interrupted_jobs(&workspace.root)
        {
            diagnostic.failure(diagnostics::ErrorCategory::from_message(&error));
            startup.fail(
                format!("Не удалось восстановить очередь обработки: {error}"),
                false,
            );
            return;
        }
        let result = startup.finish(workspace);
        diagnostic.result(&result);
        if let Err(error) = result {
            startup.fail(error, false);
        }
    });
}

#[tauri::command]
fn startup_status(state: State<'_, AppState>) -> StartupStatus {
    #[cfg(feature = "installed-fast-start")]
    {
        state.workspace.snapshot()
    }
    #[cfg(not(feature = "installed-fast-start"))]
    {
        let _ = state;
        StartupStatus {
            stage: "Готово".to_string(),
            stage_index: 4,
            ready: true,
            failed: false,
            needs_workspace: false,
            error: None,
        }
    }
}

#[tauri::command]
fn retry_workspace_initialization(state: State<'_, AppState>) -> StartupStatus {
    #[cfg(feature = "installed-fast-start")]
    {
        initialize_workspace_in_background(state.workspace.clone());
        state.workspace.snapshot()
    }
    #[cfg(not(feature = "installed-fast-start"))]
    {
        startup_status(state)
    }
}

#[tauri::command]
fn network_access_status() -> network_diagnostics::NetworkStatus {
    network_diagnostics::gate().status()
}

fn emit_network_status(app: &AppHandle) {
    let _ = app.emit_to(
        "main",
        "network-access-changed",
        network_diagnostics::gate().status(),
    );
}

fn authorize_network_disconnect(
    workspace: &Workspace,
    gate: &network_diagnostics::NetworkGate,
    password: &str,
) -> Result<(), String> {
    administration::authenticate(&workspace.root, password)?;
    gate.start_disconnect()
}

fn finish_network_disconnect(
    workspace: &Workspace,
    gate: &network_diagnostics::NetworkGate,
    maintenance: &Mutex<()>,
    timeout: Duration,
) -> Result<(), String> {
    gate.wait_for_idle(timeout)?;
    let _maintenance = maintenance.lock().map_err(|_| "Хранилище недоступно")?;
    // No admitted operation remains. Release only the lease owned by this
    // process; a failed/uncertain release must never be presented as offline.
    workspace.release_editor_on_exit()?;
    if workspace.is_editor() || workspace.editor_cleanup_pending() {
        return Err("Освобождение собственной сессии не подтверждено".into());
    }
    Ok(())
}

#[tauri::command]
fn disconnect_workspace_network(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
) -> Result<network_diagnostics::NetworkStatus, String> {
    diagnostics::measure(diagnostics::Operation::NetworkDisconnect, || {
        disconnect_workspace_network_inner(app, state, password)
    })
}

fn disconnect_workspace_network_inner(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
) -> Result<network_diagnostics::NetworkStatus, String> {
    let password = Zeroizing::new(password);
    let gate = network_diagnostics::gate();
    let _transition = gate
        .transition
        .try_lock()
        .map_err(|_| "Изменение подключения уже выполняется")?;
    if gate.disconnected() {
        return Ok(gate.status());
    }
    let workspace = state.active_workspace()?;
    {
        let _maintenance = state
            .maintenance
            .lock()
            .map_err(|_| "Хранилище недоступно")?;
        // This is the existing, per-workspace owner credential. No cached UI
        // unlock, fixed password, alternate verifier, or editor-password bypass.
        authorize_network_disconnect(&workspace, gate, &password)?;
    }
    emit_network_status(&app);
    let portal_closed = mesh_portal::close(&app)
        .and(enotdesk_operator::close(&app))
        .and(enotdesk::stop_help(&app));
    #[cfg(windows)]
    let portal_closed = portal_closed.and(mesh_assistant::stop(&app));
    scanner_warmup::stop();
    if let Ok(jobs) = state.scanner_jobs.lock() {
        for cancellation in jobs.values() {
            cancellation.store(true, Ordering::SeqCst);
        }
    }
    let result = finish_network_disconnect(
        &workspace,
        gate,
        &state.maintenance,
        Duration::from_secs(30),
    )
    .and(portal_closed);
    gate.finish_disconnect(&result);
    emit_network_status(&app);
    result?;
    Ok(gate.status())
}

fn reconnect_workspace_read_only(workspace: &Workspace) -> Result<(), String> {
    // Never call acquire_editor/open_workspace here, even when the ordinary
    // workspace password is absent. Reconnection always starts in view mode.
    workspace.release_editor_on_exit()?;
    if workspace.recheck_before_open()? {
        return Ok(());
    }
    validate_workspace_layout(&workspace.root)?;
    workspace.refresh_access_control_read_only()?;
    for module in MODULES {
        let _ = open_workspace_database_read_only(workspace, module)?;
    }
    if workspace.is_editor() || workspace.editor_cleanup_pending() {
        return Err("Для подключения сначала завершите освобождение собственной сессии".into());
    }
    Ok(())
}

#[tauri::command]
fn reconnect_workspace_network(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<network_diagnostics::NetworkStatus, String> {
    diagnostics::measure(diagnostics::Operation::NetworkReconnect, || {
        reconnect_workspace_network_inner(app, state)
    })
}

fn reconnect_workspace_network_inner(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<network_diagnostics::NetworkStatus, String> {
    let gate = network_diagnostics::gate();
    let _transition = gate
        .transition
        .try_lock()
        .map_err(|_| "Изменение подключения уже выполняется")?;
    if gate.connected() {
        return Ok(gate.status());
    }
    let workspace = state.active_workspace()?;
    gate.start_reconnect()?;
    emit_network_status(&app);
    let result = (|| {
        gate.wait_for_idle(Duration::from_secs(30))?;
        let _maintenance = state
            .maintenance
            .lock()
            .map_err(|_| "Хранилище недоступно")?;
        state
            .workspace_observations
            .lock()
            .map_err(|_| "Состояние рабочей папки недоступно")?
            .invalidate();
        reconnect_workspace_read_only(&workspace)
    })();
    gate.finish_reconnect(&result);
    emit_network_status(&app);
    result?;
    Ok(gate.status())
}

#[tauri::command]
fn workspace_info(state: State<'_, AppState>) -> Result<WorkspaceInfo, String> {
    diagnostics::measure(diagnostics::Operation::WorkspaceStatus, || {
        workspace_info_inner(&state)
    })
}

fn workspace_info_inner(state: &AppState) -> Result<WorkspaceInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    if workspace.is_editor() {
        let _ = workspace.require_editor();
    } else {
        let _ = workspace.retry_pending_editor_release();
        let _ = workspace.refresh_after_restore();
    }
    let editor = workspace.is_editor();
    let editor_state = workspace.editor_state();
    let access_message = workspace.access_message_for(&editor_state);
    let observations = state
        .workspace_observations
        .lock()
        .map_err(|_| "Состояние рабочей папки недоступно")?
        .get_or_probe(&workspace.root, Instant::now(), || WorkspaceObservations {
            // On failure do not reuse an earlier "not configured" result.
            // These fields inform the UI only; owner setup/auth checks the DB.
            owner_configured: administration::configured(&workspace.root).unwrap_or(true),
            free_space_bytes: diagnostics::measure(diagnostics::Operation::FreeSpaceProbe, || {
                fs2::available_space(&workspace.root).map_err(|error| error.to_string())
            })
            .unwrap_or(0),
        });
    Ok(WorkspaceInfo {
        root: workspace.root.to_string_lossy().into_owned(),
        portable: workspace.portable,
        configured: workspace.configured,
        warning: workspace
            .recovery_notice()
            .or_else(|| workspace.warning.clone()),
        writable: workspace.can_write(),
        editor,
        access_controlled: workspace.access_controlled(),
        access_message,
        editor_owner: editor_state.presence.map(|presence| presence.owner),
        editor_busy: editor_state.busy,
        editor_state_message: editor_state.message,
        editor_cleanup_pending: workspace.editor_cleanup_pending(),
        editor_cleanup_message: workspace.editor_cleanup_message(),
        owner_configured: observations.owner_configured,
        administration_notice: workspace.admin_notice(),
        schema_version: SCHEMA_VERSION,
        free_space_bytes: observations.free_space_bytes,
    })
}

#[tauri::command]
fn switch_workspace_mode(
    state: State<'_, AppState>,
    editor: bool,
    password: String,
) -> Result<(), String> {
    let password = Zeroizing::new(password);
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    switch_workspace_mode_inner(&workspace, editor, &password)
}

fn switch_workspace_mode_inner(
    workspace: &Workspace,
    editor: bool,
    password: &str,
) -> Result<(), String> {
    if !editor {
        return workspace.release_editor_with_password(password);
    }
    let already_editor = workspace.is_editor();
    workspace.acquire_editor_with_password(password)?;
    // Older shares may lack the proposals database. Prepare it only under
    // the editor guard. If opening it fails, do not strand a new lease.
    let result = workspace
        .require_editor()
        .and_then(|()| initialize_module(&workspace.root, "commercial-proposals"))
        .map(|()| workspace.remember_proposals());
    if let Err(error) = &result
        && !already_editor
        && workspace.is_editor()
        && let Err(cleanup) = workspace.release_editor_on_exit()
    {
        return Err(format!("{error}. {cleanup}"));
    }
    result
}

#[tauri::command]
fn set_workspace_access_password(
    state: State<'_, AppState>,
    current_password: String,
    new_password: String,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state
        .active_workspace()?
        .set_access_password(&current_password, &new_password)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnerInfo {
    editor: Option<workspace::EditorPresence>,
    editor_busy: bool,
    editor_state_message: Option<String>,
    events: Vec<administration::AdminEvent>,
}

#[tauri::command]
fn setup_workspace_owner(
    state: State<'_, AppState>,
    password: String,
    workspace_password: String,
    confirmation: String,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    if confirmation != "НАЗНАЧИТЬ ВЛАДЕЛЬЦА" {
        return Err("Подтвердите первичную настройку владельца".into());
    }
    workspace.require_editor()?;
    // Recheck the ordinary workspace credential before claiming ownership.
    workspace.acquire_editor_with_password(&Zeroizing::new(workspace_password))?;
    administration::setup(
        &workspace.root,
        &Zeroizing::new(password),
        &workspace.actor_name(),
    )?;
    state
        .workspace_observations
        .lock()
        .map_err(|_| "Состояние рабочей папки недоступно")?
        .invalidate();
    Ok(())
}

#[tauri::command]
fn workspace_owner_info(state: State<'_, AppState>, password: String) -> Result<OwnerInfo, String> {
    diagnostics::measure(diagnostics::Operation::WorkspaceAccess, || {
        workspace_owner_info_inner(state, password)
    })
}

fn workspace_owner_info_inner(
    state: State<'_, AppState>,
    password: String,
) -> Result<OwnerInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    administration::authenticate(&workspace.root, &Zeroizing::new(password))?;
    if workspace.is_editor() {
        let _ = workspace.require_editor();
    } else {
        let _ = workspace.retry_pending_editor_release();
    }
    let editor_state = workspace.editor_state();
    Ok(OwnerInfo {
        editor: editor_state.presence,
        editor_busy: editor_state.busy,
        editor_state_message: editor_state.message,
        events: administration::events(&workspace.root)?,
    })
}

#[tauri::command]
fn request_editor_release(
    state: State<'_, AppState>,
    password: Option<String>,
    target_token: String,
    reason: String,
    revoke: bool,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    if !workspace.can_write() {
        return Err("Нет прав записи в сетевую папку".into());
    }
    if revoke {
        administration::authenticate(
            &workspace.root,
            &Zeroizing::new(password.unwrap_or_default()),
        )?;
    }
    let editor_state = workspace.editor_state();
    let target = editor_state.presence.ok_or_else(|| {
        if editor_state.busy {
            "Сессия занята, но её владелец не определён. Нельзя отправить запрос без точного адресата.".to_string()
        } else {
            "Редактор уже освободил базу".to_string()
        }
    })?;
    // Ordinary requests do not need an exposed session token; revocations must
    // refer to exactly the editor whose identity the owner confirmed in the UI.
    if revoke && target.token != target_token {
        return Err("Текущий редактор изменился. Обновите список и подтвердите заново.".into());
    }
    administration::record_request(
        &workspace.root,
        &workspace.actor_name(),
        &target.token,
        &reason,
        revoke,
    )
}

#[tauri::command]
fn recover_workspace_editor_session(
    state: State<'_, AppState>,
    password: String,
    target_token: String,
    reason: String,
    confirmation: String,
    confirmed_all_editors_closed: bool,
) -> Result<workspace::EditorRecoveryResult, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище недоступно".to_string())?;
    let workspace = state.active_workspace()?;
    if !workspace.can_write() {
        return Err("Нет прав записи в общую папку".into());
    }
    // Authentication is inside the testable backend boundary, not UI state.
    workspace::recover_workspace_editor_session(
        &workspace.root,
        &Zeroizing::new(password),
        &target_token,
        &reason,
        &confirmation,
        confirmed_all_editors_closed,
    )
}

#[tauri::command]
fn set_workspace_location(
    state: State<'_, AppState>,
    path: String,
    reopen: Option<bool>,
) -> Result<String, String> {
    let selected = PathBuf::from(path.trim());
    if selected.as_os_str().is_empty() {
        return Err("Выберите папку".to_string());
    }
    let root = configure_workspace_location(&selected, &workspace_pointer_path()?)?;
    #[cfg(feature = "installed-fast-start")]
    if reopen.unwrap_or(false) && state.workspace.value.get().is_none() {
        initialize_workspace_in_background(state.workspace.clone());
    }
    #[cfg(not(feature = "installed-fast-start"))]
    let _ = (state, reopen);
    Ok(root)
}

// SQLite can report integrity_check=ok for a valid database containing only
// part of the application schema. Preflight the fields used for records,
// history and (since v2) drafts without creating tables or migrating anything.
fn validate_restore_schema(
    connection: &Connection,
    module: &str,
    version: i64,
) -> Result<(), String> {
    if !(1..=SCHEMA_VERSION).contains(&version) {
        return Err(format!("Версия базы раздела {module} несовместима"));
    }
    for (since, sql) in [
        (
            1,
            "SELECT id,title,payload,archived,created_at,updated_at FROM records LIMIT 0",
        ),
        (
            1,
            "SELECT id,record_id,action,snapshot,created_at FROM history LIMIT 0",
        ),
        (2, "SELECT key,payload,updated_at FROM drafts LIMIT 0"),
    ] {
        if version >= since {
            connection.prepare(sql).map_err(|e| {
                format!("Не удалось подтвердить структуру базы раздела {module}: {e}")
            })?;
        }
    }
    Ok(())
}

fn validate_existing_databases(root: &Path, recovery: Option<&Workspace>) -> Result<(), String> {
    for module in MODULES {
        let Some(connection) = open_optional_database_read_only(root, module)? else {
            if recovery.is_some_and(|workspace| !workspace.permits_legacy_layout()) {
                return Err("После восстановления не найдена база КП. Проверьте комплект данных и страховочную копию. Запись отключена.".into());
            }
            continue;
        };
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if let Some(workspace) = recovery {
            validate_restore_schema(&connection, module, version)?;
            if module == "commercial-proposals" {
                workspace.remember_proposals();
            }
        }
        if version > SCHEMA_VERSION {
            return Err(format!(
                "База раздела {module} создана более новой версией приложения"
            ));
        }
        let integrity: String = connection
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if integrity != "ok" {
            return Err(format!("База раздела {module} повреждена: {integrity}"));
        }
    }
    Ok(())
}

fn configure_workspace_location(selected: &Path, pointer: &Path) -> Result<String, String> {
    let root = if selected
        .file_name()
        .is_some_and(|name| name == "ProductData")
    {
        selected.to_path_buf()
    } else {
        selected.join("ProductData")
    };
    let existing = validate_workspace_layout(&root).is_ok();
    let _provisional_lease = prepare_workspace_location(&root)?;
    if !existing {
        for module in MODULES {
            initialize_module(&root, module)?;
        }
    } else {
        validate_existing_databases(&root, None)?;
    }
    if let Some(parent) = pointer.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(pointer, root.to_string_lossy().as_bytes()).map_err(|error| error.to_string())?;
    Ok(root.to_string_lossy().into_owned())
}

#[tauri::command]
fn quit_application(app: AppHandle) {
    app.exit(0);
}

fn authorized_document_path(workspace_root: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = workspace_root
        .canonicalize()
        .map_err(|_| "Рабочая папка недоступна")?;
    let attachments = root
        .join("attachments")
        .canonicalize()
        .map_err(|_| "Папка вложений недоступна")?;
    let path = path.canonicalize().map_err(|_| "Документ недоступен")?;
    if !attachments.starts_with(&root) || !path.starts_with(&attachments) || !path.is_file() {
        return Err(
            "Разрешено открывать только документы из вложений текущей рабочей папки".into(),
        );
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(
        extension.as_str(),
        "pdf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "csv"
            | "txt"
            | "rtf"
            | "odt"
            | "ods"
            | "ppt"
            | "pptx"
            | "png"
            | "jpg"
            | "jpeg"
            | "tif"
            | "tiff"
            | "bmp"
            | "webp"
            | "zip"
    ) {
        return Err("Этот тип вложения нельзя открывать из приложения. Исполняемые файлы, ярлыки и сценарии запрещены.".into());
    }
    Ok(path)
}

#[tauri::command]
fn open_document_path(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    let _permit = network_diagnostics::enter_operation()?;
    let workspace = state.active_workspace()?;
    let path = authorized_document_path(&workspace.root, Path::new(&path))?;
    app.opener()
        .open_path(scanner_outputs::shell_path(&path)?, None::<&str>)
        .map_err(|_| "Не удалось открыть документ в системном приложении".to_string())
}

#[tauri::command]
fn read_xlsx(path: String) -> Result<SpreadsheetData, String> {
    let mut workbook = open_workbook_auto(&path)
        .map_err(|error| format!("Не удалось открыть Excel-файл: {error}"))?;
    let sheet_names = workbook.sheet_names().to_vec();
    let mut selected: Option<(String, Vec<Vec<String>>, usize)> = None;
    for sheet_name in sheet_names {
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|error| format!("Не удалось прочитать лист {sheet_name}: {error}"))?;
        let rows: Vec<Vec<String>> = range
            .rows()
            .map(|row| row.iter().map(|cell| cell.to_string()).collect())
            .collect();
        if rows.is_empty() {
            continue;
        }
        let header_index = rows
            .iter()
            .take(12)
            .position(|row| {
                let normalized: Vec<String> =
                    row.iter().map(|cell| cell.trim().to_lowercase()).collect();
                normalized.iter().any(|cell| cell == "фио")
                    || (normalized.iter().any(|cell| cell == "номер")
                        && normalized.iter().any(|cell| cell == "заказчик"))
            })
            .unwrap_or(0);
        let score = if rows[header_index]
            .iter()
            .any(|cell| cell.trim().eq_ignore_ascii_case("фио"))
        {
            3
        } else if sheet_name.eq_ignore_ascii_case("реестр") {
            2
        } else {
            1
        };
        if selected
            .as_ref()
            .is_none_or(|(_, _, current)| score > *current)
        {
            selected = Some((
                sheet_name,
                rows.into_iter().skip(header_index).collect(),
                score,
            ));
        }
    }
    let (sheet_name, rows, _) =
        selected.ok_or_else(|| "В книге нет заполненных листов".to_string())?;
    Ok(SpreadsheetData {
        date_columns: None,
        sheet_name: Some(sheet_name),
        rows,
    })
}

#[tauri::command]
fn read_docx_table(path: String) -> Result<SpreadsheetData, String> {
    let file = File::open(&path).map_err(|error| format!("Не удалось открыть DOCX: {error}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("DOCX повреждён: {error}"))?;
    let mut document = archive
        .by_name("word/document.xml")
        .map_err(|_| "В DOCX отсутствует основная часть документа".to_string())?;
    let mut xml = String::new();
    document
        .read_to_string(&mut xml)
        .map_err(|error| format!("Не удалось прочитать DOCX: {error}"))?;
    let mut reader = XmlReader::from_str(&xml);
    reader.config_mut().trim_text(false);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_table = false;
    let mut table_depth = 0_usize;
    let mut in_cell = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => match event.local_name().as_ref() {
                b"tbl" => {
                    table_depth += 1;
                    if table_depth == 1 {
                        in_table = true;
                    }
                }
                b"tr" if in_table && table_depth == 1 => row = Vec::new(),
                b"tc" if in_table && table_depth == 1 => {
                    cell.clear();
                    in_cell = true;
                }
                b"p" if in_cell && !cell.is_empty() && !cell.ends_with('\n') => cell.push('\n'),
                b"tab" if in_cell => cell.push('\t'),
                b"br" if in_cell => cell.push('\n'),
                _ => {}
            },
            Ok(Event::Empty(event)) => match event.local_name().as_ref() {
                b"tab" if in_cell => cell.push('\t'),
                b"br" if in_cell => cell.push('\n'),
                _ => {}
            },
            Ok(Event::Text(text)) if in_cell => {
                let decoded = reader
                    .decoder()
                    .decode(text.as_ref())
                    .map_err(|error| error.to_string())?;
                cell.push_str(
                    &quick_xml::escape::unescape(&decoded).map_err(|error| error.to_string())?,
                );
            }
            Ok(Event::End(event)) => match event.local_name().as_ref() {
                b"tc" if in_table && table_depth == 1 => {
                    row.push(cell.trim().to_string());
                    in_cell = false;
                }
                b"tr" if in_table && table_depth == 1 => {
                    if row.iter().any(|value| !value.is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    }
                }
                b"tbl" => {
                    if table_depth == 1 {
                        break;
                    }
                    table_depth = table_depth.saturating_sub(1);
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(error) => return Err(format!("Не удалось разобрать таблицу DOCX: {error}")),
            _ => {}
        }
    }
    if rows.len() < 2 {
        return Err("В DOCX не найдена таблица с данными".to_string());
    }
    Ok(SpreadsheetData {
        date_columns: None,
        sheet_name: Some("Таблица DOCX".to_string()),
        rows,
    })
}

#[tauri::command]
fn write_xlsx(path: String, data: SpreadsheetData) -> Result<(), String> {
    let mut workbook = Workbook::new();
    let worksheet = workbook.add_worksheet();
    if let Some(name) = data.sheet_name.as_deref() {
        worksheet
            .set_name(name)
            .map_err(|error| error.to_string())?;
    }
    let header = Format::new()
        .set_bold()
        .set_font_color("#FFFFFF")
        .set_background_color("#1F6D3B")
        .set_text_wrap();
    let body = Format::new().set_text_wrap();
    let date_format = Format::new().set_num_format("dd.mm.yyyy");
    let numeric_columns: HashSet<usize> = data
        .rows
        .first()
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, value)| {
            let normalized = value.to_lowercase();
            (normalized.contains("сумма")
                || normalized.contains("стоимость")
                || normalized.contains("оплачено")
                || normalized.contains("ставка")
                || normalized.contains("стаж"))
            .then_some(index)
        })
        .collect();
    for (row_index, row) in data.rows.iter().enumerate() {
        for (column_index, value) in row.iter().enumerate() {
            let row_number =
                u32::try_from(row_index).map_err(|_| "Слишком много строк".to_string())?;
            let column_number =
                u16::try_from(column_index).map_err(|_| "Слишком много колонок".to_string())?;
            if row_index == 0 {
                worksheet
                    .write_string_with_format(row_number, column_number, value, &header)
                    .map_err(|error| error.to_string())?;
            } else if let Some(date_columns) = &data.date_columns {
                if value.is_empty() {
                    continue;
                }
                if date_columns.contains(&column_index) {
                    let parsed = rust_xlsxwriter::ExcelDateTime::parse_from_str(value)
                        .map_err(|_| format!("Некорректная дата в строке {}", row_index + 1))?;
                    worksheet
                        .write_datetime_with_format(
                            row_number,
                            column_number,
                            &parsed,
                            &date_format,
                        )
                        .map_err(|error| error.to_string())?;
                } else {
                    worksheet
                        .write_string_with_format(row_number, column_number, value, &body)
                        .map_err(|error| error.to_string())?;
                }
            } else if numeric_columns.contains(&column_index) {
                if let Ok(number) = value.replace(' ', "").replace(',', ".").parse::<f64>() {
                    worksheet
                        .write_number_with_format(row_number, column_number, number, &body)
                        .map_err(|error| error.to_string())?;
                } else {
                    worksheet
                        .write_string_with_format(row_number, column_number, value, &body)
                        .map_err(|error| error.to_string())?;
                }
            } else {
                worksheet
                    .write_string_with_format(row_number, column_number, value, &body)
                    .map_err(|error| error.to_string())?;
            }
        }
    }
    worksheet
        .set_freeze_panes(1, 0)
        .map_err(|error| error.to_string())?;
    let columns = data.rows.iter().map(Vec::len).max().unwrap_or(0);
    for column in 0..columns {
        let width = data
            .rows
            .iter()
            .filter_map(|row| row.get(column))
            .map(|value| {
                value
                    .lines()
                    .map(|line| line.chars().count())
                    .max()
                    .unwrap_or(0)
            })
            .max()
            .unwrap_or(10)
            .clamp(10, 45) as f64
            + 2.0;
        worksheet
            .set_column_width(
                u16::try_from(column).map_err(|_| "Слишком много колонок".to_string())?,
                width,
            )
            .map_err(|error| error.to_string())?;
    }
    if data.date_columns.is_some() && columns > 0 && data.rows.len() > 1 {
        worksheet
            .autofilter(0, 0, (data.rows.len() - 1) as u32, (columns - 1) as u16)
            .map_err(|error| error.to_string())?;
    }
    company_excel::save(&mut workbook, Path::new(&path))
}

fn xml_text(value: &str) -> String {
    quick_xml::escape::escape(value).into_owned()
}

fn docx_paragraph(value: &str, bold: bool, size: u16, color: &str, after: u16) -> String {
    let weight = if bold { "<w:b/>" } else { "" };
    format!(
        "<w:p><w:pPr><w:spacing w:after=\"{after}\"/></w:pPr><w:r><w:rPr>{weight}<w:color w:val=\"{color}\"/><w:sz w:val=\"{size}\"/></w:rPr><w:t xml:space=\"preserve\">{}</w:t></w:r></w:p>",
        xml_text(value)
    )
}

fn write_contract_report_docx(path: String, data: ContractReportData) -> Result<(), String> {
    let file = File::create(&path).map_err(|error| format!("Не удалось создать DOCX: {error}"))?;
    let mut archive = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let content_types = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>"#;
    let rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#;
    let document_rels = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#;
    let styles = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="20"/></w:rPr></w:style></w:styles>"#;
    let mut body = String::new();
    body.push_str(&docx_paragraph(&data.title, true, 34, "1F6D3B", 180));
    if !data.criteria.trim().is_empty() {
        body.push_str(&docx_paragraph(
            &format!("Критерии: {}", data.criteria),
            false,
            20,
            "555555",
            80,
        ));
    }
    body.push_str(&docx_paragraph(
        &format!("Строк в отчёте: {}", data.rows.len()),
        true,
        20,
        "333333",
        220,
    ));
    for (index, row) in data.rows.iter().enumerate() {
        body.push_str(&docx_paragraph(
            &format!("{}. Договор {} от {}", index + 1, row.number, row.date),
            true,
            23,
            "1F6D3B",
            80,
        ));
        body.push_str(&docx_paragraph(
            &format!("Юрлицо-исполнитель: {}", row.legal_entity),
            false,
            20,
            "222222",
            40,
        ));
        body.push_str(&docx_paragraph(
            &format!("Заказчик: {}", row.customer),
            false,
            20,
            "222222",
            40,
        ));
        body.push_str(&docx_paragraph(
            &format!("Предмет: {}", row.subject),
            false,
            20,
            "222222",
            40,
        ));
        body.push_str(&docx_paragraph(
            &format!("Стоимость: {} · Период: {}", row.amount, row.period),
            false,
            20,
            "222222",
            40,
        ));
        body.push_str(&docx_paragraph(
            &format!("Конфиденциальность: {}", row.disclosure_status),
            true,
            20,
            if row.disclosure_status.starts_with("Запрещено") {
                "A33A32"
            } else {
                "1F6D3B"
            },
            200,
        ));
    }
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>"#
    );
    for (name, contents) in [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", rels),
        ("word/_rels/document.xml.rels", document_rels),
        ("word/styles.xml", styles),
        ("word/document.xml", document.as_str()),
    ] {
        archive
            .start_file(name, options)
            .map_err(|error| error.to_string())?;
        archive
            .write_all(contents.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    archive
        .finish()
        .map_err(|error| format!("Не удалось завершить DOCX: {error}"))?;
    Ok(())
}

fn wrap_report_text(value: &str, width: usize) -> Vec<String> {
    let mut result = Vec::new();
    let mut line = String::new();
    for word in value.split_whitespace() {
        if !line.is_empty() && line.chars().count() + word.chars().count() + 1 > width {
            result.push(std::mem::take(&mut line));
        }
        if !line.is_empty() {
            line.push(' ');
        }
        for ch in word.chars() {
            if line.chars().count() == width {
                result.push(std::mem::take(&mut line));
            }
            line.push(ch);
        }
    }
    if !line.is_empty() {
        result.push(line);
    }
    if result.is_empty() {
        result.push(String::new());
    }
    result
}

fn pdf_safe_text(value: &str) -> String {
    value.replace('₽', "руб.").replace(['—', '–', '‑'], "-")
}

fn write_contract_report_pdf(path: String, data: ContractReportData) -> Result<(), String> {
    use printpdf::{Color, Mm, PdfDocument, Rgb};
    let (document, first_page, first_layer) =
        PdfDocument::new(&data.title, Mm(210.0), Mm(297.0), "Подбор договоров");
    let font = document
        .add_external_font(std::io::Cursor::new(
            include_bytes!("../runtime-resources/resources/fonts/NotoSans-Regular.ttf").as_slice(),
        ))
        .map_err(|error| format!("Не удалось встроить шрифт: {error}"))?;
    let mut page = first_page;
    let mut layer = first_layer;
    let mut y = 280.0_f32;
    let write_lines = |lines: Vec<String>,
                       size: f32,
                       y: &mut f32,
                       page: &mut printpdf::PdfPageIndex,
                       layer: &mut printpdf::PdfLayerIndex| {
        for line in lines {
            if *y < 18.0 {
                let created = document.add_page(Mm(210.0), Mm(297.0), "Подбор договоров");
                *page = created.0;
                *layer = created.1;
                *y = 280.0;
            }
            document.get_page(*page).get_layer(*layer).use_text(
                pdf_safe_text(&line),
                size,
                Mm(15.0),
                Mm(*y),
                &font,
            );
            *y -= if size >= 15.0 { 8.0 } else { 5.5 };
        }
    };
    document
        .get_page(page)
        .get_layer(layer)
        .set_fill_color(Color::Rgb(Rgb::new(0.12, 0.43, 0.23, None)));
    write_lines(
        wrap_report_text(&data.title, 60),
        17.0,
        &mut y,
        &mut page,
        &mut layer,
    );
    document
        .get_page(page)
        .get_layer(layer)
        .set_fill_color(Color::Rgb(Rgb::new(0.10, 0.10, 0.10, None)));
    write_lines(
        wrap_report_text(&format!("Критерии: {}", data.criteria), 90),
        9.5,
        &mut y,
        &mut page,
        &mut layer,
    );
    write_lines(
        vec![format!("Строк в отчёте: {}", data.rows.len())],
        10.0,
        &mut y,
        &mut page,
        &mut layer,
    );
    y -= 3.0;
    for (index, row) in data.rows.iter().enumerate() {
        write_lines(
            wrap_report_text(
                &format!("{}. Договор {} от {}", index + 1, row.number, row.date),
                75,
            ),
            11.0,
            &mut y,
            &mut page,
            &mut layer,
        );
        for text in [
            format!("Юрлицо-исполнитель: {}", row.legal_entity),
            format!("Заказчик: {}", row.customer),
            format!("Предмет: {}", row.subject),
            format!("Стоимость: {} · Период: {}", row.amount, row.period),
            format!("Конфиденциальность: {}", row.disclosure_status),
        ] {
            write_lines(
                wrap_report_text(&text, 95),
                9.0,
                &mut y,
                &mut page,
                &mut layer,
            );
        }
        y -= 3.0;
    }
    let file = File::create(path).map_err(|error| format!("Не удалось создать PDF: {error}"))?;
    document
        .save(&mut std::io::BufWriter::new(file))
        .map_err(|error| format!("Не удалось сохранить PDF: {error}"))
}

fn initialize_module(root: &Path, module: &str) -> Result<(), String> {
    backup_restore::check_open_allowed(root)?;
    validated_module(module)?;
    if module == "commercial-proposals" {
        fs::create_dir_all(root.join(module))
            .map_err(|error| format!("Не удалось подготовить раздел КП: {error}"))?;
    }
    drop(open_database(root, module)?);
    Ok(())
}

fn open_workspace_database_read_only(
    workspace: &Workspace,
    module: &str,
) -> Result<Option<Connection>, String> {
    let db = open_optional_database_read_only(&workspace.root, module)?;
    if module == "commercial-proposals" && db.is_some() {
        workspace.remember_proposals();
    }
    Ok(db)
}

fn open_optional_database_read_only(
    root: &Path,
    module: &str,
) -> Result<Option<Connection>, String> {
    let path = database::database_path(root, module)?;
    if module == "commercial-proposals" {
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Missing on a readable old share is empty, but a disconnected
                // or inaccessible root must remain an error, not an empty list.
                fs::read_dir(root)
                    .and_then(|mut entries| entries.next().transpose())
                    .map_err(|error| format!("Рабочая папка недоступна: {error}"))?;
                let directory = root.join(module);
                match fs::symlink_metadata(&directory) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(error) => return Err(format!("Раздел КП недоступен: {error}")),
                    Ok(_) => {
                        fs::read_dir(&directory)
                            .and_then(|mut entries| entries.next().transpose())
                            .map_err(|error| format!("Раздел КП недоступен: {error}"))?;
                        match fs::symlink_metadata(&path) {
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                                return Ok(None);
                            }
                            Err(error) => return Err(format!("База КП недоступна: {error}")),
                            Ok(_) => {}
                        }
                    }
                }
            }
            Err(error) => return Err(format!("База КП недоступна: {error}")),
            Ok(_) => {}
        }
    }
    open_database_read_only(root, module).map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ContractWorkspaceSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    ledger: Option<Value>,
    records: Vec<StoredRecord>,
    directory: Option<Value>,
}

#[tauri::command]
fn read_contract_workspace(
    state: State<'_, AppState>,
) -> Result<ContractWorkspaceSnapshot, String> {
    let workspace = state.active_workspace()?;
    read_contract_workspace_with(&workspace.root, |root| {
        open_database_read_only(root, "contract-experience")
    })
}

fn read_contract_workspace_with(
    root: &Path,
    open: impl FnOnce(&Path) -> Result<Connection, String>,
) -> Result<ContractWorkspaceSnapshot, String> {
    diagnostics::measure(diagnostics::Operation::ContractsSnapshot, || {
        let mut connection =
            diagnostics::measure(diagnostics::Operation::ContractsDatabaseOpen, || open(root))?;
        // One short read transaction makes records and their directory one
        // coherent view, even if another editor commits between the queries.
        // The connection is READ_ONLY + query_only; no schema setup or writes.
        let transaction = connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Deferred)
            .map_err(|error| error.to_string())?;
        let records = diagnostics::measure(diagnostics::Operation::ContractsRecordsRead, || {
            let mut statement = transaction
                .prepare("SELECT id, title, payload, archived, created_at, updated_at FROM records WHERE archived = 0 ORDER BY updated_at DESC")
                .map_err(|error| error.to_string())?;
            statement
                .query_map([], parse_record)
                .map_err(|error| error.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| error.to_string())
        })?;
        let directory = diagnostics::measure(diagnostics::Operation::CompanyDirectoryRead, || {
            let payload: Option<String> = transaction
                .query_row(
                    "SELECT payload FROM drafts WHERE key = ?1",
                    [COMPANY_DIRECTORY_DRAFT_KEY],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            payload
                .map(|text| {
                    serde_json::from_str(&text)
                        .map_err(|_| "Сохранённый справочник повреждён".to_string())
                })
                .transpose()
        })?;
        let ledger = payment_store::read(&transaction)?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(ContractWorkspaceSnapshot {
            records,
            directory,
            ledger,
        })
    })
}

#[tauri::command]
fn list_records(
    state: State<'_, AppState>,
    module: String,
    include_archived: Option<bool>,
) -> Result<Vec<StoredRecord>, String> {
    diagnostics::measure(diagnostics::Operation::DatabaseRead, || {
        list_records_inner(state, module, include_archived)
    })
}

fn list_records_inner(
    state: State<'_, AppState>,
    module: String,
    include_archived: Option<bool>,
) -> Result<Vec<StoredRecord>, String> {
    let Some(connection) = open_workspace_database_read_only(&state.workspace, &module)? else {
        return Ok(Vec::new());
    };
    let sql = if include_archived.unwrap_or(false) {
        "SELECT id, title, payload, archived, created_at, updated_at FROM records ORDER BY updated_at DESC"
    } else {
        "SELECT id, title, payload, archived, created_at, updated_at FROM records WHERE archived = 0 ORDER BY updated_at DESC"
    };
    let mut statement = connection.prepare(sql).map_err(|error| error.to_string())?;
    statement
        .query_map([], parse_record)
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_record(
    state: State<'_, AppState>,
    module: String,
    id: String,
) -> Result<Option<StoredRecord>, String> {
    let Some(connection) = open_workspace_database_read_only(&state.workspace, &module)? else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT id, title, payload, archived, created_at, updated_at FROM records WHERE id = ?1",
            [id],
            parse_record,
        )
        .optional()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn record_history(
    state: State<'_, AppState>,
    module: String,
    id: String,
) -> Result<Vec<HistoryEntry>, String> {
    let Some(connection) = open_workspace_database_read_only(&state.workspace, &module)? else {
        return Ok(Vec::new());
    };
    let mut statement = connection.prepare(
        "SELECT id, action, created_at, snapshot FROM history WHERE record_id = ?1 ORDER BY id DESC LIMIT 100",
    ).map_err(|error| error.to_string())?;
    statement
        .query_map([id], |row| {
            Ok(HistoryEntry {
                id: row.get(0)?,
                action: row.get(1)?,
                created_at: row.get(2)?,
                snapshot: row
                    .get::<_, Option<String>>(3)?
                    .and_then(|text| serde_json::from_str(&text).ok()),
            })
        })
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn restore_history_version(
    state: State<'_, AppState>,
    module: String,
    id: String,
    history_id: i64,
) -> Result<StoredRecord, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    restore_snapshot(&state.workspace, &module, &id, history_id)?;
    drop(_maintenance);
    get_record(state, module, id)?
        .ok_or_else(|| "Запись не найдена после восстановления".to_string())
}

fn restore_snapshot(
    workspace: &Workspace,
    module: &str,
    id: &str,
    history_id: i64,
) -> Result<(), String> {
    workspace.require_editor()?;
    let mut connection = open_database(&workspace.root, module)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let snapshot: String = transaction.query_row(
        "SELECT snapshot FROM history WHERE id = ?1 AND record_id = ?2 AND snapshot IS NOT NULL",
        params![history_id, id],
        |row| row.get(0),
    ).map_err(|_| "Выбранная версия не содержит снимка для восстановления".to_string())?;
    let current: String = transaction
        .query_row("SELECT payload FROM records WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .map_err(|_| "Запись не найдена".to_string())?;
    let now = Utc::now().to_rfc3339();
    let restored_payload =
        payment_store::restore_payload(&transaction, module, &current, &snapshot)?;
    let snapshot = restored_payload.to_string();
    let restored_title = match module {
        "staff" => restored_payload
            .get("fullName")
            .and_then(Value::as_str)
            .map(str::to_owned),
        "contract-experience" => {
            restored_payload
                .get("number")
                .and_then(Value::as_str)
                .map(|number| {
                    format!(
                        "{} — {}",
                        number,
                        restored_payload
                            .get("customer")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                    )
                })
        }
        _ => None,
    };
    transaction
        .execute(
            "UPDATE records SET payload = ?1, updated_at = ?2, title = COALESCE(?4, title) WHERE id = ?3",
            params![snapshot, now, id, restored_title],
        )
        .map_err(|error| error.to_string())?;
    transaction.execute(
        "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, 'version-restored', ?2, ?3)",
        params![id, current, now],
    ).map_err(|error| error.to_string())?;
    archive_store::commit(workspace, transaction)
}

#[tauri::command]
fn upsert_record(
    state: State<'_, AppState>,
    module: String,
    id: Option<String>,
    title: String,
    mut payload: Value,
    expected_updated_at: Option<String>,
) -> Result<StoredRecord, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    if title.trim().is_empty() {
        return Err("Укажите название записи".to_string());
    }
    let history_limit = configured_history_limit(&state.workspace.root);
    let mut connection = open_database(&state.workspace.root, &module)?;
    let record_id = id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = Utc::now().to_rfc3339();
    let mut attachment_moves = Vec::new();
    if let Err(error) = finalize_staged_attachments(
        &mut payload,
        &state.workspace.root,
        &module,
        &record_id,
        &mut attachment_moves,
    ) {
        rollback_attachment_moves(&attachment_moves);
        return Err(error);
    }
    let result = (|| {
        let transaction = connection
            .transaction()
            .map_err(|error| error.to_string())?;
        if let Some(expected) = &expected_updated_at {
            let actual: Option<String> = transaction
                .query_row(
                    "SELECT updated_at FROM records WHERE id = ?1 AND archived = 0",
                    [&record_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if actual.as_ref() != Some(expected) {
                return Err(
                    "Карточка изменилась. Сравните с последней версией перед сохранением.".into(),
                );
            }
        }
        let previous: Option<String> = transaction
            .query_row(
                "SELECT payload FROM records WHERE id = ?1",
                [&record_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let payload_text =
            payment_store::protected_text(&module, previous.as_deref(), &payload, false)?;
        transaction
            .execute(
                "INSERT INTO records(id, title, payload, archived, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?4, ?4)
                 ON CONFLICT(id) DO UPDATE SET title = excluded.title, payload = excluded.payload,
                     archived = 0, updated_at = excluded.updated_at",
                params![record_id, title.trim(), payload_text, now],
            )
            .map_err(|error| format!("Не удалось сохранить запись: {error}"))?;
        transaction
            .execute(
                "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![record_id, if previous.is_some() { "updated" } else { "created" }, previous, now],
            )
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "DELETE FROM history WHERE record_id = ?1 AND id NOT IN
                 (SELECT id FROM history WHERE record_id = ?1 ORDER BY id DESC LIMIT ?2)",
                params![record_id, history_limit],
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())
    })();
    if let Err(error) = result {
        rollback_attachment_moves(&attachment_moves);
        return Err(error);
    }
    let staging_session = state
        .workspace
        .root
        .join("attachment-staging")
        .join(&module)
        .join(safe_file_name(&record_id));
    if staging_session.is_dir() {
        // The database transaction is already committed. A cleanup failure must
        // not be reported as a failed save; startup orphan cleanup will retry it.
        let _ = fs::remove_dir_all(staging_session);
    }
    drop(_maintenance);
    get_record(state, module, record_id)?
        .ok_or_else(|| "Запись не найдена после сохранения".to_string())
}

fn finalize_staged_attachments(
    value: &mut Value,
    root: &Path,
    module: &str,
    record_id: &str,
    moves: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), String> {
    match value {
        Value::String(text) if text.starts_with("attachment-staging/") => {
            let relative = Path::new(text);
            let parts: Vec<_> = relative.components().collect();
            let expected_record = safe_file_name(record_id);
            if parts.len() != 4
                || !matches!(parts.first(), Some(Component::Normal(value)) if *value == "attachment-staging")
                || !matches!(parts.get(1), Some(Component::Normal(value)) if *value == module)
                || !matches!(parts.get(2), Some(Component::Normal(value)) if *value == Path::new(&expected_record).as_os_str())
                || parts
                    .iter()
                    .any(|part| !matches!(part, Component::Normal(_)))
            {
                return Err("Некорректная ссылка на временное вложение".to_string());
            }
            let source = root.join(relative);
            if !source.is_file() {
                return Err("Временное вложение не найдено. Добавьте файл повторно.".to_string());
            }
            let file_name = source
                .file_name()
                .ok_or_else(|| "Некорректное имя вложения".to_string())?;
            let final_relative = PathBuf::from("attachments")
                .join(module)
                .join(&expected_record)
                .join(file_name);
            let destination = root.join(&final_relative);
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::rename(&source, &destination)
                .map_err(|error| format!("Не удалось закрепить вложение: {error}"))?;
            moves.push((source, destination));
            *text = final_relative.to_string_lossy().replace('\\', "/");
        }
        Value::Array(values) => {
            for value in values {
                finalize_staged_attachments(value, root, module, record_id, moves)?;
            }
        }
        Value::Object(values) => {
            for value in values.values_mut() {
                finalize_staged_attachments(value, root, module, record_id, moves)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn rollback_attachment_moves(moves: &[(PathBuf, PathBuf)]) {
    for (source, destination) in moves.iter().rev() {
        if let Some(parent) = source.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::rename(destination, source);
    }
}

fn configured_history_limit(root: &Path) -> i64 {
    let path = root.join("settings").join("data.sqlite3");
    let Ok(connection) =
        Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return 100;
    };
    let payload: Option<String> = connection
        .query_row(
            "SELECT payload FROM records WHERE title = 'application' AND archived = 0 ORDER BY updated_at DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    payload
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("historyLimit").and_then(Value::as_i64))
        .unwrap_or(100)
        .clamp(10, 1000)
}

#[tauri::command]
fn prune_history(state: State<'_, AppState>, limit: i64) -> Result<usize, String> {
    if !(10..=1000).contains(&limit) {
        return Err("Хранить можно от 10 до 1000 изменений на запись".to_string());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let mut removed = 0;
    for module in MODULES {
        let connection = open_database(&state.workspace.root, module)?;
        removed += connection
            .execute(
                "DELETE FROM history WHERE id IN (
                   SELECT id FROM (
                     SELECT id, ROW_NUMBER() OVER (PARTITION BY record_id ORDER BY id DESC) AS position
                     FROM history
                   ) WHERE position > ?1
                 )",
                [limit],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(removed)
}

#[tauri::command]
fn import_records_atomic(
    state: State<'_, AppState>,
    module: String,
    records: Vec<ImportRecord>,
) -> Result<usize, String> {
    if records.is_empty() || records.len() > 10_000 {
        return Err("Пакет должен содержать от 1 до 10 000 записей".to_string());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    backup_checks::checkpoint(&state.workspace)?;
    let mut ids = HashSet::new();
    if records.iter().any(|record| {
        record.title.trim().is_empty()
            || Uuid::parse_str(&record.id).is_err()
            || !ids.insert(record.id.clone())
    }) {
        return Err("Пакет содержит пустое название или повторяющийся идентификатор".to_string());
    }
    let mut connection = open_database(&state.workspace.root, &module)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let now = Utc::now().to_rfc3339();
    for record in records {
        let payload = serde_json::to_string(&record.payload).map_err(|error| error.to_string())?;
        transaction.execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            params![record.id, record.title.trim(), payload, now],
        ).map_err(|error| format!("Пакет не сохранён: {error}"))?;
        transaction.execute(
            "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, 'created', NULL, ?2)",
            params![record.id, now],
        ).map_err(|error| error.to_string())?;
    }
    let count = ids.len();
    transaction
        .commit()
        .map_err(|error| format!("Пакет не сохранён: {error}"))?;
    Ok(count)
}

#[tauri::command]
fn update_records_atomic(
    state: State<'_, AppState>,
    module: String,
    records: Vec<ImportRecord>,
) -> Result<usize, String> {
    if records.is_empty() || records.len() > 10_000 {
        return Err("Пакет обновления должен содержать от 1 до 10 000 записей".to_string());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    if records.len() > 1 {
        backup_checks::checkpoint(&state.workspace)?;
    }
    let history_limit = configured_history_limit(&state.workspace.root);
    let mut connection = open_database(&state.workspace.root, &module)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let now = Utc::now().to_rfc3339();
    let mut ids = HashSet::new();
    for record in &records {
        if record.title.trim().is_empty()
            || Uuid::parse_str(&record.id).is_err()
            || !ids.insert(record.id.clone())
        {
            return Err(
                "Пакет обновления содержит пустое название или повторяющийся идентификатор"
                    .to_string(),
            );
        }
        let previous: Option<String> = transaction
            .query_row(
                "SELECT payload FROM records WHERE id = ?1 AND archived = 0",
                [&record.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let previous = previous
            .ok_or_else(|| format!("Запись {} не найдена или находится в архиве", record.id))?;
        let payload =
            payment_store::protected_text(&module, Some(&previous), &record.payload, false)?;
        transaction.execute(
            "UPDATE records SET title = ?1, payload = ?2, updated_at = ?3 WHERE id = ?4 AND archived = 0",
            params![record.title.trim(), payload, now, record.id],
        ).map_err(|error| format!("Пакет обновления не сохранён: {error}"))?;
        transaction.execute(
            "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, 'updated', ?2, ?3)",
            params![record.id, previous, now],
        ).map_err(|error| error.to_string())?;
        transaction.execute(
            "DELETE FROM history WHERE record_id = ?1 AND id NOT IN (SELECT id FROM history WHERE record_id = ?1 ORDER BY id DESC LIMIT ?2)",
            params![record.id, history_limit],
        ).map_err(|error| error.to_string())?;
    }
    transaction
        .commit()
        .map_err(|error| format!("Пакет обновления не сохранён: {error}"))?;
    Ok(records.len())
}

const COMPANY_DIRECTORY_DRAFT_KEY: &str = "company-directory-v1";

fn validate_company_directory_payload(directory: &Value) -> Result<(), String> {
    let requires_scope = directory
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .is_some_and(|version| version >= 2);
    let companies = directory
        .get("companies")
        .and_then(Value::as_array)
        .ok_or_else(|| "Справочник компаний повреждён: отсутствует список компаний".to_string())?;
    if companies.len() > 100_000 {
        return Err("Справочник компаний превышает допустимый размер".to_string());
    }
    // Match validateCompany without comparing every pair of branches. A group
    // can contain one head office and branches with distinct nine-digit KPPs.
    #[derive(Default)]
    struct Registrations<'a> {
        kpps: HashSet<&'a str>,
        has_head: bool,
        missing_kpp: bool,
    }
    impl<'a> Registrations<'a> {
        fn conflicts(&self, branch: bool, kpp: Option<&str>) -> bool {
            self.missing_kpp
                || (!self.kpps.is_empty()
                    && ((!branch && self.has_head)
                        || kpp.is_none_or(|value| self.kpps.contains(value))))
        }
        fn add(&mut self, branch: bool, kpp: Option<&'a str>) {
            self.has_head |= !branch;
            if let Some(value) = kpp {
                self.kpps.insert(value);
            } else {
                self.missing_kpp = true;
            }
        }
    }
    let mut ids = HashSet::new();
    let mut names: HashMap<String, (Registrations, Registrations)> = HashMap::new();
    let mut inns: HashMap<String, Registrations> = HashMap::new();
    for company in companies {
        let id = company
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let name = company
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let scope = company.get("scope").and_then(Value::as_str);
        if (requires_scope && scope.is_none())
            || scope.is_some_and(|scope| !matches!(scope, "internal" | "external"))
        {
            return Err("Справочник компаний содержит неизвестный раздел компании".to_string());
        }
        let normalized_name: String = name
            .to_lowercase()
            .replace('ё', "е")
            .replace(['«', '»', '„', '“', '”', '"', '\''], "")
            .chars()
            .map(|character| {
                if "‐‑‒–—-.,;:()[]{}".contains(character) {
                    ' '
                } else {
                    character
                }
            })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let inn: String = company
            .get("inn")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .filter(char::is_ascii_digit)
            .collect();
        let branch = company.get("legalType").and_then(Value::as_str) == Some("branch");
        let kpp = company
            .get("kpp")
            .and_then(Value::as_str)
            .filter(|value| value.len() == 9 && value.bytes().all(|b| b.is_ascii_digit()));
        // Different nonempty INNs are allowed for namesakes. If either INN
        // is missing, check the name as well, regardless of insertion order.
        let (all, without_inn) = names.entry(normalized_name).or_default();
        let conflict = if inn.is_empty() {
            let conflict = all.conflicts(branch, kpp);
            without_inn.add(branch, kpp);
            conflict
        } else {
            let same_inn = inns.entry(inn).or_default();
            let conflict = same_inn.conflicts(branch, kpp) || without_inn.conflicts(branch, kpp);
            same_inn.add(branch, kpp);
            conflict
        };
        all.add(branch, kpp);
        if Uuid::parse_str(id).is_err() || name.trim().is_empty() || !ids.insert(id) || conflict {
            return Err(
                "Справочник компаний содержит некорректную или повторяющуюся карточку".to_string(),
            );
        }
    }
    let valid_types = [
        "Головная компания",
        "Дочерняя компания",
        "Филиал",
        "Компания группы",
        "Иная связь",
    ];
    let mut parents: HashMap<String, HashSet<String>> = HashMap::new();
    for company in companies {
        let id = company
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut structural_targets: HashMap<&str, &str> = HashMap::new();
        for relation in company
            .get("affiliations")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let target = relation
                .get("targetCompanyId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let relation_type = relation
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !ids.contains(target) || target == id || !valid_types.contains(&relation_type) {
                return Err("Справочник компаний содержит некорректную связь".to_string());
            }
            if matches!(
                relation_type,
                "Головная компания" | "Дочерняя компания" | "Филиал"
            ) {
                if let Some(previous) = structural_targets.insert(target, relation_type)
                    && previous != relation_type
                {
                    return Err("Справочник компаний содержит противоречивые связи".to_string());
                }
                let (child, parent) = if relation_type == "Головная компания" {
                    (id, target)
                } else {
                    (target, id)
                };
                parents
                    .entry(child.to_string())
                    .or_default()
                    .insert(parent.to_string());
            }
        }
    }
    fn has_cycle(
        id: &str,
        parents: &HashMap<String, HashSet<String>>,
        visiting: &mut HashSet<String>,
        visited: &mut HashSet<String>,
    ) -> bool {
        if visiting.contains(id) {
            return true;
        }
        if visited.contains(id) {
            return false;
        }
        visiting.insert(id.to_string());
        if parents
            .get(id)
            .into_iter()
            .flatten()
            .any(|parent| has_cycle(parent, parents, visiting, visited))
        {
            return true;
        }
        visiting.remove(id);
        visited.insert(id.to_string());
        false
    }
    let mut visiting = HashSet::new();
    let mut visited = HashSet::new();
    if ids
        .iter()
        .any(|id| has_cycle(id, &parents, &mut visiting, &mut visited))
    {
        return Err("Связи компаний образуют цикл".to_string());
    }
    Ok(())
}

fn stored_company_directory(connection: &Connection) -> Result<Value, String> {
    let previous: Option<String> = connection
        .query_row(
            "SELECT payload FROM drafts WHERE key = ?1",
            [COMPANY_DIRECTORY_DRAFT_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    previous
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|error| format!("Не удалось прочитать историю справочника: {error}"))
        .map(|value| value.unwrap_or(Value::Null))
}

fn write_company_directory(
    transaction: &rusqlite::Transaction<'_>,
    directory: &Value,
    now: &str,
) -> Result<(), String> {
    validate_company_directory_payload(directory)?;
    let previous = stored_company_directory(transaction)?;
    let old_companies = previous
        .get("companies")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for company in directory
        .get("companies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(id) = company.get("id").and_then(Value::as_str) else {
            continue;
        };
        let old = old_companies
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id));
        if old == Some(company) {
            continue;
        }
        transaction.execute(
            "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![format!("company:{id}"), if old.is_some() { "updated" } else { "created" }, old.map(Value::to_string), now],
        ).map_err(|error| format!("Не удалось записать историю компании: {error}"))?;
    }
    transaction
        .execute(
            "INSERT INTO drafts(key, payload, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
            params![
                COMPANY_DIRECTORY_DRAFT_KEY,
                serde_json::to_string(directory).map_err(|error| error.to_string())?,
                now
            ],
        )
        .map_err(|error| format!("Не удалось сохранить справочник компаний: {error}"))?;
    Ok(())
}

fn validate_contract_company_references(
    records: &[ImportRecord],
    directory: &Value,
) -> Result<(), String> {
    let companies = directory
        .get("companies")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let company_ids: HashSet<&str> = companies
        .iter()
        .filter_map(|company| company.get("id").and_then(Value::as_str))
        .collect();
    let company_scopes: HashMap<&str, &str> = companies
        .iter()
        .filter_map(|company| {
            Some((
                company.get("id")?.as_str()?,
                company.get("scope")?.as_str()?,
            ))
        })
        .collect();
    for record in records {
        for field in ["performingLegalEntityId", "customerCompanyId"] {
            let id = record
                .payload
                .get(field)
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !id.is_empty() && !company_ids.contains(id) {
                return Err(format!(
                    "Договор {} ссылается на отсутствующую компанию",
                    record.id
                ));
            }
            if field == "performingLegalEntityId"
                && company_scopes
                    .get(id)
                    .is_some_and(|scope| *scope != "internal")
            {
                return Err(format!(
                    "Договор {} ссылается на внешнюю компанию как на юрлицо-исполнитель",
                    record.id
                ));
            }
        }
    }
    Ok(())
}

fn import_contract_bundle_transaction(
    connection: &mut rusqlite::Connection,
    records: Vec<ImportRecord>,
    directory: &Value,
    links: CompanyLinkChanges,
) -> Result<usize, String> {
    if records.is_empty() || records.len() > 10_000 {
        return Err("Пакет должен содержать от 1 до 10 000 договоров".to_string());
    }
    let mut ids = HashSet::new();
    if records.iter().any(|record| {
        record.title.trim().is_empty()
            || Uuid::parse_str(&record.id).is_err()
            || !ids.insert(record.id.clone())
    }) {
        return Err("Пакет содержит пустое название или повторяющийся идентификатор".to_string());
    }
    validate_company_directory_payload(directory)?;
    validate_contract_company_references(&records, directory)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let now = Utc::now().to_rfc3339();
    links.apply(&transaction, directory, &now)?;
    for record in records {
        let payload = serde_json::to_string(&record.payload).map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT INTO records(id, title, payload, archived, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?4, ?4)",
                params![record.id, record.title.trim(), payload, now],
            )
            .map_err(|error| format!("Пакет договоров и справочник не сохранены: {error}"))?;
        transaction
            .execute(
                "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, 'created', NULL, ?2)",
                params![record.id, now],
            )
            .map_err(|error| error.to_string())?;
    }
    write_company_directory(&transaction, directory, &now)?;
    let count = ids.len();
    transaction
        .commit()
        .map_err(|error| format!("Пакет договоров и справочник не сохранены: {error}"))?;
    Ok(count)
}

#[tauri::command]
fn import_contracts_with_company_directory_atomic(
    state: State<'_, AppState>,
    records: Vec<ImportRecord>,
    directory: Value,
    link_updates: Option<Vec<ImportRecord>>,
) -> Result<usize, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    backup_checks::checkpoint(&state.workspace)?;
    let mut connection = open_database(&state.workspace.root, "contract-experience")?;
    import_contract_bundle_transaction(
        &mut connection,
        records,
        &directory,
        CompanyLinkChanges {
            records: link_updates.unwrap_or_default(),
            history_limit: configured_history_limit(&state.workspace.root),
        },
    )
}

// A legacy link repair is part of the user operation. If either part fails,
// the SQLite transaction must leave records, history and directory unchanged.
struct CompanyLinkChanges {
    records: Vec<ImportRecord>,
    history_limit: i64,
}

impl CompanyLinkChanges {
    fn apply(
        self,
        tx: &rusqlite::Transaction<'_>,
        directory: &Value,
        now: &str,
    ) -> Result<(), String> {
        if self.records.is_empty() {
            return Ok(());
        }
        if self.records.iter().any(|r| r.expected_updated_at.is_none()) {
            return Err("Для восстановления связей требуется версия договора.".into());
        }
        update_contract_rows(tx, self.records, directory, self.history_limit, now)?;
        Ok(())
    }
}

fn update_contract_rows(
    transaction: &rusqlite::Transaction<'_>,
    records: Vec<ImportRecord>,
    directory: &Value,
    history_limit: i64,
    now: &str,
) -> Result<usize, String> {
    if records.len() > 10_000 {
        return Err("За одно изменение можно обновить не более 10 000 договоров".to_string());
    }
    let mut ids = HashSet::new();
    if records.iter().any(|record| {
        record.title.trim().is_empty()
            || Uuid::parse_str(&record.id).is_err()
            || !ids.insert(record.id.clone())
    }) {
        return Err(
            "Изменение содержит пустое название или повторяющийся идентификатор".to_string(),
        );
    }
    validate_contract_company_references(&records, directory)?;
    for record in records {
        let current: Option<(String, String)> = transaction
            .query_row(
                "SELECT payload, updated_at FROM records WHERE id = ?1 AND archived = 0",
                [&record.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let (previous, revision) =
            current.ok_or_else(|| format!("Связанный договор {} не найден", record.id))?;
        if record
            .expected_updated_at
            .is_some_and(|expected| expected != revision)
        {
            return Err(
                "Договор изменился после проверки. Обновите реестр и повторите импорт.".into(),
            );
        }
        let payload = payment_store::protected_text(
            "contract-experience",
            Some(&previous),
            &record.payload,
            false,
        )?;
        transaction
            .execute(
                "UPDATE records SET title = ?1, payload = ?2, updated_at = ?3 WHERE id = ?4 AND archived = 0",
                params![record.title.trim(), payload, now, record.id],
            )
            .map_err(|error| format!("Не удалось обновить связанные договоры: {error}"))?;
        transaction
            .execute(
                "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, 'updated', ?2, ?3)",
                params![record.id, previous, now],
            )
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "DELETE FROM history WHERE record_id = ?1 AND id NOT IN
                 (SELECT id FROM history WHERE record_id = ?1 ORDER BY id DESC LIMIT ?2)",
                params![record.id, history_limit],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(ids.len())
}

fn update_contract_bundle_transaction(
    connection: &mut rusqlite::Connection,
    records: Vec<ImportRecord>,
    directory: &Value,
    history_limit: i64,
) -> Result<usize, String> {
    validate_company_directory_payload(directory)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let now = Utc::now().to_rfc3339();
    let count = update_contract_rows(&transaction, records, directory, history_limit, &now)?;
    write_company_directory(&transaction, directory, &now)?;
    transaction
        .commit()
        .map_err(|error| format!("Изменение компаний и договоров отменено: {error}"))?;
    Ok(count)
}

#[tauri::command]
fn update_contracts_and_company_directory_atomic(
    state: State<'_, AppState>,
    records: Vec<ImportRecord>,
    directory: Value,
    attachment_session_id: Option<String>,
    restore_company_id: Option<String>,
) -> Result<usize, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    if records.len() > 1 {
        backup_checks::checkpoint(&state.workspace)?;
    }
    let history_limit = configured_history_limit(&state.workspace.root);
    update_company_bundle_with_attachments(
        &state.workspace.root,
        records,
        directory,
        attachment_session_id.as_deref(),
        restore_company_id.as_deref(),
        history_limit,
    )
}

fn company_in_directory<'a>(directory: &'a Value, id: &str) -> Result<&'a Value, String> {
    directory["companies"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|company| company["id"].as_str() == Some(id))
        .ok_or_else(|| "Компания не найдена. Обновите справочник.".to_string())
}

fn company_files(company: &Value) -> impl Iterator<Item = &Value> {
    company["documents"].as_array().into_iter().flatten().chain(
        company["authorizedSigners"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|signer| signer.get("document"))
            .filter(|doc| doc["relativePath"].as_str().is_some_and(|p| !p.is_empty())),
    )
}

// Read only files being reintroduced by this restore. Checking unrelated or
// unchanged files would turn a metadata edit into a scan of the network drive.
fn verify_restored_company_files(root: &Path, old: &Value, restored: &Value) -> Result<(), String> {
    for file in company_files(restored) {
        let relative = file["relativePath"].as_str().unwrap_or_default();
        let name = file["fileName"].as_str().unwrap_or("Документ");
        if !relative.starts_with("attachments/contract-experience/")
            || relative.contains(['\\', ':'])
            || Path::new(relative)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(format!("Неверная ссылка на вложение «{name}» в истории."));
        }
        if company_files(old).any(|saved| {
            file["relativePath"] == saved["relativePath"]
                && file["sha256"] == saved["sha256"]
                && file["sizeBytes"] == saved["sizeBytes"]
        }) {
            continue;
        }
        let path = authorized_document_path(root, &root.join(relative))
            .map_err(|err| format!("Вложение «{name}» из истории недоступно. {err}"))?;
        let module = root
            .canonicalize()
            .map_err(|_| "Рабочая папка недоступна")?
            .join("attachments")
            .join("contract-experience");
        if !path.starts_with(module) {
            return Err(format!("Вложение «{name}» вне папки договоров."));
        }
        if let Some(size) = file["sizeBytes"].as_u64() {
            let metadata = path
                .metadata()
                .map_err(|_| format!("Не удалось прочитать «{name}»."))?;
            if metadata.len() != size {
                return Err(format!(
                    "Размер вложения «{name}» изменился. Восстановление отменено."
                ));
            }
        }
        if let Some(hash) = file["sha256"].as_str().filter(|s| !s.is_empty()) {
            let actual =
                sha256_file(&path).map_err(|err| format!("Ошибка чтения «{name}». {err}"))?;
            if !hash.eq_ignore_ascii_case(&actual) {
                return Err(format!(
                    "Вложение «{name}» изменилось. Восстановление отменено."
                ));
            }
        }
    }
    Ok(())
}

fn update_company_bundle_with_attachments(
    root: &Path,
    records: Vec<ImportRecord>,
    mut directory: Value,
    attachment_session_id: Option<&str>,
    restore_company_id: Option<&str>,
    history_limit: i64,
) -> Result<usize, String> {
    // Each editor owns a staging UUID. Existing stored paths and the shared
    // directory draft key stay unchanged, including legacy powers of attorney.
    if attachment_session_id.is_some_and(|id| Uuid::parse_str(id).is_err()) {
        return Err("Некорректный идентификатор сессии вложений компании".into());
    }
    let mut connection = open_database(root, "contract-experience")?;
    if let Some(id) = restore_company_id {
        let previous = stored_company_directory(&connection)?;
        verify_restored_company_files(
            root,
            company_in_directory(&previous, id)?,
            company_in_directory(&directory, id)?,
        )?;
    }
    let mut attachment_moves = Vec::new();
    let result = finalize_staged_attachments(
        &mut directory,
        root,
        "contract-experience",
        attachment_session_id.unwrap_or(COMPANY_DIRECTORY_DRAFT_KEY),
        &mut attachment_moves,
    )
    .and_then(|()| {
        update_contract_bundle_transaction(&mut connection, records, &directory, history_limit)
    });
    if result.is_err() {
        rollback_attachment_moves(&attachment_moves);
    }
    result
}

fn save_contract_bundle_transaction(
    connection: &mut Connection,
    record_id: &str,
    title: &str,
    payload: &Value,
    directory: &Value,
    links: CompanyLinkChanges,
    expected_updated_at: Option<&str>,
) -> Result<(), String> {
    if title.trim().is_empty() {
        return Err("Укажите название договора".to_string());
    }
    validate_company_directory_payload(directory)?;
    validate_contract_company_references(
        &[ImportRecord {
            expected_updated_at: None,
            id: record_id.to_string(),
            title: title.to_string(),
            payload: payload.clone(),
        }],
        directory,
    )?;
    let now = Utc::now().to_rfc3339();
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    if links.records.iter().any(|r| r.id == record_id) {
        return Err("Сохраняемый договор повторяется в списке связей.".into());
    }
    let history_limit = links.history_limit;
    links.apply(&transaction, directory, &now)?;
    if let Some(expected) = expected_updated_at {
        let version: Option<(String, bool)> = transaction
            .query_row(
                "SELECT updated_at, archived FROM records WHERE id = ?1",
                [record_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let matches = match version {
            Some((updated, archived)) => !archived && updated == expected,
            None => expected.is_empty(),
        };
        if !matches {
            return Err("Карточка изменилась. Повторите сверку с обновлённым реестром.".into());
        }
    }
    let previous: Option<String> = transaction
        .query_row(
            "SELECT payload FROM records WHERE id = ?1",
            [record_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let payload_text =
        payment_store::protected_text("contract-experience", previous.as_deref(), payload, false)?;
    transaction
        .execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, ?4, ?4)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, payload = excluded.payload,
                 archived = 0, updated_at = excluded.updated_at",
            params![record_id, title.trim(), payload_text, now],
        )
        .map_err(|error| format!("Не удалось сохранить договор: {error}"))?;
    transaction
        .execute(
            "INSERT INTO history(record_id, action, snapshot, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![
                record_id,
                if previous.is_some() {
                    "updated"
                } else {
                    "created"
                },
                previous,
                now
            ],
        )
        .map_err(|error| error.to_string())?;
    transaction
        .execute(
            "DELETE FROM history WHERE record_id = ?1 AND id NOT IN
             (SELECT id FROM history WHERE record_id = ?1 ORDER BY id DESC LIMIT ?2)",
            params![record_id, history_limit],
        )
        .map_err(|error| error.to_string())?;
    write_company_directory(&transaction, directory, &now)?;
    transaction
        .commit()
        .map_err(|error| format!("Договор и справочник компаний не сохранены: {error}"))
}

#[tauri::command]
fn save_contract_with_company_directory_atomic(
    state: State<'_, AppState>,
    id: Option<String>,
    title: String,
    mut payload: Value,
    directory: Value,
    expected_updated_at: Option<String>,
    link_updates: Option<Vec<ImportRecord>>,
) -> Result<StoredRecord, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let record_id = id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let history_limit = configured_history_limit(&state.workspace.root);
    let records = link_updates.unwrap_or_default();
    if !records.is_empty() {
        backup_checks::checkpoint(&state.workspace)?;
    }
    let mut attachment_moves = Vec::new();
    let mut connection = open_database(&state.workspace.root, "contract-experience")?;
    if let Err(error) = finalize_staged_attachments(
        &mut payload,
        &state.workspace.root,
        "contract-experience",
        &record_id,
        &mut attachment_moves,
    ) {
        rollback_attachment_moves(&attachment_moves);
        return Err(error);
    }
    let result = save_contract_bundle_transaction(
        &mut connection,
        &record_id,
        &title,
        &payload,
        &directory,
        CompanyLinkChanges {
            records,
            history_limit,
        },
        expected_updated_at.as_deref(),
    );
    if let Err(error) = result {
        rollback_attachment_moves(&attachment_moves);
        return Err(error);
    }
    let staging_session = state
        .workspace
        .root
        .join("attachment-staging")
        .join("contract-experience")
        .join(safe_file_name(&record_id));
    if staging_session.is_dir() {
        let _ = fs::remove_dir_all(staging_session);
    }
    connection
        .query_row(
            "SELECT id, title, payload, archived, created_at, updated_at FROM records WHERE id = ?1",
            [&record_id],
            parse_record,
        )
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn archive_record(
    state: State<'_, AppState>,
    module: String,
    id: String,
    archived: bool,
) -> Result<(), String> {
    archive_records(state, module, vec![id], archived).map(|_| ())
}

#[tauri::command]
fn archive_records(
    state: State<'_, AppState>,
    module: String,
    ids: Vec<String>,
    archived: bool,
) -> Result<usize, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    archive_store::set_archived(&state.workspace, &module, &ids, archived)
}

#[tauri::command]
fn save_draft(
    state: State<'_, AppState>,
    module: String,
    key: String,
    payload: Value,
) -> Result<(), String> {
    if key.trim().is_empty() || key.len() > 100 {
        return Err("Некорректный ключ черновика".to_string());
    }
    if module == "contract-experience" && key == payment_store::KEY {
        return Err("Изменяйте журнал в разделе «Контроль оплат»".into());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let connection = open_database(&state.workspace.root, &module)?;
    connection
        .execute(
            "INSERT INTO drafts(key, payload, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
            params![
                key,
                serde_json::to_string(&payload).map_err(|error| error.to_string())?,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|error| format!("Не удалось сохранить черновик: {error}"))?;
    Ok(())
}

#[tauri::command]
fn read_draft(
    state: State<'_, AppState>,
    module: String,
    key: String,
) -> Result<Option<Value>, String> {
    let Some(connection) = open_workspace_database_read_only(&state.workspace, &module)? else {
        return Ok(None);
    };
    let payload: Option<String> = connection
        .query_row("SELECT payload FROM drafts WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| error.to_string())?;
    payload
        .map(|text| {
            serde_json::from_str(&text).map_err(|_| "Сохранённый черновик повреждён".to_string())
        })
        .transpose()
}

#[tauri::command]
fn clear_draft(state: State<'_, AppState>, module: String, key: String) -> Result<(), String> {
    if module == "contract-experience" && key == payment_store::KEY {
        return Err("Изменяйте журнал в разделе «Контроль оплат»".into());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let connection = open_database(&state.workspace.root, &module)?;
    connection
        .execute("DELETE FROM drafts WHERE key = ?1", [key])
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn delete_record(
    state: State<'_, AppState>,
    module: String,
    id: String,
    expected_updated_at: Option<String>,
) -> Result<(), String> {
    delete_records(
        state,
        module,
        vec![id],
        expected_updated_at.map(|at| vec![at]),
    )
    .map(|_| ())
}

#[tauri::command]
fn delete_records(
    state: State<'_, AppState>,
    module: String,
    ids: Vec<String>,
    expected_updated_at: Option<Vec<String>>,
) -> Result<usize, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    archive_store::delete(
        &state.workspace,
        &module,
        &ids,
        expected_updated_at.as_deref(),
    )
}

fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_alphanumeric() || matches!(character, '.' | '-' | '_' | ' ') {
                character
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "file".to_string()
    } else {
        trimmed.chars().take(140).collect()
    }
}

fn valid_attachment_session_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok()
        || (value.starts_with("demo-procurement-")
            && value.len() <= 80
            && value.chars().all(|character| {
                character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
            }))
}

#[tauri::command]
fn copy_attachment(
    state: State<'_, AppState>,
    source_path: String,
    module: String,
    record_id: String,
) -> Result<AttachmentInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    validated_module(&module)?;
    stage_attachment(
        &state.workspace.root,
        Path::new(&source_path),
        &module,
        &record_id,
        None,
    )
}

fn stage_attachment(
    root: &Path,
    source: &Path,
    module: &str,
    record_id: &str,
    expected: Option<(&str, &str)>,
) -> Result<AttachmentInfo, String> {
    if !source.is_file() {
        return Err("Выбранный файл не найден".to_string());
    }
    const MAX_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
    let source_size = fs::metadata(source)
        .map_err(|error| error.to_string())?
        .len();
    if source_size == 0 || source_size > MAX_ATTACHMENT_BYTES {
        return Err("Размер вложения должен быть больше нуля и не превышать 100 МБ".to_string());
    }
    let name = expected
        .map(|(name, _)| name)
        .or_else(|| source.file_name().and_then(|name| name.to_str()))
        .unwrap_or("file");
    let original_name = if expected.is_some() || name.len() > 180 || name.chars().count() > 140 {
        // A UUID prefix and the temporary extension count towards the byte
        // limit, including for long Cyrillic names selected in the editor.
        let path = Path::new(name);
        let mut stem = safe_file_name(
            path.file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("file"),
        );
        while stem.len() > 160 {
            stem.pop();
        }
        if let Some(extension) = path.extension().and_then(|value| value.to_str())
            && !extension.is_empty()
            && extension.len() <= 24
        {
            format!("{stem}.{}", safe_file_name(extension))
        } else {
            stem
        }
    } else {
        safe_file_name(name)
    };
    if !valid_attachment_session_id(record_id) {
        return Err("Некорректный идентификатор сессии вложений".to_string());
    }
    let relative = PathBuf::from("attachment-staging")
        .join(module)
        .join(safe_file_name(record_id))
        .join(format!("{}-{}", Uuid::new_v4(), original_name));
    let destination = root.join(&relative);
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = destination.with_extension("uploading");
    let copied = (|| {
        fs::copy(source, &temporary)
            .map_err(|error| format!("Не удалось скопировать вложение: {error}"))?;
        let copied_size = fs::metadata(&temporary)
            .map_err(|error| error.to_string())?
            .len();
        if copied_size != source_size {
            return Err("Вложение скопировано не полностью".to_string());
        }
        let sha256 = sha256_file(&temporary)?;
        if expected.is_some_and(|(_, digest)| sha256 != digest) {
            return Err(
                "Копия файла не совпадает с проверенной версией. Проверьте комплект заново."
                    .to_string(),
            );
        }
        fs::rename(&temporary, &destination)
            .map_err(|error| format!("Не удалось завершить сохранение вложения: {error}"))?;
        Ok(sha256)
    })();
    if copied.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    let sha256 = copied?;
    Ok(AttachmentInfo {
        relative_path: relative.to_string_lossy().replace('\\', "/"),
        file_name: original_name,
        size_bytes: source_size,
        sha256,
        mime_type: match destination
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "pdf" => "application/pdf",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            _ => "application/octet-stream",
        }
        .to_string(),
    })
}

#[tauri::command]
fn discard_staged_attachments(
    state: State<'_, AppState>,
    module: String,
    record_id: String,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    validated_module(&module)?;
    if !valid_attachment_session_id(&record_id) {
        return Err("Некорректный идентификатор сессии вложений".to_string());
    }
    let directory = state
        .workspace
        .root
        .join("attachment-staging")
        .join(module)
        .join(safe_file_name(&record_id));
    if directory.is_dir() {
        fs::remove_dir_all(directory).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn delete_attachment(state: State<'_, AppState>, relative_path: String) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let relative = Path::new(&relative_path);
    let parts: Vec<_> = relative.components().collect();
    if parts.len() < 4
        || !matches!(parts.first(), Some(Component::Normal(value)) if *value == "attachments")
        || parts
            .iter()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Некорректный путь вложения".to_string());
    }
    let module = parts
        .get(1)
        .and_then(|part| match part {
            Component::Normal(value) => value.to_str(),
            _ => None,
        })
        .ok_or_else(|| "Некорректный раздел вложения".to_string())?;
    validated_module(module)?;
    let candidate = state.workspace.root.join(relative);
    if candidate.is_file() {
        fs::remove_file(candidate).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn audit_attachments(state: State<'_, AppState>, remove: bool) -> Result<AttachmentAudit, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    if remove {
        state.workspace.require_editor()?;
    }
    attachments::audit(&state.workspace.root, &MODULES, remove)
}

fn atomic_write(destination: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = destination.with_extension(format!(
        "{}.part",
        destination
            .extension()
            .and_then(|part| part.to_str())
            .unwrap_or("tmp")
    ));
    let result = (|| {
        let mut file = File::create(&temporary).map_err(|error| error.to_string())?;
        file.write_all(bytes).map_err(|error| error.to_string())?;
        file_sync::sync_file(&file).map_err(|error| error.to_string())?;
        fs::rename(&temporary, destination).map_err(|error| error.to_string())
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    atomic_write(&PathBuf::from(path), content.as_bytes())
}

#[tauri::command]
fn read_text_file(path: String, max_bytes: Option<u64>) -> Result<String, String> {
    let path = PathBuf::from(path);
    let metadata = fs::metadata(&path).map_err(|error| format!("Файл не найден: {error}"))?;
    let limit = max_bytes.unwrap_or(20 * 1024 * 1024);
    if metadata.len() > limit {
        return Err(format!(
            "Файл больше допустимого размера {} МБ",
            limit / 1024 / 1024
        ));
    }
    fs::read_to_string(path)
        .map_err(|error| format!("Не удалось прочитать текстовый файл: {error}"))
}

#[tauri::command]
fn read_binary_file(path: String, max_bytes: Option<u64>) -> Result<String, String> {
    let path = PathBuf::from(path);
    let metadata = fs::metadata(&path).map_err(|error| format!("Файл не найден: {error}"))?;
    let limit = max_bytes.unwrap_or(24 * 1024 * 1024);
    if metadata.len() > limit {
        return Err(format!(
            "Файл больше допустимого размера {} МБ",
            limit / 1024 / 1024
        ));
    }
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    let mime = match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/png",
    };
    Ok(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
}

#[tauri::command]
async fn read_scanner_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let permit = network_diagnostics::enter_operation()?;
    let workspace = state.active_workspace()?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        scanner_previews::read(workspace.runtime_root(), Path::new(&path))
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut input = File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = input.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn collect_backup_files(
    source: &Path,
    prefix: &str,
    files: &mut Vec<(PathBuf, String)>,
) -> Result<(), String> {
    if !source
        .try_exists()
        .map_err(|e| format!("Не удалось открыть папку вложений. {e}"))?
    {
        return Ok(());
    }
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_type().is_symlink() {
            return Err("Вместо вложения обнаружена ссылка. Проверьте папку документов.".into());
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|error| error.to_string())?;
        let name = format!(
            "{}/{}",
            prefix,
            relative.to_string_lossy().replace('\\', "/")
        );
        files.push((entry.path().to_path_buf(), name));
    }
    Ok(())
}

struct PartialBackup {
    path: PathBuf,
    committed: bool,
}

impl Drop for PartialBackup {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn create_backup_impl(workspace: &Workspace, module: Option<String>) -> Result<BackupInfo, String> {
    diagnostics::measure(diagnostics::Operation::Backup, || {
        create_backup_with_limits(workspace, module, BACKUP_LIMITS)
    })
}

fn create_backup_with_limits(
    workspace: &Workspace,
    module: Option<String>,
    limits: BackupLimits,
) -> Result<BackupInfo, String> {
    let secret = backup_checks::session_secret(workspace)?;
    write_archive(
        workspace,
        module,
        limits,
        secret.as_ref().map(|s| s.password.as_str()),
    )
}

fn write_archive(
    workspace: &Workspace,
    module: Option<String>,
    limits: BackupLimits,
    password: Option<&str>,
) -> Result<BackupInfo, String> {
    workspace.require_editor()?;
    let _operation = backup_checks::storage_guard(&workspace.root)?;
    let selected_modules: Vec<&str> = match module.as_deref() {
        Some(name) => vec![validated_module(name)?],
        None => MODULES.to_vec(),
    };
    let snapshot_path = workspace
        .runtime_root()
        .join(format!("backup-{}", Uuid::new_v4()));
    fs::create_dir(&snapshot_path).map_err(|error| error.to_string())?;
    let _snapshot = TemporaryDirectory(snapshot_path.clone());
    for name in &selected_modules {
        let source_dir = workspace.root.join(name);
        let snapshot_dir = snapshot_path.join(name);
        fs::create_dir_all(&snapshot_dir).map_err(|error| error.to_string())?;
        let path = database::database_path(&workspace.root, name)?;
        let connection = if path.try_exists().map_err(|e| e.to_string())? {
            open_database_read_only(&workspace.root, name)?
        } else {
            // A new/empty workspace can still lack a module database. Build
            // that empty schema in staging, without modifying production files.
            let empty = snapshot_path.join("empty");
            fs::create_dir_all(empty.join(name)).map_err(|e| e.to_string())?;
            open_database(&empty, name)?
        };
        let snapshot_database = snapshot_dir.join("data.sqlite3");
        connection
            .backup(DatabaseName::Main, &snapshot_database, None)
            .map_err(|error| {
                format!("Не удалось создать согласованный снимок базы {name}: {error}")
            })?;
        // The backup API can retain WAL mode. Normalize only the isolated snapshot
        // before archiving so a read-only restore never needs shared-memory files.
        let snapshot_connection =
            Connection::open(&snapshot_database).map_err(|e| e.to_string())?;
        snapshot_connection
            .pragma_update(None, "journal_mode", "DELETE")
            .map_err(|e| e.to_string())?;
        let integrity: String = snapshot_connection
            .query_row("PRAGMA integrity_check;", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if integrity != "ok" {
            return Err(format!("Снимок базы {name} не прошёл проверку целостности"));
        }
        for entry in WalkDir::new(&source_dir).min_depth(1).follow_links(false) {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_type().is_file()
                || entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("data.sqlite3")
            {
                continue;
            }
            let relative = entry
                .path()
                .strip_prefix(&source_dir)
                .map_err(|error| error.to_string())?;
            let destination = snapshot_dir.join(relative);
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::copy(entry.path(), destination).map_err(|error| error.to_string())?;
        }
    }
    let label = module.as_deref().unwrap_or("all");
    let file_name = format!(
        "sbk-tools-{}-{}-{}.sbkbackup{}",
        label,
        Utc::now().format("%Y%m%d-%H%M%S"),
        Uuid::new_v4().simple(),
        if password.is_some() { ".enc" } else { "" }
    );
    let destination = workspace.root.join("backups").join(&file_name);
    // Plain archive bytes for encrypted backups may only exist in the private
    // local staging directory, never in the shared backup directory.
    let temporary = if password.is_some() {
        snapshot_path.join("staged.sbkbackup")
    } else {
        destination.with_extension("sbkbackup.part")
    };
    let mut partial = PartialBackup {
        path: temporary.clone(),
        committed: false,
    };
    let mut backup_files = Vec::new();
    for name in &selected_modules {
        collect_backup_files(&snapshot_path.join(name), name, &mut backup_files)?;
        collect_backup_files(
            &workspace.root.join("attachments").join(name),
            &format!("attachments/{name}"),
            &mut backup_files,
        )?;
    }
    let mut checksums = BTreeMap::new();
    limits.entries(backup_files.len().saturating_add(1))?;
    let mut unpacked_size = 0;
    for (path, name) in &backup_files {
        let size_bytes = fs::metadata(path).map_err(|error| error.to_string())?.len();
        limits.add_file(&mut unpacked_size, size_bytes, None)?;
        checksums.insert(
            name.clone(),
            BackupFileMeta {
                size_bytes,
                sha256: sha256_file(path)?,
            },
        );
    }
    let manifest = BackupManifest {
        product: "sbk-tools-desktop".to_string(),
        backup_format_version: 2,
        schema_version: SCHEMA_VERSION,
        created_at: Utc::now().to_rfc3339(),
        modules: selected_modules
            .iter()
            .map(|name| (*name).to_string())
            .collect(),
        files: checksums,
    };
    let file = File::create(&temporary).map_err(|error| error.to_string())?;
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?;
    if manifest_bytes.len() as u64 > limits.manifest_bytes {
        return Err(
            "Manifest копии превышает безопасный предел. Создайте отдельные копии разделов.".into(),
        );
    }
    let mut archive = zip::ZipWriter::new(file);
    archive
        .start_file("manifest.json", SimpleFileOptions::default())
        .map_err(|error| error.to_string())?;
    archive
        .write_all(&manifest_bytes)
        .map_err(|error| error.to_string())?;
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (path, name) in backup_files {
        archive
            .start_file(name, options)
            .map_err(|error| error.to_string())?;
        let mut input = File::open(path).map_err(|error| error.to_string())?;
        std::io::copy(&mut input, &mut archive).map_err(|error| error.to_string())?;
    }
    let completed = archive.finish().map_err(|error| error.to_string())?;
    file_sync::sync_file(&completed).map_err(|error| error.to_string())?;
    drop(completed);
    validate_backup_container_with_limits(&temporary, limits)?;
    let mut verified = verify_archive(workspace.runtime_root(), &temporary)?;
    workspace.require_editor()?;
    if let Some(password) = password {
        let encrypted = destination.with_extension("enc.part");
        let mut pending = PartialBackup {
            path: encrypted.clone(),
            committed: false,
        };
        encrypt_backup(&temporary, &encrypted, password)?;
        let decrypted = snapshot_path.join("round-trip.sbkbackup");
        decrypt_backup(&encrypted, &decrypted, password)?;
        if sha256_file(&decrypted)? != verified.sha256 {
            return Err("Зашифрованная копия не прошла проверку восстановления.".into());
        }
        verified.sha256 = sha256_file(&encrypted)?;
        workspace.require_editor()?;
        fs::rename(&encrypted, &destination).map_err(|e| e.to_string())?;
        pending.committed = true;
    } else {
        fs::rename(&temporary, &destination).map_err(|error| error.to_string())?;
        partial.committed = true;
    }
    backup_checks::record(workspace, &destination, &verified)?;
    let size_bytes = fs::metadata(&destination)
        .map_err(|error| error.to_string())?
        .len();
    if let Ok(mut log) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(workspace.root.join("logs").join("backup-restore.log"))
    {
        let message = format!(
            "{} backup completed; scope={}; size={size_bytes}\n",
            Utc::now().to_rfc3339(),
            label
        );
        let _ = log.write_all(message.as_bytes());
        let _ = file_sync::sync_file(&log);
    }
    Ok(BackupInfo {
        path: destination.to_string_lossy().into_owned(),
        file_name,
        size_bytes,
    })
}

#[tauri::command]
fn create_backup(
    state: State<'_, AppState>,
    module: Option<String>,
    automatic_protection: Option<String>,
) -> Result<BackupInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    if let Some(expected) = automatic_protection {
        return backup_checks::scheduled(&state.workspace, &expected);
    }
    create_backup_impl(&state.workspace, module)
}

#[cfg(test)]
fn create_registry_archive_impl(
    workspace: &Workspace,
    module: &str,
    destination: &Path,
    record_ids: Option<&HashSet<String>>,
    attachment_paths: Option<&HashSet<String>>,
) -> Result<BackupInfo, String> {
    publish_registry_archive(
        workspace,
        module,
        destination,
        record_ids,
        attachment_paths,
        &[],
    )
}

fn publish_registry_archive(
    workspace: &Workspace,
    module: &str,
    destination: &Path,
    record_ids: Option<&HashSet<String>>,
    attachment_paths: Option<&HashSet<String>>,
    versions: &[contract_output::Version],
) -> Result<BackupInfo, String> {
    let module = validated_module(module)?;
    if destination.extension().and_then(|value| value.to_str()) != Some("zip") {
        return Err("Архив реестра должен иметь расширение .zip".to_string());
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let connection = open_database_read_only(&workspace.root, module)?;
    let mut statement = connection
        .prepare("SELECT id, title, payload, archived, created_at, updated_at FROM records WHERE archived = 0 ORDER BY title")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], parse_record)
        .map_err(|error| error.to_string())?;
    let mut records = Vec::new();
    let mut contract_sources = contract_release::Sources::new();
    for row in rows {
        let mut record = row.map_err(|error| error.to_string())?;
        if record_ids.is_none_or(|ids| ids.contains(&record.id)) {
            if module == "staff"
                && record_ids.is_some()
                && record
                    .payload
                    .get("disclosureAllowed")
                    .and_then(Value::as_bool)
                    != Some(true)
            {
                return Err(
                    "Изменились разрешения на передачу данных сотрудника. Обновите подбор.".into(),
                );
            }
            if module != "contract-experience"
                && let Some(paths) = attachment_paths
                && let Some(documents) = record
                    .payload
                    .get_mut("documents")
                    .and_then(Value::as_array_mut)
            {
                documents.retain(|document| {
                    document
                        .get("relativePath")
                        .and_then(Value::as_str)
                        .is_some_and(|path| paths.contains(path))
                });
            }
            if module == "staff"
                && record_ids.is_some()
                && record.payload["documents"]
                    .as_array()
                    .is_some_and(|docs| docs.iter().any(|d| d["disclosureBlocked"] == true))
            {
                return Err("Один из документов запрещён для передачи. Измените выбор.".into());
            }
            if module == "staff" && record_ids.is_some() {
                contract_release::prepare_staff(
                    &mut record,
                    records.len() + 1,
                    &mut contract_sources,
                )?;
            }
            if module == "contract-experience" {
                contract_output::verify_selection(&record, versions)?;
                contract_release::prepare(
                    &mut record,
                    records.len() + 1,
                    attachment_paths,
                    &mut contract_sources,
                )?;
            }
            records.push(record);
        }
    }
    if (module == "contract-experience" || (module == "staff" && record_ids.is_some()))
        && (record_ids.is_some_and(|ids| ids.len() != records.len())
            || attachment_paths.is_some_and(|paths| {
                paths.is_empty()
                    || paths
                        .iter()
                        .any(|p| !contract_sources.values().any(|(path, _)| path == p))
            }))
    {
        return Err("Состав подбора изменился. Обновите список и проверьте файлы.".into());
    }
    if records.is_empty() {
        return Err("В выбранном наборе нет записей для экспорта".to_string());
    }

    let temporary = destination.with_extension(format!("{}.zip.part", Uuid::new_v4()));
    let result = (|| {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        archive
            .start_file("README.txt", options)
            .map_err(|error| error.to_string())?;
        let attachment_note = if attachment_paths.is_some() {
            "В records.json и папке attachments находятся только выбранные файлы документов."
        } else {
            "Все прикреплённые документы находятся в папке attachments."
        };
        archive
            .write_all(
                format!(
                    "Экспорт СБК Инструменты. Записи находятся в records.json. {attachment_note}\n"
                )
                .as_bytes(),
            )
            .map_err(|error| error.to_string())?;
        archive
            .start_file("records.json", options)
            .map_err(|error| error.to_string())?;
        archive
            .write_all(
                serde_json::to_string_pretty(&records)
                    .map_err(|error| error.to_string())?
                    .as_bytes(),
            )
            .map_err(|error| error.to_string())?;

        let mut included = HashSet::new();
        for record in &records {
            for relative_path in attachments::managed_paths(&record.payload) {
                let approved = contract_sources.get(&relative_path);
                if approved.is_none()
                    && attachment_paths.is_some_and(|paths| !paths.contains(&relative_path))
                {
                    continue;
                }
                if !included.insert(relative_path.clone()) {
                    continue;
                }
                let relative = Path::new(approved.map_or(&relative_path, |(path, _)| path));
                let parts: Vec<_> = relative.components().collect();
                let valid = parts.len() >= 4
                    && matches!(parts.first(), Some(Component::Normal(value)) if *value == "attachments")
                    && matches!(parts.get(1), Some(Component::Normal(value)) if *value == module)
                    && parts
                        .iter()
                        .all(|part| matches!(part, Component::Normal(_)));
                if !valid {
                    return Err(format!("Некорректный путь вложения: {relative_path}"));
                }
                let source = workspace.root.join(relative);
                if !source.is_file() {
                    return Err(format!("Прикреплённый файл не найден: {relative_path}"));
                }
                let metadata = fs::symlink_metadata(&source).map_err(|error| error.to_string())?;
                let attachments_root = workspace.root.join("attachments").join(module);
                let canonical_root = attachments_root
                    .canonicalize()
                    .map_err(|error| error.to_string())?;
                let canonical_source = source.canonicalize().map_err(|error| error.to_string())?;
                if metadata.file_type().is_symlink()
                    || !canonical_source.starts_with(&canonical_root)
                {
                    return Err(format!(
                        "Символические ссылки во вложениях запрещены: {relative_path}"
                    ));
                }
                archive
                    .start_file(relative_path.replace('\\', "/"), options)
                    .map_err(|error| error.to_string())?;
                let mut input = File::open(source).map_err(|error| error.to_string())?;
                if let Some((_, hash)) = approved {
                    contract_release::copy_verified(&mut input, &mut archive, hash)?;
                } else {
                    std::io::copy(&mut input, &mut archive).map_err(|error| error.to_string())?;
                }
            }
        }
        let completed = archive.finish().map_err(|error| error.to_string())?;
        file_sync::sync_file(&completed).map_err(|error| error.to_string())?;
        drop(completed);
        if module == "contract-experience" {
            workspace.require_editor()?;
            contract_output::verify(&connection, versions, false)?;
        }
        // Atomic publication, including a file created after the save dialog.
        // Do not delete an existing archive to make room for a new one.
        let publication = publication::publish_no_replace(&temporary, destination);
        publication.map_err(|error| format!("Не удалось сохранить архив без замены существующего файла: {error}. Выберите другое имя или локальную папку; прежний архив не изменён."))
    })();
    let _ = fs::remove_file(&temporary);
    result?;
    Ok(BackupInfo {
        path: destination.to_string_lossy().into_owned(),
        file_name: destination
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("export.zip")
            .to_string(),
        size_bytes: fs::metadata(destination)
            .map_err(|error| error.to_string())?
            .len(),
    })
}

#[tauri::command]
fn create_registry_archive(
    state: State<'_, AppState>,
    module: String,
    path: String,
    record_ids: Option<Vec<String>>,
    attachment_paths: Option<Vec<String>>,
    versions: Option<Vec<contract_output::Version>>,
) -> Result<BackupInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    if module == "contract-experience" {
        state.workspace.require_editor()?;
        if record_ids.is_none() {
            return Err("Отметьте договоры для передачи.".into());
        }
    }
    if module == "staff" && record_ids.is_none() {
        return Err("Отметьте сотрудников, чьи данные разрешено передавать.".into());
    }
    let selected = record_ids.map(|values| values.into_iter().collect::<HashSet<_>>());
    let selected_attachments =
        attachment_paths.map(|values| values.into_iter().collect::<HashSet<_>>());
    publish_registry_archive(
        &state.workspace,
        &module,
        &PathBuf::from(path),
        selected.as_ref(),
        selected_attachments.as_ref(),
        versions.as_deref().unwrap_or_default(),
    )
}

const ENCRYPTED_BACKUP_MAGIC: &[u8; 8] = b"SBKENC02";
const MAX_ENCRYPTED_BACKUP_BYTES: u64 = 512 * 1024 * 1024;

fn backup_key(password: &str, salt: &[u8; 16]) -> Result<Zeroizing<[u8; 32]>, String> {
    if password.chars().count() < 10 {
        return Err("Пароль резервной копии должен содержать не менее 10 символов".to_string());
    }
    let mut key = Zeroizing::new([0_u8; 32]);
    Argon2::default()
        .hash_password_into(password.as_bytes(), salt, key.as_mut())
        .map_err(|_| "Не удалось подготовить ключ шифрования".to_string())?;
    Ok(key)
}

fn encrypt_backup(source: &Path, destination: &Path, password: &str) -> Result<(), String> {
    let size = fs::metadata(source)
        .map_err(|error| error.to_string())?
        .len();
    if size == 0 || size > MAX_ENCRYPTED_BACKUP_BYTES {
        return Err("Для шифрования размер копии должен быть от 1 байта до 512 МБ".to_string());
    }
    let plaintext = Zeroizing::new(fs::read(source).map_err(|error| error.to_string())?);
    let mut salt = [0_u8; 16];
    let mut nonce = [0_u8; 24];
    getrandom::fill(&mut salt)
        .map_err(|_| "Не удалось получить криптографическую случайность".to_string())?;
    getrandom::fill(&mut nonce)
        .map_err(|_| "Не удалось получить криптографическую случайность".to_string())?;
    let key = backup_key(password, &salt)?;
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
        .map_err(|_| "Не удалось создать шифратор".to_string())?;
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plaintext.as_slice(),
                aad: ENCRYPTED_BACKUP_MAGIC,
            },
        )
        .map_err(|_| "Не удалось зашифровать резервную копию".to_string())?;
    let mut output = Vec::with_capacity(48 + ciphertext.len());
    output.extend_from_slice(ENCRYPTED_BACKUP_MAGIC);
    output.extend_from_slice(&salt);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&ciphertext);
    atomic_write(destination, &output)
}

fn decrypt_backup(source: &Path, destination: &Path, password: &str) -> Result<(), String> {
    let size = fs::metadata(source)
        .map_err(|error| error.to_string())?
        .len();
    if !(49..=MAX_ENCRYPTED_BACKUP_BYTES + 1024).contains(&size) {
        return Err("Размер зашифрованной копии недопустим".to_string());
    }
    let encrypted = fs::read(source).map_err(|error| error.to_string())?;
    if &encrypted[..8] != ENCRYPTED_BACKUP_MAGIC {
        return Err("Файл не является зашифрованной копией SBK Tools v2".to_string());
    }
    let salt: [u8; 16] = encrypted[8..24]
        .try_into()
        .map_err(|_| "Заголовок копии повреждён".to_string())?;
    let nonce: [u8; 24] = encrypted[24..48]
        .try_into()
        .map_err(|_| "Заголовок копии повреждён".to_string())?;
    let key = backup_key(password, &salt)?;
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
        .map_err(|_| "Не удалось создать дешифратор".to_string())?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &encrypted[48..],
                    aad: ENCRYPTED_BACKUP_MAGIC,
                },
            )
            .map_err(|_| "Неверный пароль или файл резервной копии повреждён".to_string())?,
    );
    atomic_write(destination, plaintext.as_slice())
}

#[tauri::command]
fn create_encrypted_backup(
    state: State<'_, AppState>,
    module: Option<String>,
    password: String,
) -> Result<BackupInfo, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let password = Zeroizing::new(password);
    write_archive(&state.workspace, module, BACKUP_LIMITS, Some(&password))
}

#[tauri::command]
fn set_backup_session_password(
    state: State<'_, AppState>,
    password: String,
    mirror: Option<String>,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно")?;
    backup_checks::session(&state.workspace, Zeroizing::new(password), mirror)
}

#[tauri::command]
fn verify_encrypted_backup(
    state: State<'_, AppState>,
    path: String,
    password: String,
) -> Result<BackupVerification, String> {
    let directory = state
        .workspace
        .runtime_root()
        .join(format!("encrypted-verify-{}", Uuid::new_v4()));
    fs::create_dir(&directory).map_err(|error| error.to_string())?;
    let _temporary = TemporaryDirectory(directory.clone());
    let decrypted = directory.join("backup.sbkbackup");
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно")?;
    let original = Path::new(&path);
    let digest = sha256_file(original)?;
    decrypt_backup(original, &decrypted, &password)?;
    let mut verified = verify_archive(state.workspace.runtime_root(), &decrypted)?;
    if sha256_file(original)? != digest {
        return Err("Файл изменился в процессе проверки.".into());
    }
    verified.sha256 = digest;
    backup_checks::record(&state.workspace, original, &verified)?;
    Ok(verified)
}

#[tauri::command]
fn restore_encrypted_backup(
    state: State<'_, AppState>,
    path: String,
    password: String,
) -> Result<(), String> {
    state.workspace.require_editor()?;
    let directory = state
        .workspace
        .runtime_root()
        .join(format!("encrypted-restore-{}", Uuid::new_v4()));
    fs::create_dir(&directory).map_err(|error| error.to_string())?;
    let _temporary = TemporaryDirectory(directory.clone());
    let decrypted = directory.join("backup.sbkbackup");
    decrypt_backup(Path::new(&path), &decrypted, &password)?;
    restore_backup(state, decrypted.to_string_lossy().into_owned())
}

fn pinned_backups(root: &Path) -> Result<HashSet<String>, String> {
    let directory = root.join("backups");
    let path = directory.join("pinned.json");
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // A missing, never-created index is normal; an unavailable share or
            // directory is not evidence that all backups are unpinned.
            let mut entries = fs::read_dir(&directory).map_err(|e| {
                format!("Список закреплений недоступен; удаление копий запрещено: {e}")
            })?;
            entries
                .next()
                .transpose()
                .map_err(|e| format!("Не удалось подтвердить доступ к закреплениям: {e}"))?;
            return match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashSet::new()),
                _ => Err("Список закреплений изменился при проверке. Повторите операцию; копии не удалены.".into()),
            };
        }
        Err(error) => {
            return Err(format!(
                "Список закреплений недоступен; удаление копий запрещено: {error}"
            ));
        }
    };
    let names: HashSet<String> = serde_json::from_slice(&bytes).map_err(|_| {
        "Список закреплений повреждён; удаление и ротация копий запрещены".to_string()
    })?;
    for name in &names {
        safe_backup_name(name)?;
    }
    Ok(names)
}

fn write_pinned_backups(root: &Path, names: &HashSet<String>) -> Result<(), String> {
    let destination = root.join("backups").join("pinned.json");
    atomic_write(
        &destination,
        serde_json::to_vec_pretty(names)
            .map_err(|error| error.to_string())?
            .as_slice(),
    )
}

fn safe_backup_name(name: &str) -> Result<&str, String> {
    if name.is_empty()
        || name.len() > 240
        || !(name.ends_with(".sbkbackup") || name.ends_with(".sbkbackup.enc"))
        || Path::new(name).components().count() != 1
    {
        return Err("Некорректное имя резервной копии".to_string());
    }
    Ok(name)
}

#[tauri::command]
fn list_backups(state: State<'_, AppState>) -> Result<Vec<BackupListItem>, String> {
    let pinned = pinned_backups(&state.workspace.root)?;
    let mut rows = Vec::new();
    for entry in
        fs::read_dir(state.workspace.root.join("backups")).map_err(|error| error.to_string())?
    {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        if !path.is_file() || !(name.ends_with(".sbkbackup") || name.ends_with(".sbkbackup.enc")) {
            continue;
        }
        let metadata = entry.metadata().map_err(|error| error.to_string())?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let modified = metadata
            .modified()
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        rows.push(BackupListItem {
            path: path.to_string_lossy().into_owned(),
            file_name: file_name.clone(),
            size_bytes: metadata.len(),
            modified_at: chrono::DateTime::<Utc>::from(modified).to_rfc3339(),
            pinned: pinned.contains(&file_name),
        });
    }
    rows.sort_by(|left, right| right.modified_at.cmp(&left.modified_at));
    Ok(rows)
}

#[tauri::command]
fn set_backup_pinned(
    state: State<'_, AppState>,
    file_name: String,
    pinned: bool,
) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let name = safe_backup_name(&file_name)?;
    if !state.workspace.root.join("backups").join(name).is_file() {
        return Err("Резервная копия не найдена".to_string());
    }
    let mut names = pinned_backups(&state.workspace.root)?;
    if pinned {
        names.insert(name.to_string());
    } else {
        names.remove(name);
    }
    write_pinned_backups(&state.workspace.root, &names)
}

#[tauri::command]
fn delete_backup(state: State<'_, AppState>, file_name: String) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let name = safe_backup_name(&file_name)?;
    if pinned_backups(&state.workspace.root)?.contains(name) {
        return Err("Сначала открепите резервную копию".to_string());
    }
    let path = state.workspace.root.join("backups").join(name);
    if path.is_file() {
        fs::remove_file(&path).map_err(|error| error.to_string())?;
        backup_checks::forget(&state.workspace.root, &path);
    }
    Ok(())
}

#[tauri::command]
fn rotate_backups(
    state: State<'_, AppState>,
    keep: usize,
    max_age_days: u64,
) -> Result<usize, String> {
    if !(1..=100).contains(&keep) {
        return Err("Хранить можно от 1 до 100 незакреплённых копий".to_string());
    }
    if !(1..=3650).contains(&max_age_days) {
        return Err("Срок хранения должен быть от 1 до 3650 дней".to_string());
    }
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    let _operation = backup_checks::storage_guard(&state.workspace.root)?;
    rotate_backups_checked(
        &state.workspace.root,
        keep,
        max_age_days,
        state.workspace.runtime_root(),
        || state.workspace.require_editor(),
    )
}

#[cfg(test)]
fn rotate_backups_impl(root: &Path, keep: usize, max_age_days: u64) -> Result<usize, String> {
    rotate_backups_checked(
        root,
        keep,
        max_age_days,
        &root.join("runtime-cache"),
        || Ok(()),
    )
}

fn rotate_backups_checked(
    root: &Path,
    keep: usize,
    max_age_days: u64,
    runtime: &Path,
    authorize: impl Fn() -> Result<(), String>,
) -> Result<usize, String> {
    let pinned = pinned_backups(root)?;
    let mut files = Vec::new();
    // Read every candidate's metadata before deleting anything. A network
    // metadata error must not turn a protected/recent file into an ancient one.
    for entry in fs::read_dir(root.join("backups")).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name.ends_with(".sbkbackup") || name.ends_with(".sbkbackup.enc"))
            || pinned.contains(&name)
        {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            continue;
        }
        let modified = metadata.modified().map_err(|error| error.to_string())?;
        files.push((entry.path(), modified));
    }
    files.sort_by_key(|(_, modified)| std::cmp::Reverse(*modified));
    let mut removed = 0;
    let cutoff = std::time::SystemTime::now()
        .checked_sub(Duration::from_secs(max_age_days * 86_400))
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
    if files.len() <= keep && files.iter().all(|(_, t)| *t >= cutoff) {
        return Ok(0);
    }
    let Some(retain) = backup_checks::retained(root, &files, runtime)? else {
        return Err(
            "Очистка остановлена. Нет подтверждённой полной копии. Проверьте файлы в настройках."
                .into(),
        );
    };
    for (index, (path, modified)) in files.into_iter().enumerate() {
        if (index >= keep || modified < cutoff) && path != retain {
            authorize()?;
            fs::remove_file(&path).map_err(|error| error.to_string())?;
            backup_checks::forget(root, &path);
            removed += 1;
        }
    }
    Ok(removed)
}

#[tauri::command]
fn verify_backup(state: State<'_, AppState>, path: String) -> Result<BackupVerification, String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    let path = Path::new(&path);
    let verified = verify_archive(state.workspace.runtime_root(), path)?;
    backup_checks::record(&state.workspace, path, &verified)?;
    Ok(verified)
}

fn verify_archive(runtime: &Path, path: &Path) -> Result<BackupVerification, String> {
    validate_backup_container(path)?;
    const LIMIT: u64 = BACKUP_LIMITS.unpacked_bytes;
    let archive_size = fs::metadata(path).map_err(|error| error.to_string())?.len();
    if archive_size == 0 || archive_size > LIMIT {
        return Err("Размер резервной копии превышает безопасный предел".to_string());
    }
    let digest = sha256_file(path)?;
    let mut archive = zip::ZipArchive::new(File::open(path).map_err(|error| error.to_string())?)
        .map_err(|_| "Файл не является резервной копией СБК".to_string())?;
    BACKUP_LIMITS.entries(archive.len())?;
    let manifest: BackupManifest = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|_| "В резервной копии нет manifest.json".to_string())?;
        if entry.size() > BACKUP_LIMITS.manifest_bytes {
            return Err("Manifest превышает безопасный предел".to_string());
        }
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        serde_json::from_str(&text).map_err(|_| "Manifest повреждён".to_string())?
    };
    if manifest.product != "sbk-tools-desktop"
        || manifest.backup_format_version != 2
        || manifest.schema_version > SCHEMA_VERSION
    {
        return Err("Версия или тип резервной копии несовместимы".to_string());
    }
    let modules: HashSet<String> = manifest.modules.iter().cloned().collect();
    if modules.len() != manifest.modules.len()
        || modules
            .iter()
            .any(|module| validated_module(module).is_err())
    {
        return Err("Manifest содержит неизвестные или повторяющиеся разделы".to_string());
    }
    let stage_path = runtime.join(format!("verify-backup-{}", Uuid::new_v4()));
    fs::create_dir(&stage_path).map_err(|error| error.to_string())?;
    let _stage = TemporaryDirectory(stage_path.clone());
    let mut unpacked = 0_u64;
    let mut found = HashSet::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if entry.is_dir() || entry.name() == "manifest.json" {
            continue;
        }
        let relative = entry
            .enclosed_name()
            .ok_or_else(|| "Опасный путь внутри архива".to_string())?;
        if !valid_archive_path(&relative, &modules) {
            return Err("Недопустимый путь внутри резервной копии".to_string());
        }
        let name = relative.to_string_lossy().replace('\\', "/");
        if !found.insert(name.clone()) {
            return Err("Повторяющийся путь внутри резервной копии".to_string());
        }
        BACKUP_LIMITS.add_file(&mut unpacked, entry.size(), Some(entry.compressed_size()))?;
        let expected = manifest
            .files
            .get(&name)
            .ok_or_else(|| format!("Файл {name} не объявлен в manifest"))?;
        if entry.size() != expected.size_bytes {
            return Err(format!("Размер файла {name} не совпадает"));
        }
        let destination = stage_path.join(&relative);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut output = File::create(&destination).map_err(|error| error.to_string())?;
        std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        file_sync::sync_file(&output).map_err(|error| error.to_string())?;
        if sha256_file(&destination)? != expected.sha256 {
            return Err(format!("Контрольная сумма файла {name} не совпадает"));
        }
    }
    if found.len() != manifest.files.len() {
        return Err("Состав резервной копии не совпадает с manifest".to_string());
    }
    validate_sqlite_files(&stage_path, &manifest.modules)?;
    let inventory = backup_checks::inventory(&stage_path, &manifest)?;
    if sha256_file(path)? != digest {
        return Err("Файл изменился в процессе проверки.".into());
    }
    Ok(BackupVerification {
        records: inventory.records,
        missing_links: inventory.missing.values().sum(),
        missing_by_module: inventory.missing,
        attachments: found
            .iter()
            .filter(|n| n.starts_with("attachments/"))
            .count(),
        sha256: digest,
        created_at: manifest.created_at,
        modules: manifest.modules,
        files: found.len(),
        unpacked_bytes: unpacked,
    })
}

fn valid_archive_path(path: &Path, modules: &HashSet<String>) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.len() != path.components().count() || parts.is_empty() {
        return false;
    }
    if parts[0] == "manifest.json" {
        return parts.len() == 1;
    }
    if parts[0] == "attachments" {
        return parts.len() >= 3 && modules.contains(&parts[1]);
    }
    modules.contains(&parts[0]) && parts.len() >= 2
}

struct TemporaryDirectory(PathBuf);

impl Drop for TemporaryDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn validate_sqlite_files(stage: &Path, modules: &[String]) -> Result<(), String> {
    for module in modules {
        let database = stage.join(module).join("data.sqlite3");
        if !database.is_file() {
            return Err(format!(
                "В резервной копии отсутствует база раздела {module}"
            ));
        }
        let connection =
            Connection::open_with_flags(&database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|_| format!("База раздела {module} повреждена"))?;
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        validate_restore_schema(&connection, module, version)?;
        let violation: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if violation {
            return Err(format!("Нарушены связи базы раздела {module}"));
        }
        let result: String = connection
            .query_row("PRAGMA integrity_check;", [], |row| row.get(0))
            .map_err(|_| format!("База раздела {module} не прошла проверку"))?;
        if result != "ok" {
            return Err(format!("База раздела {module} повреждена: {result}"));
        }
    }
    Ok(())
}

#[tauri::command]
fn restore_backup(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let _maintenance = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище временно недоступно".to_string())?;
    state.workspace.require_editor()?;
    restore_backup_impl(&state.workspace, Path::new(&path))
}

fn restore_backup_impl(workspace: &Workspace, path: &Path) -> Result<(), String> {
    restore_with_capacity(workspace, path, |root| fs2::available_space(root))
}

fn restore_with_capacity(
    workspace: &Workspace,
    path: &Path,
    capacity: impl FnOnce(&Path) -> std::io::Result<u64>,
) -> Result<(), String> {
    validate_backup_container(path)?;
    const MAX_BACKUP_BYTES: u64 = BACKUP_LIMITS.unpacked_bytes;
    const MAX_MANIFEST_BYTES: u64 = BACKUP_LIMITS.manifest_bytes;
    let archive_size = fs::metadata(path)
        .map_err(|error| format!("Не удалось проверить резервную копию: {error}"))?
        .len();
    if archive_size == 0 || archive_size > MAX_BACKUP_BYTES {
        return Err("Размер файла резервной копии превышает безопасный предел".to_string());
    }
    let file =
        File::open(path).map_err(|error| format!("Не удалось открыть резервную копию: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|_| "Файл не является резервной копией СБК".to_string())?;
    let manifest: BackupManifest = {
        let mut manifest_file = archive
            .by_name("manifest.json")
            .map_err(|_| "В резервной копии нет manifest.json".to_string())?;
        if manifest_file.size() > MAX_MANIFEST_BYTES {
            return Err("Manifest резервной копии превышает безопасный предел".to_string());
        }
        let mut text = String::new();
        manifest_file
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        serde_json::from_str(&text)
            .map_err(|_| "Manifest резервной копии повреждён или устарел".to_string())?
    };
    if manifest.product != "sbk-tools-desktop" {
        return Err("Выбран файл другого приложения".to_string());
    }
    if manifest.backup_format_version != 2 || manifest.schema_version > SCHEMA_VERSION {
        return Err("Резервная копия создана более новой версией приложения".to_string());
    }
    let modules: HashSet<String> = manifest.modules.iter().cloned().collect();
    if modules.is_empty()
        || modules.len() != manifest.modules.len()
        || modules
            .iter()
            .any(|module| validated_module(module).is_err())
    {
        return Err("Manifest содержит неизвестные или повторяющиеся разделы".to_string());
    }
    const MAX_BACKUP_ENTRIES: usize = BACKUP_LIMITS.entries;
    if archive.len() > MAX_BACKUP_ENTRIES {
        return Err("В резервной копии слишком много файлов".to_string());
    }
    let mut declared_size = 0_u64;
    let mut declared_names = HashSet::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if entry.is_dir() || entry.name() == "manifest.json" {
            continue;
        }
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| "Опасный путь внутри архива".to_string())?;
        if !valid_archive_path(&enclosed, &modules) {
            return Err("Недопустимый путь внутри резервной копии".to_string());
        }
        let name = enclosed.to_string_lossy().replace('\\', "/");
        if !declared_names.insert(name) {
            return Err("Резервная копия содержит повторяющийся путь".to_string());
        }
        BACKUP_LIMITS.add_file(
            &mut declared_size,
            entry.size(),
            Some(entry.compressed_size()),
        )?;
    }
    let required_space = declared_size.saturating_mul(2).saturating_add(archive_size);
    let available = capacity(&workspace.root)
        .map_err(|error| format!("Не удалось проверить доступность хранилища. {error}"))?;
    if available < required_space {
        return Err("Недостаточно свободного места для безопасного восстановления".to_string());
    }
    let stage_parent = workspace
        .root
        .parent()
        .ok_or_else(|| "Не удалось выбрать staging-каталог".to_string())?;
    let stage_path = stage_parent.join(format!(".sbk-tools-restore-{}", Uuid::new_v4()));
    fs::create_dir(&stage_path).map_err(|error| error.to_string())?;
    let mut stage = backup_restore::RestoreStage::new(stage_path.clone(), &workspace.root);
    let mut total_size = 0_u64;
    let mut extracted = BTreeMap::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if entry.is_dir() || entry.name() == "manifest.json" {
            continue;
        }
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| "Опасный путь внутри архива".to_string())?;
        if !valid_archive_path(&enclosed, &modules) {
            return Err("Недопустимый путь внутри резервной копии".to_string());
        }
        BACKUP_LIMITS.add_file(&mut total_size, entry.size(), Some(entry.compressed_size()))?;
        let name = enclosed.to_string_lossy().replace('\\', "/");
        if extracted.contains_key(&name) {
            return Err("Резервная копия содержит повторяющийся путь".to_string());
        }
        let destination = stage_path.join(&enclosed);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut output = File::create(&destination).map_err(|error| error.to_string())?;
        std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        file_sync::sync_file(&output).map_err(|error| error.to_string())?;
        extracted.insert(
            name.clone(),
            BackupFileMeta {
                size_bytes: entry.size(),
                sha256: sha256_file(&destination)?,
            },
        );
    }
    if extracted.len() != manifest.files.len() {
        return Err("Состав резервной копии не совпадает с manifest".to_string());
    }
    for (name, expected) in &manifest.files {
        let actual = extracted
            .get(name)
            .ok_or_else(|| format!("В резервной копии отсутствует {name}"))?;
        if actual.size_bytes != expected.size_bytes || actual.sha256 != expected.sha256 {
            return Err(format!("Контрольная сумма файла {name} не совпадает"));
        }
    }
    validate_sqlite_files(&stage_path, &manifest.modules)?;

    let inventory = backup_checks::inventory(&stage_path, &manifest)?;
    let missing: usize = inventory.missing.values().sum();
    if missing > 0 {
        return Err(format!(
            "Не удалось подтвердить вложения ({missing}). Восстановление отменено до замены данных."
        ));
    }

    // Reading and unpacking a large network archive may outlive our lease.
    // Reconfirm ownership before snapshotting and before the first live swap.
    workspace.require_editor()?;
    let safety_backup = create_backup_impl(workspace, None)?;
    let rollback_root = stage_path.join("rollback");
    fs::create_dir(&rollback_root).map_err(|error| error.to_string())?;
    let mut replacements = Vec::new();
    for module in &manifest.modules {
        for relative in [
            PathBuf::from(module),
            PathBuf::from("attachments").join(module),
        ] {
            let staged = stage_path.join(&relative);
            fs::create_dir_all(&staged).map_err(|error| error.to_string())?;
            let target = workspace.root.join(&relative);
            let rollback = rollback_root.join(&relative);
            if let Some(parent) = rollback.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            replacements.push((staged, target, rollback));
        }
    }
    workspace.require_editor()?;
    if let Err(error) = stage.install(replacements, &safety_backup.path) {
        // A failed rollback leaves its recovery claim in place. Drop edit
        // access immediately, even before the next status refresh or write.
        workspace.recheck_after_failed_restore();
        return Err(error);
    }
    let message = format!(
        "{} restore completed; safety backup: {}\n",
        Utc::now().to_rfc3339(),
        safety_backup.file_name
    );
    if let Ok(mut log) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(workspace.root.join("logs").join("backup-restore.log"))
    {
        let _ = log.write_all(message.as_bytes());
        let _ = file_sync::sync_file(&log);
    }
    drop(stage);
    Ok(())
}

fn scanner_worker_command() -> Result<(Command, bool), String> {
    if let Some(path) = std::env::var_os("SBK_SCANNER_WORKER") {
        return Ok((Command::new(path), false));
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let binary_name = if cfg!(windows) {
        "sbk-scanner-worker.exe"
    } else {
        "sbk-scanner-worker"
    };
    let candidates = vec![
        executable
            .parent()
            .unwrap_or(Path::new("."))
            .join(binary_name),
    ];
    #[cfg(target_os = "macos")]
    let mut candidates = candidates;
    #[cfg(target_os = "macos")]
    if let Some(resources) = executable
        .ancestors()
        .find(|path| path.ends_with("Contents/MacOS"))
    {
        candidates.push(
            resources
                .parent()
                .unwrap_or(resources)
                .join("Resources")
                .join(binary_name),
        );
    }
    if let Some(path) = candidates.into_iter().find(|path| path.is_file()) {
        return Ok((Command::new(path), true));
    }
    let python = if cfg!(windows) { "python" } else { "python3" };
    let mut command = Command::new(python);
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scanner-worker/src");
    command.env("PYTHONPATH", source);
    command.arg("-m").arg("scandocument.worker_cli");
    Ok((command, false))
}

fn verify_runtime_file(path: &Path, expected: &RuntimeFileMeta) -> Result<(), String> {
    let metadata = fs::metadata(path)
        .map_err(|_| format!("Обязательный компонент {} отсутствует", path.display()))?;
    if !metadata.is_file() || metadata.len() != expected.size_bytes {
        return Err(format!(
            "Размер компонента {} не совпадает с релизом",
            path.display()
        ));
    }
    if sha256_file(path)? != expected.sha256 {
        return Err(format!(
            "Компонент {} был изменён и не будет запущен",
            path.display()
        ));
    }
    Ok(())
}

// Overlap hashing with local file I/O, but leave CPU for the foreground UI.
// The two lanes are disjoint, both must succeed, and nothing persists across launches.
fn verify_runtime_resources(
    resources: &Path,
    files: &BTreeMap<String, RuntimeFileMeta>,
    parallel: bool,
) -> Result<(), String> {
    let check = |start, stride| {
        for (relative, expected) in files.iter().skip(start).step_by(stride) {
            let path = Path::new(relative);
            if path
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
            {
                return Err("Встроенный manifest содержит опасный путь".to_string());
            }
            verify_runtime_file(&resources.join(path), expected)?;
        }
        Ok(())
    };
    if !parallel {
        return check(0, 1);
    }
    thread::scope(|scope| {
        let Ok(other) = thread::Builder::new().spawn_scoped(scope, || check(1, 2)) else {
            return check(0, 1);
        };
        let first = check(0, 2);
        let second = other
            .join()
            .map_err(|_| "Проверка компонентов была прервана")?;
        first.and(second)
    })
}

const ENGINE_RELATIVE: &str = if cfg!(windows) {
    "engine/sbk-document-engine.exe"
} else {
    "engine/sbk-document-engine"
};

// Use the immutable distribution built by Nuitka, never a writable extraction
// cache or a directory discovered by searching the user's machine.
fn packaged_program(
    worker: &Path,
    resources: &Path,
    files: &BTreeMap<String, RuntimeFileMeta>,
) -> Result<PathBuf, String> {
    if !files.keys().any(|name| name.starts_with("engine/")) {
        return Ok(worker.to_owned()); // Previous manifests only have the compatibility sidecar.
    }
    let damaged = "Состав встроенного модуля обработки отличается от поставки";
    if !files.contains_key(ENGINE_RELATIVE) {
        return Err(damaged.into());
    }
    for item in WalkDir::new(resources.join("engine")).follow_root_links(false) {
        let entry = item.map_err(|_| damaged)?;
        let ty = entry.file_type();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if entry.metadata().map_err(|_| damaged)?.file_attributes() & 0x400 != 0 {
                return Err(damaged.into());
            }
        }
        if ty.is_dir() {
            continue;
        }
        let name = entry
            .path()
            .strip_prefix(resources)
            .map_err(|_| damaged)?
            .to_str()
            .ok_or(damaged)?
            .replace('\\', "/");
        if !ty.is_file() || !files.contains_key(&name) {
            return Err(damaged.into());
        }
    }
    Ok(resources.join(ENGINE_RELATIVE))
}

fn verify_packaged_runtime(worker: &Path, runtime_root: &Path) -> Result<PathBuf, String> {
    let verified = RUNTIME_VERIFICATION
        .get_or_init(|| {
            diagnostics::measure(diagnostics::Operation::RuntimeVerification, || {
                let manifest: RuntimeManifest = serde_json::from_str(TRUSTED_RUNTIME_MANIFEST)
                    .map_err(|_| "Встроенный manifest компонентов повреждён".to_string())?;
                if manifest.schema_version != 1 || manifest.resources.is_empty() {
                    return Err(
                        "Встроенный manifest компонентов имеет неизвестную версию".to_string()
                    );
                }
                verify_runtime_file(worker, &manifest.worker)?;
                let program =
                    packaged_program(worker, &runtime_root.join("resources"), &manifest.resources)?;
                verify_runtime_resources(
                    &runtime_root.join("resources"),
                    &manifest.resources,
                    thread::available_parallelism().is_ok_and(|count| count.get() >= 4),
                )?;
                Ok(VerifiedRuntime {
                    worker: worker.to_owned(),
                    runtime: runtime_root.to_owned(),
                    program,
                })
            })
        })
        .as_ref()
        .map_err(Clone::clone)?;
    if verified.worker != worker || verified.runtime != runtime_root {
        return Err("Расположение модуля изменилось. Перезапустите приложение.".into());
    }
    Ok(verified.program.clone())
}

fn scanner_runtime_candidates(resource_dir: Option<&Path>, executable: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("scanner-runtime"));
    }
    if let Some(executable_dir) = executable.parent() {
        candidates.push(executable_dir.join("scanner-runtime"));
        if executable_dir
            .file_name()
            .is_some_and(|name| name == "MacOS")
            && let Some(contents_dir) = executable_dir.parent()
        {
            candidates.push(contents_dir.join("Resources").join("scanner-runtime"));
        }
    }
    candidates.dedup();
    candidates
}

fn scanner_runtime_root(app: &AppHandle) -> Option<PathBuf> {
    let resource_dir = app.path().resource_dir().ok();
    let executable = std::env::current_exe().ok()?;
    scanner_runtime_candidates(resource_dir.as_deref(), &executable)
        .into_iter()
        .find(|candidate| candidate.join("resources").is_dir())
}

fn start_runtime_verification(app: &AppHandle) {
    let Ok((command, true)) = scanner_worker_command() else {
        return;
    };
    let Some(runtime) = scanner_runtime_root(app) else {
        return;
    };
    let worker = PathBuf::from(command.get_program());
    thread::spawn(move || {
        let _ = verify_packaged_runtime(&worker, &runtime);
    });
}

#[cfg(unix)]
fn configure_scanner_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(unix))]
fn configure_scanner_process_group(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

fn terminate_scanner_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut taskkill = Command::new("taskkill");
        taskkill
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = taskkill.status();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        thread::sleep(Duration::from_millis(40));
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-KILL", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

struct ScannerJobGuard {
    jobs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    job_id: String,
    config_path: PathBuf,
    preview_outputs: Vec<PathBuf>,
    keep_outputs: bool,
}

impl Drop for ScannerJobGuard {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(&self.job_id);
        }
        let _ = fs::remove_file(&self.config_path);
        if !self.keep_outputs {
            for path in &self.preview_outputs {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn validate_scanner_result(operation: &str, event: &Value) -> Result<(), String> {
    let expected_type = match operation {
        "preview" => "preview",
        "preparePreview" => "prepared",
        "extract" => "extraction",
        _ => "complete",
    };
    if event.get("type").and_then(Value::as_str) != Some(expected_type) {
        return Err("Worker вернул незавершённый результат".to_string());
    }
    if event.get("protocolVersion").and_then(Value::as_i64) != Some(2) {
        return Err("Worker вернул несовместимую версию протокола".to_string());
    }
    if matches!(
        operation,
        "inspectRebidWorkbook" | "generateRebidWorkbooks" | "checkSubmission" | "captureSubmission"
    ) {
        let (field, limit) = match operation {
            "inspectRebidWorkbook" => ("sheets", 1_000),
            "generateRebidWorkbooks" => ("outputPaths", 20),
            "captureSubmission" => ("documents", 2),
            _ => ("findings", 501),
        };
        return event
            .get(field)
            .and_then(Value::as_array)
            .filter(|entries| entries.len() <= limit)
            .map(|_| ())
            .ok_or_else(|| "Не удалось прочитать результат обработки заявки".to_string());
    }
    if operation == "convert" {
        return event
            .get("outputPaths")
            .and_then(Value::as_array)
            .filter(|paths| {
                (1..=5_000).contains(&paths.len()) && paths.iter().all(Value::is_string)
            })
            .map(|_| ())
            .ok_or_else(|| "Worker не вернул список файлов после конвертации".to_string());
    }
    if operation == "preparePreview" {
        let previews = event
            .get("previews")
            .and_then(Value::as_array)
            .filter(|entries| (1..=3).contains(&entries.len()))
            .ok_or_else(|| {
                "Worker вернул неверное количество подготовленных страниц".to_string()
            })?;
        let fingerprint = event
            .get("sourceFingerprint")
            .and_then(Value::as_str)
            .unwrap_or("");
        let page_count = event.get("pageCount").and_then(Value::as_u64).unwrap_or(0);
        if fingerprint.len() != 64
            || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !(1..=5_000).contains(&page_count)
        {
            return Err("Worker вернул некорректный индекс документа".to_string());
        }
        let mut seen = std::collections::HashSet::new();
        for preview in previews {
            let index = preview
                .get("pageIndex")
                .and_then(Value::as_u64)
                .unwrap_or(u64::MAX);
            if index >= page_count
                || !seen.insert(index)
                || preview.get("sourceFingerprint").and_then(Value::as_str) != Some(fingerprint)
                || preview.get("pageCount").and_then(Value::as_u64) != Some(page_count)
            {
                return Err("Worker вернул несовместимые страницы документа".to_string());
            }
            validate_scanner_result("preview", preview)?;
        }
        return Ok(());
    }
    if operation == "extract" {
        let sha256 = event.get("sha256").and_then(Value::as_str).unwrap_or("");
        let mime = event.get("mimeType").and_then(Value::as_str).unwrap_or("");
        let fragments = event.get("fragments").and_then(Value::as_array);
        if sha256.len() != 64
            || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !matches!(
                mime,
                "application/pdf"
                    | "image/jpeg"
                    | "image/png"
                    | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            )
            || fragments.is_none_or(|entries| entries.len() > 50_000)
        {
            return Err("Worker вернул некорректный результат извлечения".to_string());
        }
        return Ok(());
    }
    let output = event
        .get("outputPath")
        .and_then(Value::as_str)
        .ok_or_else(|| "Worker не указал итоговый файл".to_string())?;
    let metadata =
        fs::metadata(output).map_err(|_| "Worker не создал итоговый файл".to_string())?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err("Worker создал пустой итоговый файл".to_string());
    }
    let mut magic = [0_u8; 8];
    let count = File::open(output)
        .and_then(|mut file| file.read(&mut magic))
        .map_err(|error| format!("Не удалось проверить итоговый файл: {error}"))?;
    let valid = if operation == "preview" {
        count == magic.len() && magic == [137, 80, 78, 71, 13, 10, 26, 10]
    } else {
        count >= 5 && &magic[..5] == b"%PDF-"
    };
    if !valid {
        return Err("Worker создал файл неверного формата".to_string());
    }
    Ok(())
}

fn validate_preview_output_paths(event: &Value, owned_paths: &[PathBuf]) -> Result<(), String> {
    let pages: Vec<&Value> = if event.get("type").and_then(Value::as_str) == Some("prepared") {
        event
            .get("previews")
            .and_then(Value::as_array)
            .ok_or_else(|| "Worker не вернул подготовленные страницы".to_string())?
            .iter()
            .collect()
    } else {
        vec![event]
    };
    let mut seen = std::collections::HashSet::new();
    for page in pages {
        for field in ["outputPath", "originalPath"] {
            let path = page
                .get(field)
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .ok_or_else(|| "Worker не указал файл предпросмотра".to_string())?;
            if !owned_paths.contains(&path) || !seen.insert(path.clone()) {
                return Err(
                    "Worker вернул посторонний или повторный файл предпросмотра".to_string()
                );
            }
            let mut magic = [0_u8; 8];
            File::open(path)
                .and_then(|mut file| file.read_exact(&mut magic))
                .map_err(|_| "Worker не создал файл предпросмотра".to_string())?;
            if magic != [137, 80, 78, 71, 13, 10, 26, 10] {
                return Err("Worker создал файл предпросмотра неверного формата".to_string());
            }
        }
    }
    if seen.len() != owned_paths.len() {
        return Err("Worker подготовил не все запрошенные страницы".to_string());
    }
    Ok(())
}

fn validated_search_attachment(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let parts: Vec<_> = relative.split('/').collect();
    if parts.len() < 4
        || parts[0] != "attachments"
        || relative.contains([':', '\\', '\0'])
        || parts.iter().any(|part| matches!(*part, "" | "." | ".."))
    {
        return Err("Некорректный путь документа для поиска".to_string());
    }
    validated_module(parts[1])?;
    let canonical_root = root.canonicalize().map_err(|_| "Папка недоступна")?;
    let path = canonical_root.join(relative);
    let authorized = authorized_document_path(&canonical_root, &path)?;
    if path != authorized {
        return Err("Поиск по ссылкам на другие файлы недоступен".to_string());
    }
    Ok(authorized)
}

// A hit conveys no text or permission. Search resolves the current attachment
// first. Procurement uses this only to skip an identical, already stored version.
fn unchanged_extraction(
    path: &Path,
    candidates: &[Value],
    cancellation: &AtomicBool,
) -> Result<Option<Value>, String> {
    if candidates.is_empty() || candidates.len() > 4096 {
        return Ok(None);
    }
    let mut input = File::open(path).map_err(|_| "Документ недоступен")?;
    let before = input.metadata().map_err(|_| "Документ недоступен")?;
    if !before.is_file() || before.len() > 100 * 1024 * 1024 {
        return Ok(None);
    }
    let mut digest = Sha256::new();
    let mut bytes = 0u64;
    let mut buffer = [0u8; 65536];
    loop {
        if cancellation.load(Ordering::Acquire) {
            return Err("Проверка документа отменена.".into());
        }
        let count = input
            .read(&mut buffer)
            .map_err(|_| "Ошибка чтения документа")?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        if bytes > before.len() {
            return Ok(None);
        }
        digest.update(&buffer[..count]);
    }
    let hash = format!("{:x}", digest.finalize());
    let after = path.metadata().map_err(|_| "Документ недоступен")?;
    if bytes != before.len()
        || after.len() != bytes
        || before
            .modified()
            .ok()
            .is_none_or(|t| after.modified().ok() != Some(t))
        || !candidates.iter().any(|v| v.as_str() == Some(hash.as_str()))
    {
        return Ok(None);
    }
    Ok(Some(
        serde_json::json!({"protocolVersion":2, "type":"extraction", "unchanged":true, "sha256":hash, "fragments":[]}),
    ))
}

fn run_scanner_worker(
    app: AppHandle,
    workspace: Arc<Workspace>,
    jobs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    job_id: String,
    cancellation: Arc<AtomicBool>,
    operation: String,
    mut config: Value,
) -> Result<Value, String> {
    if cancellation.load(Ordering::Relaxed) {
        return Err("Обработка отменена. Исходный документ не изменён.".to_string());
    }
    if !matches!(
        operation.as_str(),
        "preview"
            | "preparePreview"
            | "process"
            | "merge"
            | "convert"
            | "extract"
            | "inspectRebidWorkbook"
            | "generateRebidWorkbooks"
            | "checkSubmission"
            | "captureSubmission"
            | "anonymizePdf"
    ) {
        return Err("Неизвестная операция сканера".to_string());
    }
    if config.get("protocolVersion").and_then(Value::as_i64) != Some(2) {
        return Err("Версия протокола сканера несовместима с приложением".to_string());
    }
    Uuid::parse_str(&job_id).map_err(|_| "Некорректный идентификатор задачи".to_string())?;
    if operation == "extract" && config.get("searchAttachment").is_some() {
        let relative = config["searchAttachment"]
            .as_str()
            .ok_or("Не указан документ для поиска")?;
        let path = validated_search_attachment(&workspace.root, relative)?;
        if let Some(expected) = config.get("knownSha256").filter(|v| v.is_string())
            && let Some(hit) =
                unchanged_extraction(&path, std::slice::from_ref(expected), &cancellation)?
        {
            return Ok(hit);
        }
        config = serde_json::json!({
            "protocolVersion": 2,
            "inputPath": path,
            "knownSha256": config.get("knownSha256"),
            "searchOcr": config.get("searchOcr").and_then(Value::as_bool) == Some(true),
        });
    }
    let input = config
        .get("inputPath")
        .and_then(Value::as_str)
        .ok_or_else(|| "Не выбран исходный документ".to_string())?
        .to_owned();
    let source_path = Path::new(&input);
    if !(source_path.is_file()
        || matches!(operation.as_str(), "checkSubmission" | "captureSubmission")
            && source_path.is_dir())
    {
        return Err("Исходный файл или папка не найдены".to_string());
    }
    if operation == "extract"
        && config["searchOcr"] == true
        && config["selectedSheets"].is_null()
        && config["includeHiddenSheets"] != true
        && let Some(candidates) = config
            .as_object_mut()
            .and_then(|cfg| cfg.remove("skipBidHashes"))
    {
        workspace.require_editor()?;
        if let Some(hit) = unchanged_extraction(
            source_path,
            candidates.as_array().ok_or("Неверные версии")?,
            &cancellation,
        )? {
            return Ok(hit);
        }
    }
    let merge_inputs = if operation == "merge" {
        let values = config
            .get("inputPaths")
            .and_then(Value::as_array)
            .ok_or_else(|| "Не выбраны документы для объединения".to_string())?;
        if !(2..=100).contains(&values.len()) {
            return Err("Для объединения выберите от 2 до 100 документов".to_string());
        }
        let mut paths = Vec::with_capacity(values.len());
        for value in values {
            let path = value
                .as_str()
                .map(PathBuf::from)
                .ok_or_else(|| "Некорректный путь документа для объединения".to_string())?;
            if !path.is_file() {
                return Err(format!(
                    "Документ для объединения не найден: {}",
                    path.display()
                ));
            }
            paths.push(path);
        }
        if let Some(order) = config.get("mergePageOrder") {
            let entries = order
                .as_array()
                .ok_or_else(|| "Некорректный порядок страниц объединения".to_string())?;
            if entries.is_empty() || entries.len() > 5_000 {
                return Err("Порядок объединения должен содержать от 1 до 5000 страниц".to_string());
            }
            for (position, entry) in entries.iter().enumerate() {
                let source_index = entry
                    .get("sourceIndex")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        format!("Некорректный исходный файл для страницы {}", position + 1)
                    })?;
                let page_index = entry
                    .get("pageIndex")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| format!("Некорректный номер страницы {}", position + 1))?;
                if source_index as usize >= paths.len() || page_index >= 5_000 {
                    return Err(format!(
                        "Порядок объединения содержит недопустимую страницу {}",
                        position + 1
                    ));
                }
            }
        }
        Some(paths)
    } else {
        None
    };
    let prepared_indices = if operation == "preparePreview" {
        let indices = config
            .get("pageIndices")
            .and_then(Value::as_array)
            .filter(|values| (1..=3).contains(&values.len()))
            .ok_or_else(|| "Для подготовки выберите от 1 до 3 страниц".to_string())?;
        let mut seen = std::collections::HashSet::new();
        for index in indices {
            let value = index
                .as_u64()
                .filter(|value| *value < 5_000)
                .ok_or_else(|| "Некорректный номер подготавливаемой страницы".to_string())?;
            if !seen.insert(value) {
                return Err("Подготавливаемые страницы не должны повторяться".to_string());
            }
        }
        Some(indices.len())
    } else {
        None
    };
    let mut preview_outputs = Vec::new();
    // The backend chooses the cache; a frontend-supplied directory must never
    // redirect processing to another workspace or an arbitrary user folder.
    config
        .as_object_mut()
        .ok_or("Некорректные настройки сканера")?
        .remove("previewCacheDir");
    if matches!(
        operation.as_str(),
        "preview" | "preparePreview" | "process" | "merge" | "convert"
    ) {
        let source_cache = workspace.runtime_root().join("scanner-source-cache");
        fs::create_dir_all(&source_cache).map_err(|error| error.to_string())?;
        config["previewCacheDir"] = Value::String(source_cache.to_string_lossy().into_owned());
    }
    if operation == "preview" || operation == "preparePreview" {
        let preview_dir = workspace.runtime_root().join("previews");
        fs::create_dir_all(&preview_dir).map_err(|error| error.to_string())?;
        let outputs: Vec<PathBuf> = (0..prepared_indices.unwrap_or(1))
            .map(|index| preview_dir.join(format!("{job_id}-{index}.png")))
            .collect();
        if prepared_indices.is_some() {
            config["outputPaths"] = serde_json::json!(outputs);
        } else {
            config["outputPath"] = Value::String(outputs[0].to_string_lossy().into_owned());
        }
        for output in outputs {
            preview_outputs.push(output.with_file_name(format!(
                "{}.original.png",
                output.file_stem().unwrap_or_default().to_string_lossy()
            )));
            preview_outputs.push(output);
        }
    } else if operation == "process" || operation == "merge" || operation == "anonymizePdf" {
        let output = config
            .get("outputPath")
            .and_then(Value::as_str)
            .ok_or_else(|| "Не выбран путь итогового PDF".to_string())?;
        let output_path = Path::new(output);
        let overwrites_source = if let Some(inputs) = &merge_inputs {
            inputs.iter().any(|input| {
                input.canonicalize().ok() == output_path.canonicalize().ok() && output_path.exists()
            })
        } else {
            Path::new(&input).canonicalize().ok() == output_path.canonicalize().ok()
                && output_path.exists()
        };
        if overwrites_source {
            return Err("Исходный документ нельзя перезаписать".to_string());
        }
    }
    let preview_output = if operation == "preview" {
        config
            .get("outputPath")
            .and_then(Value::as_str)
            .map(PathBuf::from)
    } else {
        None
    };
    let config_path = workspace
        .runtime_root()
        .join(format!("scanner-{job_id}.json"));
    atomic_write(
        &config_path,
        serde_json::to_string(&config)
            .map_err(|error| error.to_string())?
            .as_bytes(),
    )?;
    let mut guard = ScannerJobGuard {
        jobs: jobs.clone(),
        job_id: job_id.clone(),
        config_path: config_path.clone(),
        preview_outputs,
        keep_outputs: false,
    };
    let (mut command, packaged_worker) = scanner_worker_command()?;
    let runtime_root = scanner_runtime_root(&app);
    if packaged_worker {
        let runtime = runtime_root
            .as_deref()
            .ok_or_else(|| "В поставке отсутствуют встроенные компоненты обработки".to_string())?;
        let program = verify_packaged_runtime(Path::new(command.get_program()), runtime)?;
        command = Command::new(program);
    }
    let worker_path = PathBuf::from(command.get_program());
    if let Some(runtime) = &runtime_root {
        command.env("SCANDOCUMENT_RESOURCE_ROOT", runtime);
    }
    command
        .arg(&operation)
        .arg("--config")
        .arg(&config_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_scanner_process_group(&mut command);
    if cancellation.load(Ordering::Relaxed) {
        return Err("Обработка отменена. Исходный документ не изменён.".to_string());
    }
    let mut receive = |child, standby| {
        receive_scanner_job(
            child,
            &operation,
            &cancellation,
            preview_output.as_deref(),
            &mut guard,
            standby,
            |event| {
                let _ = app.emit_to(
                    "main",
                    "scanner-progress",
                    serde_json::json!({ "jobId": job_id, "event": event }),
                );
            },
        )
    };
    if operation == "preview"
        && packaged_worker
        && let Some(runtime) = runtime_root.as_deref()
        && let Some(prepared) = scanner_warmup::acquire(&worker_path, runtime, &config_path)
        && let Some(result) = receive(prepared, true)?
    {
        return Ok(result);
    }
    if cancellation.load(Ordering::Relaxed) {
        return Err("Обработка отменена. Исходный документ не изменён.".to_string());
    }
    let parts = scanner_parts::Parts::configure(
        &mut command,
        workspace.runtime_root(),
        &operation,
        &config,
    );
    let child = command
        .spawn()
        .map_err(|error| format!("Не удалось запустить локальный модуль обработки: {error}"))?;
    let result = receive(child, false).and_then(|event| {
        event.ok_or_else(|| "Worker не вернул завершённый результат".to_string())
    });
    if let Err(reason) = &result
        && let Some(parts) = parts
        && parts.cleanup().is_err()
    {
        return Err(format!(
            "{reason} Проверьте папку результата. Не удалось убрать временный файл."
        ));
    }
    result
}

// Only an unused standby that exited without accepting the job can fall back
// to the normal file-based launch. A document failure must never be replayed.
fn receive_scanner_job(
    mut child: Child,
    operation: &str,
    cancellation: &AtomicBool,
    preview_output: Option<&Path>,
    guard: &mut ScannerJobGuard,
    standby: bool,
    progress: impl Fn(&Value),
) -> Result<Option<Value>, String> {
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        terminate_scanner_tree(&mut child);
        let _ = child.wait();
        return Err("Worker не открыл каналы вывода".to_string());
    };
    let (sender, receiver) = std::sync::mpsc::channel::<String>();
    let stdout_thread = thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
    let stderr_thread = thread::spawn(move || {
        let mut text = String::new();
        let _ = BufReader::new(stderr).read_to_string(&mut text);
        text
    });
    let expected_type = match operation {
        "preview" => "preview",
        "preparePreview" => "prepared",
        "extract" => "extraction",
        _ => "complete",
    };
    let mut final_event = None;
    let mut error_event = None;
    let mut accepted = false;
    let mut accept_event = |event: Value,
                            final_event: &mut Option<Value>,
                            error_event: &mut Option<Value>| {
        match event.get("type").and_then(Value::as_str) {
            Some("previewAccepted") => accepted = true,
            Some(kind) if kind == expected_type => *final_event = Some(event),
            Some("error") => *error_event = Some(event),
            _ => {}
        }
    };
    loop {
        while let Ok(line) = receiver.try_recv() {
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                progress(&event);
                accept_event(event, &mut final_event, &mut error_event);
            }
        }
        if cancellation.load(Ordering::Relaxed) {
            terminate_scanner_tree(&mut child);
            let _ = stdout_thread.join();
            let _ = stderr_thread.join();
            if let Some(path) = preview_output {
                let _ = fs::remove_file(path);
            }
            return Err("Обработка отменена. Исходный документ не изменён.".to_string());
        }
        let status = match child.try_wait() {
            Ok(status) => status,
            Err(error) => {
                terminate_scanner_tree(&mut child);
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(error.to_string());
            }
        };
        if let Some(status) = status {
            let _ = stdout_thread.join();
            while let Ok(line) = receiver.try_recv() {
                if let Ok(event) = serde_json::from_str::<Value>(&line) {
                    accept_event(event, &mut final_event, &mut error_event);
                }
            }
            let stderr_text = stderr_thread.join().unwrap_or_default();
            if standby && !accepted && error_event.is_none() && final_event.is_none() {
                return Ok(None);
            }
            if !status.success() {
                if let Some(path) = preview_output {
                    let _ = fs::remove_file(path);
                }
                let message = error_event
                    .as_ref()
                    .and_then(|event| event.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if stderr_text.trim().is_empty() {
                            "Обработка документа завершилась с ошибкой".to_string()
                        } else {
                            stderr_text
                                .lines()
                                .last()
                                .unwrap_or("Ошибка worker")
                                .to_string()
                        }
                    });
                return Err(message);
            }
            let Some(mut event) = final_event else {
                if let Some(path) = preview_output {
                    let _ = fs::remove_file(path);
                }
                return Err("Worker не вернул завершённый результат".to_string());
            };
            if let Err(error) = validate_scanner_result(operation, &event) {
                if let Some(path) = preview_output {
                    let _ = fs::remove_file(path);
                }
                return Err(error);
            }
            if operation == "preview" || operation == "preparePreview" {
                validate_preview_output_paths(&event, &guard.preview_outputs)?;
            }
            if (operation == "process" || operation == "merge" || operation == "anonymizePdf")
                && let Some(output) = event.get("outputPath").and_then(Value::as_str)
            {
                let digest = sha256_file(Path::new(output))?;
                if let Some(object) = event.as_object_mut() {
                    object.insert("outputSha256".to_string(), Value::String(digest));
                }
            }
            guard.keep_outputs = true;
            return Ok(Some(event));
        }
        thread::sleep(Duration::from_millis(60));
    }
}

fn scanner_source_revision_for(path: &Path) -> Result<String, String> {
    let path = path
        .canonicalize()
        .map_err(|_| "Исходный документ недоступен".to_string())?;
    let metadata =
        fs::metadata(&path).map_err(|_| "Не удалось проверить исходный документ".to_string())?;
    if !metadata.is_file() {
        return Err("Выберите исходный файл документа".to_string());
    }
    let mut digest = Sha256::new();
    digest.update(b"scanner-source-revision-v1\0");
    digest.update(path.to_string_lossy().as_bytes());
    digest.update(metadata.len().to_le_bytes());
    let modified = metadata
        .modified()
        .map_err(|_| "Не удалось проверить версию исходного документа".to_string())?;
    let modified = modified
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "Недопустимое время изменения исходного документа".to_string())?;
    digest.update(modified.as_nanos().to_le_bytes());
    if let Ok(created) = metadata.created()
        && let Ok(created) = created.duration_since(std::time::UNIX_EPOCH)
    {
        digest.update(created.as_nanos().to_le_bytes());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        digest.update(metadata.dev().to_le_bytes());
        digest.update(metadata.ino().to_le_bytes());
        digest.update(metadata.ctime().to_le_bytes());
        digest.update(metadata.ctime_nsec().to_le_bytes());
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[tauri::command]
async fn scanner_source_revision(path: String) -> Result<String, String> {
    let permit = network_diagnostics::enter_operation()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        diagnostics::measure(diagnostics::Operation::Scanner, || {
            scanner_source_revision_for(Path::new(&path))
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

// Planning is advisory only. The worker's no-clobber publication is the final
// authority if a competing process creates the name after this read-only check.
fn plan_scanner_outputs(directory: &Path, names: &[String]) -> Result<Vec<String>, String> {
    if !directory.is_dir() || names.is_empty() || names.len() > 5000 {
        return Err("Выберите доступную папку и от 1 до 5000 файлов".to_string());
    }
    let mut occupied = std::collections::HashSet::new();
    for entry in fs::read_dir(directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        occupied.insert(entry.file_name().to_string_lossy().to_lowercase());
    }
    let mut outputs = Vec::with_capacity(names.len());
    for name in names {
        if name.is_empty()
            || name.len() > 240
            || name.contains(['/', '\\', '\0', ':'])
            || !name.to_lowercase().ends_with(".pdf")
        {
            return Err("Недопустимое имя итогового PDF".to_string());
        }
        let base = &name[..name.len() - 4];
        let mut candidate = name.clone();
        let mut suffix = 2_u32;
        while occupied.contains(&candidate.to_lowercase()) {
            candidate = format!("{base} ({suffix}).pdf");
            suffix += 1;
        }
        occupied.insert(candidate.to_lowercase());
        outputs.push(directory.join(candidate).to_string_lossy().into_owned());
    }
    Ok(outputs)
}

#[tauri::command]
async fn scanner_plan_outputs(
    directory: String,
    names: Vec<String>,
) -> Result<Vec<String>, String> {
    let permit = network_diagnostics::enter_operation()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        diagnostics::measure(diagnostics::Operation::DirectoryScan, || {
            plan_scanner_outputs(Path::new(&directory), &names)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn scanner_run(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: String,
    operation: String,
    mut config: Value,
) -> Result<Value, String> {
    let permit = network_diagnostics::enter_operation()?;
    let workspace = state.active_workspace()?;
    let conversion_request = if operation == "convert" {
        let directory = config
            .get("outputDirectory")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or("Выберите папку для конвертации.")?;
        let format = config
            .get("outputFormat")
            .and_then(Value::as_str)
            .filter(|format| matches!(*format, "pdf" | "jpeg" | "png"))
            .ok_or("Выберите формат конвертации.")?
            .to_owned();
        let input = config
            .get("inputPath")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or("Выберите исходный файл.")?;
        Some((directory, format, input))
    } else {
        None
    };
    let capture = if operation == "captureSubmission" {
        workspace.require_editor()?;
        let record_id = config["recordId"]
            .as_str()
            .filter(|value| valid_attachment_session_id(value))
            .ok_or("Сначала сохраните карточку закупки.")?
            .to_owned();
        let selection = config["selected"]
            .as_array()
            .filter(|entries| (1..=2).contains(&entries.len()))
            .ok_or("Выберите файлы отправленного комплекта.")?
            .clone();
        Some((record_id, selection))
    } else {
        None
    };
    let maintenance = state.maintenance.clone();
    let jobs = state.scanner_jobs.clone();
    Uuid::parse_str(&job_id).map_err(|_| "Некорректный идентификатор задачи".to_string())?;
    let capture_directory = if capture.is_some() {
        let directory = workspace
            .runtime_root()
            .join(format!("submission-{}", Uuid::new_v4()));
        fs::create_dir(&directory)
            .map_err(|error| format!("Не удалось подготовить файлы комплекта: {error}"))?;
        config["captureDirectory"] = serde_json::json!(directory);
        Some(TemporaryDirectory(directory))
    } else {
        None
    };
    let cancellation = Arc::new(AtomicBool::new(false));
    {
        let mut registered = jobs
            .lock()
            .map_err(|_| "Не удалось зарегистрировать задачу".to_string())?;
        if registered.contains_key(&job_id) {
            return Err("Задача сканера с таким идентификатором уже выполняется".to_string());
        }
        registered.insert(job_id.clone(), cancellation.clone());
        // A previously admitted async call may register just after disconnect
        // collected cancellation tokens. It must observe the closed gate too.
        if !network_diagnostics::gate().connected() {
            cancellation.store(true, Ordering::SeqCst);
        }
    }
    let requested_output = if matches!(operation.as_str(), "process" | "merge" | "anonymizePdf") {
        config
            .get("outputPath")
            .and_then(Value::as_str)
            .map(PathBuf::from)
    } else {
        None
    };
    let outputs = state.scanner_outputs.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let diagnostic = diagnostics::begin(diagnostics::Operation::Scanner);
        let result = run_scanner_worker(
            app,
            workspace.clone(),
            jobs.clone(),
            job_id.clone(),
            cancellation,
            operation,
            config,
        );
        // Also remove an early validation failure that occurred before the
        // file/output guard was created.
        if let Ok(mut registered) = jobs.lock() {
            registered.remove(&job_id);
        }
        diagnostic.result(&result);
        let mut result = result?;
        if let (Some((record_id, selection)), Some(directory)) = (capture, capture_directory) {
            let _maintenance = maintenance
                .lock()
                .map_err(|_| "Хранилище временно недоступно")?;
            workspace.require_editor()?;
            finish_submission_capture(
                &workspace.root,
                &record_id,
                &directory.0,
                &selection,
                &mut result,
            )?;
        }
        if let Some(requested) = requested_output {
            let produced = result
                .get("outputPath")
                .and_then(Value::as_str)
                .ok_or("Не удалось подтвердить путь созданного PDF.")?;
            outputs.register(&requested, Path::new(produced))?;
        }
        if let Some((directory, format, input)) = conversion_request {
            let paths = result["outputPaths"]
                .as_array()
                .ok_or("Не найдены результаты конвертации.")?;
            outputs.register_conversion(
                &directory,
                &input,
                &format,
                paths.iter().filter_map(Value::as_str).map(Path::new),
            )?;
        }
        Ok(result)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn finish_submission_capture(
    root: &Path,
    record_id: &str,
    directory: &Path,
    selection: &[Value],
    result: &mut Value,
) -> Result<(), String> {
    let documents = result["documents"]
        .as_array_mut()
        .filter(|documents| documents.len() == selection.len())
        .ok_or("Состав сохранённых документов не совпал с выбором.")?;
    let mut staged = Vec::new();
    let outcome = (|| {
        for (index, (document, selected)) in documents.iter_mut().zip(selection).enumerate() {
            let name = selected["name"]
                .as_str()
                .ok_or("Не задан путь файла в комплекте.")?;
            let digest = selected["sha256"]
                .as_str()
                .ok_or("Не задана контрольная сумма файла.")?;
            let file_name = name.rsplit('/').next().ok_or("Имя документа не задано.")?;
            let suffix = Path::new(file_name)
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if !matches!(suffix.as_str(), "pdf" | "docx" | "xlsx")
                || document["fileName"].as_str() != Some(file_name)
                || document["packagePath"].as_str() != Some(name)
                || document["sha256"].as_str() != Some(digest)
            {
                return Err("Копия не совпала с проверенным файлом.".to_string());
            }
            let path = directory.join(format!("document-{index}.{suffix}"));
            let attachment = stage_attachment(
                root,
                &path,
                "procurement",
                record_id,
                Some((file_name, digest)),
            )?;
            document["relativePath"] = Value::String(attachment.relative_path.clone());
            staged.push(root.join(attachment.relative_path));
        }
        Ok(())
    })();
    if outcome.is_err() {
        for path in staged {
            let _ = fs::remove_file(path);
        }
    }
    outcome
}

#[tauri::command]
async fn open_scanner_output(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    reveal: Option<bool>,
) -> Result<(), String> {
    let permit = network_diagnostics::enter_operation()?;
    let outputs = state.scanner_outputs.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let reveal = reveal.unwrap_or(false);
        let authorized = outputs.resolve(Path::new(&path), reveal)?;
        if reveal {
            app.opener().reveal_item_in_dir(&authorized)
        } else {
            app.opener()
                .open_path(scanner_outputs::shell_path(&authorized)?, None::<&str>)
        }
        .map_err(|error| {
            format!("Результат сохранён, но системное приложение не смогло его открыть: {error}")
        })
    })
    .await
    .map_err(|error| format!("Не удалось завершить открытие сохранённого результата: {error}"))?
}

#[tauri::command]
fn scanner_cancel(state: State<'_, AppState>, job_id: String) -> Result<(), String> {
    let jobs = state
        .scanner_jobs
        .lock()
        .map_err(|_| "Не удалось открыть список задач".to_string())?;
    let token = jobs
        .get(&job_id)
        .ok_or_else(|| "Задача уже завершена".to_string())?;
    token.store(true, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
fn delete_runtime_file(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let candidate = PathBuf::from(path);
    let canonical = candidate
        .canonicalize()
        .map_err(|_| "Временный файл уже удалён".to_string())?;
    let runtime = state
        .workspace
        .runtime_root()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !canonical.starts_with(&runtime) || !canonical.is_file() {
        return Err("Разрешено удалять только временные файлы приложения".to_string());
    }
    fs::remove_file(canonical).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    diagnostics::initialize();
    #[cfg(not(feature = "installed-fast-start"))]
    let startup_diagnostic = diagnostics::begin(diagnostics::Operation::Startup);
    #[cfg(feature = "installed-fast-start")]
    let workspace = Arc::new(StartupWorkspace::new());
    #[cfg(not(feature = "installed-fast-start"))]
    let workspace = {
        let workspace = open_workspace().expect("SBK Tools workspace could not be opened");
        for module in MODULES {
            if workspace.recovery_view {
                break;
            }
            if workspace.is_editor() {
                initialize_module(&workspace.root, module).unwrap_or_else(|error| {
                    panic!("SBK Tools could not initialize {module}: {error}")
                });
            } else {
                open_workspace_database_read_only(&workspace, module)
                    .unwrap_or_else(|error| panic!("SBK Tools could not read {module}: {error}"));
            }
        }
        if workspace.is_editor() {
            intelligence::recover_interrupted_jobs(&workspace.root)
                .expect("SBK Tools intelligence queue could not be recovered");
        }
        Arc::new(workspace)
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(device_access::DeviceAccess::default())
        .manage(mesh_portal::Portal::default())
        .manage(enotdesk_operator::Portal::default())
        .manage(enotdesk::Help::default())
        .manage(bid_package::Intake::default())
        .on_window_event(|window, event| {
            #[cfg(any(windows, test))]
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                let _ = window_visibility::restore(window);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                device_access::destroyed(window.app_handle(), window.label());
                mesh_portal::destroyed(window.app_handle(), window.label());
                enotdesk_operator::destroyed(window.app_handle(), window.label());
                if window.label() == "main" {
                    let _ = enotdesk::stop_help(window.app_handle());
                }
                #[cfg(windows)]
                if window.label() == "main" {
                    let _ = mesh_assistant::stop(window.app_handle());
                }
            }
        })
        .setup(move |app| {
            #[cfg(windows)]
            app.manage(mesh_assistant::Support::default());
            start_runtime_verification(app.handle());
            #[cfg(windows)]
            device_access::windows_client::on_start(app.handle());
            #[cfg(not(feature = "installed-fast-start"))]
            if let Some(marker) = gui_ready_marker_path() {
                let window = app.get_webview_window("main").ok_or_else(|| {
                    std::io::Error::other("SBK Tools main window was not created")
                })?;
                if !window.is_visible()? {
                    return Err(
                        std::io::Error::other("SBK Tools main window is not visible").into(),
                    );
                }
                fs::write(marker, b"ready\n")?;
            }
            #[cfg(feature = "installed-fast-start")]
            {
                let startup = app.state::<AppState>().workspace.clone();
                initialize_workspace_in_background(startup);
            }
            #[cfg(not(feature = "installed-fast-start"))]
            startup_diagnostic.success();
            Ok(())
        })
        .manage(AppState {
            workspace,
            scanner_jobs: Arc::new(Mutex::new(HashMap::new())),
            scanner_outputs: Arc::new(scanner_outputs::ScannerOutputs::default()),
            maintenance: Arc::new(Mutex::new(())),
            workspace_observations: Arc::new(Mutex::new(WorkspaceObservationCache::default())),
        })
        .invoke_handler(|invoke| {
            // Third-party operator windows have no SBK capabilities, even
            // for custom commands that do not use Tauri plugin permissions.
            if invoke.message.webview().label() != "main" {
                invoke
                    .resolver
                    .reject("Команда доступна только в основном окне СБК.");
                return true;
            }
            // Admission is acquired before queueing, so disconnect also waits
            // for already queued work. Sync handlers run on blocking workers,
            // never on the native GUI thread. True async handlers additionally
            // retain their own permit inside their actual I/O worker closure.
            let local = network_diagnostics::local_command(invoke.message.command());
            let queue_operation = match invoke.message.command() {
                "read_contract_workspace" => diagnostics::Operation::ContractsQueueWait,
                "workspace_info" => diagnostics::Operation::WorkspaceStatusQueueWait,
                _ => diagnostics::Operation::CommandQueueWait,
            };
            let permit = if local {
                None
            } else {
                match network_diagnostics::enter_operation() {
                    Ok(permit) => Some(permit),
                    Err(error) => {
                        invoke.resolver.reject(error);
                        return true;
                    }
                }
            };
            let resolver = invoke.resolver.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _permit = permit;
                let _dispatch = if local {
                    None
                } else {
                    let diagnostic = diagnostics::begin(queue_operation);
                    match COMMAND_DISPATCH.lock() {
                        Ok(guard) => {
                            diagnostic.success();
                            Some(guard)
                        }
                        Err(_) => {
                            diagnostic.failure(diagnostics::ErrorCategory::Locked);
                            resolver.reject(
                                "Очередь команд недоступна. Закройте приложение обычным способом.",
                            );
                            return;
                        }
                    }
                };
                let handler: fn(tauri::ipc::Invoke) -> bool = tauri::generate_handler![
                    #[cfg(windows)]
                    clipboard::write_clipboard_text,
                    enotdesk::enotdesk_status,
                    enotdesk::enotdesk_open_operator,
                    enotdesk::enotdesk_close_operator,
                    enotdesk::enotdesk_open_help,
                    enotdesk::enotdesk_close_help,
                    mesh_portal::mesh_portal_status,
                    mesh_portal::mesh_portal_open,
                    mesh_portal::mesh_portal_close,
                    mesh_portal::mesh_portal_downloads,
                    #[cfg(windows)]
                    mesh_assistant::mesh_assistant_status,
                    #[cfg(windows)]
                    mesh_assistant::mesh_assistant_open,
                    #[cfg(windows)]
                    mesh_assistant::mesh_assistant_stop,
                    collaboration_web::collaboration_web_origin,
                    collaboration_web::collaboration_web_get,
                    collaboration_web::collaboration_web_put,
                    collaboration_web::collaboration_web_remove,
                    collaboration::collaboration_get,
                    collaboration::collaboration_put,
                    collaboration::collaboration_remove,
                    device_access::device_access_status,
                    device_access::device_access_saved,
                    device_access::device_access_save,
                    device_access::device_access_forget,
                    device_access::device_access_open,
                    device_access::device_access_close,
                    device_access::device_access_downloads,
                    device_access::downloads::remote_save_document,
                    #[cfg(windows)]
                    device_access::windows_client::device_access_windows_settings,
                    #[cfg(windows)]
                    device_access::windows_client::device_access_windows_open,
                    proposals::proposal_render,
                    proposals::proposal_working_render,
                    proposal_working::proposal_working_context,
                    proposal_working::proposal_working_list,
                    proposal_working::proposal_working_read,
                    proposal_working::proposal_working_read_history,
                    proposal_working::proposal_working_save,
                    proposal_working::proposal_working_autosave,
                    proposal_working::proposal_working_cleanup,
                    proposals::proposal_cleanup_preview,
                    proposals::proposal_open_output,
                    report_startup_ui_visible,
                    startup_status,
                    retry_workspace_initialization,
                    network_access_status,
                    disconnect_workspace_network,
                    reconnect_workspace_network,
                    diagnostics_commands::diagnostic_status,
                    diagnostics_commands::set_diagnostic_logging,
                    diagnostics_commands::export_diagnostic_bundle,
                    workspace_info,
                    read_contract_workspace,
                    workspace_health,
                    quality_files::quality_attachment_sizes,
                    switch_workspace_mode,
                    set_workspace_access_password,
                    setup_workspace_owner,
                    workspace_owner_info,
                    request_editor_release,
                    recover_workspace_editor_session,
                    intelligence_provider_status,
                    validate_intelligence_configuration,
                    intelligence_transport::test_intelligence_connection,
                    intelligence_transport::run_intelligence_analysis,
                    intelligence_transport::run_intelligence_chat,
                    intelligence_transport::run_contract_fact_analysis,
                    intelligence_transport::cancel_intelligence_request,
                    analysis_job_list,
                    analysis_job_cancel,
                    set_workspace_location,
                    quit_application,
                    open_document_path,
                    bid_package::monitor_sheet,
                    bid_package::open_bid_zip,
                    bid_package::stage_message_files,
                    bid_package::close_bid_zip,
                    bid_package::export_bid_bundle,
                    read_xlsx,
                    read_docx_table,
                    write_xlsx,
                    company_excel::reveal_exported_xlsx,
                    chart_pdf::write_chart_pdf,
                    payment_excel::write_payment_workbook,
                    payment_excel::read_payment_statement,
                    payment_store::save_payment_changes,
                    contract_sources::choose_contract_source_folder,
                    contract_output::write_contract_output,
                    list_records,
                    get_record,
                    record_history,
                    restore_history_version,
                    upsert_record,
                    import_records_atomic,
                    update_records_atomic,
                    import_contracts_with_company_directory_atomic,
                    update_contracts_and_company_directory_atomic,
                    save_contract_with_company_directory_atomic,
                    archive_record,
                    archive_records,
                    save_draft,
                    read_draft,
                    clear_draft,
                    delete_record,
                    delete_records,
                    copy_attachment,
                    discard_staged_attachments,
                    delete_attachment,
                    audit_attachments,
                    prune_history,
                    write_text_file,
                    read_text_file,
                    read_binary_file,
                    read_scanner_preview,
                    create_backup,
                    create_registry_archive,
                    create_encrypted_backup,
                    set_backup_session_password,
                    verify_encrypted_backup,
                    restore_encrypted_backup,
                    list_backups,
                    set_backup_pinned,
                    delete_backup,
                    rotate_backups,
                    verify_backup,
                    restore_backup,
                    scanner_warmup::scanner_prepare_preview,
                    scanner_run,
                    scanner_source_revision,
                    scanner_plan_outputs,
                    open_scanner_output,
                    scanner_print::print_scanner_output,
                    scanner_cancel,
                    delete_runtime_file,
                ];
                if !handler(invoke) {
                    resolver.reject("Неизвестная команда приложения");
                }
            });
            true
        })
        .build(tauri::generate_context!())
        .expect("SBK Tools could not start")
        .run(|app, event| {
            if !matches!(event, tauri::RunEvent::Exit) {
                return;
            }
            #[cfg(windows)]
            let _ = mesh_assistant::stop(app);
            let _ = enotdesk::stop_help(app);
            scanner_warmup::stop();
            if let Some(state) = app.try_state::<AppState>()
                && let Ok(_maintenance) = state.maintenance.lock()
                && let Ok(workspace) = state.active_workspace()
            {
                // Finish in-flight writes before releasing only this process's
                // claim. Tauri exits the process directly, bypassing Drop.
                if let Err(error) = workspace.release_editor_on_exit() {
                    eprintln!("Не удалось завершить освобождение редактора при закрытии: {error}");
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scanner_source_revision_is_stable_for_reads_and_changes_with_source() {
        let root = std::env::temp_dir().join(format!("sbk-source-revision-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("test directory");
        let source = root.join("source.pdf");
        fs::write(&source, b"first synthetic source").expect("source");
        let first = scanner_source_revision_for(&source).expect("initial revision");
        assert_eq!(first.len(), 64);
        let _ = fs::read(&source).expect("read source");
        assert_eq!(scanner_source_revision_for(&source).unwrap(), first);
        fs::write(&source, b"replacement source of another size").expect("replace source");
        assert_ne!(scanner_source_revision_for(&source).unwrap(), first);
        assert!(scanner_source_revision_for(&root).is_err());
        fs::remove_file(&source).expect("test source cleanup");
        assert!(scanner_source_revision_for(&source).is_err());
        fs::remove_dir(root).expect("empty directory");
    }

    #[test]
    fn scanner_output_plan_preserves_existing_case_insensitive_names_and_duplicates() {
        let root = std::env::temp_dir().join(format!("sbk-output-plan-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let occupied = root.join("Договор.pdf");
        fs::write(&occupied, b"existing result").unwrap();
        let names = vec![
            "договор.pdf".to_string(),
            "договор.pdf".to_string(),
            "other.pdf".to_string(),
        ];
        let plan = plan_scanner_outputs(&root, &names).unwrap();
        assert_eq!(Path::new(&plan[0]).file_name().unwrap(), "договор (2).pdf");
        assert_eq!(Path::new(&plan[1]).file_name().unwrap(), "договор (3).pdf");
        assert_eq!(Path::new(&plan[2]).file_name().unwrap(), "other.pdf");
        assert_eq!(fs::read(&occupied).unwrap(), b"existing result");
        assert!(!Path::new(&plan[0]).exists());
        for invalid in ["../outside.pdf", "a\\b.pdf", "a:b.pdf", "x.txt", ""] {
            assert!(plan_scanner_outputs(&root, &[invalid.to_string()]).is_err());
        }
        fs::remove_file(occupied).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn cancelled_scanner_job_removes_all_owned_preview_copies() {
        let root = std::env::temp_dir().join(format!("sbk-preview-guard-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("test directory");
        let config_path = root.join("job.json");
        let outputs = vec![
            root.join("one.png"),
            root.join("one.original.png"),
            root.join("two.png"),
        ];
        fs::write(&config_path, b"{}").expect("config");
        for path in &outputs {
            fs::write(path, b"partial").expect("partial preview");
        }
        let jobs = Arc::new(Mutex::new(HashMap::new()));
        jobs.lock()
            .unwrap()
            .insert("job".to_string(), Arc::new(AtomicBool::new(true)));
        drop(ScannerJobGuard {
            jobs: jobs.clone(),
            job_id: "job".to_string(),
            config_path: config_path.clone(),
            preview_outputs: outputs.clone(),
            keep_outputs: false,
        });
        assert!(jobs.lock().unwrap().is_empty());
        assert!(!config_path.exists());
        assert!(outputs.iter().all(|path| !path.exists()));
        fs::remove_dir(&root).expect("empty directory");
    }

    #[test]
    fn ready_scanner_job_retains_previews_for_ui_and_removes_config() {
        let root = std::env::temp_dir().join(format!("sbk-preview-ready-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("test directory");
        let config_path = root.join("job.json");
        let output = root.join("ready.png");
        fs::write(&config_path, b"{}").expect("config");
        fs::write(&output, b"ready").expect("preview");
        drop(ScannerJobGuard {
            jobs: Arc::new(Mutex::new(HashMap::new())),
            job_id: "job".to_string(),
            config_path: config_path.clone(),
            preview_outputs: vec![output.clone()],
            keep_outputs: true,
        });
        assert!(!config_path.exists());
        assert!(output.exists());
        fs::remove_file(output).expect("test preview cleanup");
        fs::remove_dir(root).expect("empty directory");
    }

    #[test]
    fn prepared_preview_rejects_unbounded_and_mismatched_results() {
        let fingerprint = "a".repeat(64);
        let empty = serde_json::json!({ "type": "prepared", "protocolVersion": 2,
            "pageCount": 4, "sourceFingerprint": fingerprint, "previews": [] });
        assert!(validate_scanner_result("preparePreview", &empty).is_err());
        let mut too_many = empty.clone();
        too_many["previews"] = serde_json::json!([{}, {}, {}, {}]);
        assert!(validate_scanner_result("preparePreview", &too_many).is_err());
        let mut stale = empty.clone();
        stale["previews"] = serde_json::json!([{
            "pageCount": 4, "pageIndex": 0, "sourceFingerprint": "b".repeat(64)
        }]);
        assert!(
            validate_scanner_result("preparePreview", &stale)
                .unwrap_err()
                .contains("несовместимые")
        );
    }

    #[test]
    fn preview_result_paths_must_belong_to_job_and_include_original() {
        let root = std::env::temp_dir().join(format!("sbk-preview-paths-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("test directory");
        let processed = root.join("preview.png");
        let original = root.join("preview.original.png");
        let paths = vec![processed.clone(), original.clone()];
        for path in &paths {
            fs::write(path, [137, 80, 78, 71, 13, 10, 26, 10]).expect("PNG header");
        }
        let mut event = serde_json::json!({ "type": "preview", "outputPath": processed,
            "originalPath": original });
        assert!(validate_preview_output_paths(&event, &paths).is_ok());
        event["originalPath"] = event["outputPath"].clone();
        assert!(validate_preview_output_paths(&event, &paths).is_err());
        event["originalPath"] = serde_json::json!(root.join("unrelated.png"));
        assert!(validate_preview_output_paths(&event, &paths).is_err());
        for path in paths {
            fs::remove_file(path).expect("test PNG cleanup");
        }
        fs::remove_dir(root).expect("empty directory");
    }
    use crate::workspace::ensure_workspace;

    #[test]
    fn gui_ready_marker_accepts_only_uuid_tokens() {
        let token = Uuid::new_v4();
        let temp = std::env::temp_dir();
        let path = gui_ready_marker_path_for(&token.to_string(), &temp).expect("valid token");
        assert!(path.starts_with(&temp));
        assert_eq!(
            path.file_name().unwrap().to_string_lossy(),
            format!("SBKTools-ready-{token}.marker")
        );
        assert!(gui_ready_marker_path_for("not-a-token", &temp).is_none());
    }

    #[cfg(feature = "installed-fast-start")]
    #[test]
    fn startup_status_is_visible_and_retryable_after_failure() {
        let startup = StartupWorkspace::new();
        let initial = startup.snapshot();
        assert_eq!(initial.stage, "Запускаем СБК Инструменты");
        assert_eq!(initial.stage_index, 0);
        assert!(!initial.ready);
        assert!(!initial.failed);

        assert!(startup.begin());
        assert!(!startup.begin(), "parallel initialization must be rejected");
        startup.set_stage("Открываем базы данных", 2);
        assert_eq!(startup.snapshot().stage_index, 2);

        startup.fail("Сетевая папка недоступна".to_string(), true);
        let failed = startup.snapshot();
        assert!(failed.failed);
        assert!(failed.needs_workspace);
        assert_eq!(failed.error.as_deref(), Some("Сетевая папка недоступна"));
        assert!(startup.begin(), "failure must allow an explicit retry");
    }

    #[test]
    fn scanner_runtime_checks_both_lanes_before_allowing_any_process() {
        let root =
            TemporaryDirectory(std::env::temp_dir().join(format!("sbk-check-{}", Uuid::new_v4())));
        fs::create_dir(&root.0).unwrap();
        let mut files = BTreeMap::new();
        for index in 0..5 {
            let file = format!("component-{index}");
            let path = root.0.join(&file);
            fs::write(&path, b"expected").unwrap();
            files.insert(
                file,
                RuntimeFileMeta {
                    size_bytes: 8,
                    sha256: sha256_file(&path).unwrap(),
                },
            );
        }
        for parallel in [false, true] {
            verify_runtime_resources(&root.0, &files, parallel).unwrap();
            for name in files.keys() {
                let path = root.0.join(name);
                fs::write(&path, b"tampered").unwrap();
                assert!(
                    verify_runtime_resources(&root.0, &files, parallel)
                        .unwrap_err()
                        .contains(name)
                );
                fs::write(&path, b"expected").unwrap();
            }
        }
        files.insert(
            "../escape".into(),
            RuntimeFileMeta {
                size_bytes: 0,
                sha256: String::new(),
            },
        );
        assert!(
            verify_runtime_resources(&root.0, &files, true)
                .unwrap_err()
                .contains("опасный путь")
        );
    }

    #[test]
    fn scanner_runtime_falls_back_to_bundle_resources() {
        let executable =
            Path::new("/Applications/СБК Инструменты.app/Contents/MacOS/СБК Инструменты");
        let candidates = scanner_runtime_candidates(None, executable);
        assert!(candidates.contains(&PathBuf::from(
            "/Applications/СБК Инструменты.app/Contents/Resources/scanner-runtime"
        )));
    }

    #[test]
    fn scanner_runtime_supports_portable_layout() {
        let executable = Path::new("C:/SBK/SBK-Tools.exe");
        let candidates =
            scanner_runtime_candidates(Some(Path::new("C:/SBK/resources")), executable);
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("C:/SBK/resources/scanner-runtime"),
                PathBuf::from("C:/SBK/scanner-runtime"),
            ]
        );
    }

    fn company_directory_value(company_id: &str, name: &str) -> Value {
        serde_json::json!({
            "schemaVersion": 1,
            "companies": [{ "id": company_id, "name": name }]
        })
    }

    #[test]
    fn company_files_are_isolated_retriable_and_preserved_in_history() {
        let scratch = TemporaryDirectory(
            std::env::temp_dir().join(format!("sbk-company-docs-{}", Uuid::new_v4())),
        );
        let root = &scratch.0;
        ensure_workspace(root).unwrap();
        let module = "contract-experience";
        let company_id = Uuid::new_v4().to_string();
        let session = Uuid::new_v4().to_string();
        let other_session = Uuid::new_v4().to_string();
        let source = root.join(format!("Устав {}.pdf", "Я".repeat(110)));
        fs::write(&source, b"charter").unwrap();
        let file = stage_attachment(root, &source, module, &session, None).unwrap();
        fs::write(&source, b"authorization").unwrap();
        let signer = stage_attachment(root, &source, module, &session, None).unwrap();
        let mut directory = company_directory_value(&company_id, "Тест");
        let company = &mut directory["companies"][0];
        company["documents"] = serde_json::json!([file]);
        company["authorizedSigners"] = serde_json::json!([{"document": signer}]);
        let save = |value: Value, id: &str| {
            update_company_bundle_with_attachments(root, vec![], value, Some(id), None, 100)
        };
        assert!(save(directory.clone(), &other_session).is_err());
        let mut broken = directory.clone();
        broken["companies"][0]["documents"][0]["relativePath"] =
            Value::String(format!("attachment-staging/{module}/{session}/missing.pdf"));
        assert!(save(broken, &session).is_err());
        assert!(root.join(&signer.relative_path).is_file());
        let mut invalid_company = directory.clone();
        invalid_company["companies"][0]["name"] = Value::String(String::new());
        assert!(save(invalid_company, &session).is_err());
        assert!(root.join(&file.relative_path).is_file());
        assert!(root.join(&signer.relative_path).is_file());
        save(directory, &session).unwrap();
        let connection = open_database(root, module).unwrap();
        let raw: String = connection
            .query_row(
                "SELECT payload FROM drafts WHERE key = ?1",
                [COMPANY_DIRECTORY_DRAFT_KEY],
                |row| row.get(0),
            )
            .unwrap();
        let mut saved: Value = serde_json::from_str(&raw).unwrap();
        let previous = saved["companies"][0].clone();
        let read = |file: &Value| {
            let path = root.join(file["relativePath"].as_str().unwrap());
            fs::read(authorized_document_path(root, &path).unwrap()).unwrap()
        };
        assert_eq!(read(&previous["documents"][0]), b"charter");
        assert_eq!(
            read(&previous["authorizedSigners"][0]["document"]),
            b"authorization"
        );
        saved["companies"][0]["documents"] = serde_json::json!([]);
        save(saved, &other_session).unwrap();
        let snapshot: String = connection
            .query_row(
                "SELECT snapshot FROM history WHERE record_id = ?1 AND action = 'updated'",
                [format!("company:{company_id}")],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&snapshot).unwrap(), previous);
        assert_eq!(
            attachments::audit(root, &[module], true)
                .unwrap()
                .removed_files,
            0
        );
        assert_eq!(read(&previous["documents"][0]), b"charter");

        let restored = serde_json::json!({"schemaVersion": 1, "companies": [previous]});
        let restore = |value| {
            update_company_bundle_with_attachments(
                root,
                vec![],
                value,
                None,
                Some(&company_id),
                100,
            )
        };
        let file_path = root.join(previous["documents"][0]["relativePath"].as_str().unwrap());
        let signer_path = root.join(
            previous["authorizedSigners"][0]["document"]["relativePath"]
                .as_str()
                .unwrap(),
        );
        let mut wrong_module = restored.clone();
        wrong_module["companies"][0]["documents"][0]["relativePath"] =
            serde_json::json!("attachments/staff/test.pdf");
        assert!(
            restore(wrong_module)
                .unwrap_err()
                .contains("Неверная ссылка")
        );
        fs::write(&file_path, b"changed").unwrap();
        assert!(
            restore(restored.clone())
                .unwrap_err()
                .contains("изменилось")
        );
        fs::remove_file(&file_path).unwrap();
        assert!(
            restore(restored.clone())
                .unwrap_err()
                .contains("недоступно")
        );
        assert_eq!(
            stored_company_directory(&connection).unwrap()["companies"][0]["documents"],
            serde_json::json!([])
        );
        fs::write(&file_path, b"charter").unwrap();
        fs::remove_file(&signer_path).unwrap();
        let mut with_optional_signer = restored.clone();
        with_optional_signer["companies"][0]["authorizedSigners"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"document": {}}));
        restore(with_optional_signer)
            .expect("unchanged signer and empty file fields should not be read");
        let mut without_signers = restored.clone();
        without_signers["companies"][0]["authorizedSigners"] = serde_json::json!([]);
        save(without_signers, &session).unwrap();
        assert!(restore(restored).unwrap_err().contains("недоступно"));
    }

    #[test]
    fn company_history_is_atomic_and_preserves_prior_payload() {
        let root = std::env::temp_dir().join(format!("sbk-company-history-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("contract-experience")).unwrap();
        let mut connection = open_database(&root, "contract-experience").expect("database");
        let id = Uuid::new_v4().to_string();
        let before = company_directory_value(&id, "До");
        let after = company_directory_value(&id, "После");
        {
            let tx = connection.transaction().unwrap();
            write_company_directory(&tx, &before, "1").unwrap();
            write_company_directory(&tx, &after, "2").unwrap();
            write_company_directory(&tx, &after, "3").unwrap();
            tx.commit().unwrap();
        }
        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM history WHERE record_id=?1",
                [format!("company:{id}")],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            count, 2,
            "unchanged directory must not create an extra revision"
        );
        let snapshot: String = connection
            .query_row(
                "SELECT snapshot FROM history WHERE record_id=?1 AND action='updated'",
                [format!("company:{id}")],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&snapshot).unwrap()["name"],
            "До"
        );
        {
            let tx = connection.transaction().unwrap();
            write_company_directory(&tx, &before, "4").unwrap();
            tx.rollback().unwrap();
        }
        let count_after: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM history WHERE record_id=?1",
                [format!("company:{id}")],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count_after, count);
        drop(connection);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn existing_read_only_workspace_can_be_selected_without_writing_into_it() {
        use std::os::unix::fs::PermissionsExt;

        let parent = std::env::temp_dir().join(format!("sbk-readonly-select-{}", Uuid::new_v4()));
        let root = parent.join("ProductData");
        ensure_workspace(&root).expect("workspace");
        for module in MODULES {
            drop(open_database(&root, module).expect("database"));
        }
        for entry in WalkDir::new(&root).contents_first(true) {
            let entry = entry.expect("workspace entry");
            let mode = if entry.file_type().is_dir() {
                0o555
            } else {
                0o444
            };
            fs::set_permissions(entry.path(), fs::Permissions::from_mode(mode))
                .expect("read-only permissions");
        }
        let pointer = parent.join("local-config").join("workspace.txt");
        let selected = configure_workspace_location(&root, &pointer).expect("read-only selection");
        assert_eq!(PathBuf::from(selected), root);
        assert_eq!(
            fs::read_to_string(&pointer).expect("pointer"),
            root.to_string_lossy()
        );
        assert!(!root.join(".write-probe").exists());

        for entry in WalkDir::new(&root).contents_first(true) {
            let entry = entry.expect("workspace entry");
            let mode = if entry.file_type().is_dir() {
                0o755
            } else {
                0o644
            };
            fs::set_permissions(entry.path(), fs::Permissions::from_mode(mode))
                .expect("restore permissions");
        }
        let _ = fs::remove_dir_all(parent);
    }

    #[test]
    fn company_directory_backend_rejects_duplicate_inn_and_broken_affiliations() {
        let missing_scope = serde_json::json!({ "schemaVersion": 2, "companies": [
            { "id": Uuid::new_v4().to_string(), "name": "Первая" }
        ] });
        assert!(
            validate_company_directory_payload(&missing_scope)
                .unwrap_err()
                .contains("раздел")
        );

        let invalid_scope = serde_json::json!({ "companies": [
            { "id": Uuid::new_v4().to_string(), "name": "Первая", "scope": "both" }
        ] });
        assert!(
            validate_company_directory_payload(&invalid_scope)
                .unwrap_err()
                .contains("раздел")
        );

        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        let duplicate_inn = serde_json::json!({ "companies": [
            { "id": first, "name": "Первая", "inn": "7701" },
            { "id": second, "name": "Вторая", "inn": "77-01" }
        ] });
        assert!(validate_company_directory_payload(&duplicate_inn).is_err());

        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        let cycle = serde_json::json!({ "companies": [
            { "id": first, "name": "Первая", "affiliations": [{ "targetCompanyId": second, "type": "Головная компания" }] },
            { "id": second, "name": "Вторая", "affiliations": [{ "targetCompanyId": first, "type": "Головная компания" }] }
        ] });
        assert!(
            validate_company_directory_payload(&cycle)
                .unwrap_err()
                .contains("цикл")
        );

        let missing = serde_json::json!({ "companies": [
            { "id": Uuid::new_v4().to_string(), "name": "Первая", "affiliations": [{ "targetCompanyId": Uuid::new_v4().to_string(), "type": "Иная связь" }] }
        ] });
        assert!(
            validate_company_directory_payload(&missing)
                .unwrap_err()
                .contains("связь")
        );
    }

    #[test]
    fn company_directory_branch_requires_distinct_valid_kpp_for_each_pair() {
        let head = serde_json::json!({
            "id": Uuid::new_v4().to_string(), "name": "ООО «Маяк»", "scope": "internal",
            "inn": "0000000012", "kpp": "000000001"
        });
        let branch = |kpp: &str| {
            serde_json::json!({
                "id": Uuid::new_v4().to_string(), "name": "ООО Маяк", "scope": "external",
                "legalType": "branch", "inn": "0000000012", "kpp": kpp
            })
        };
        let check = |companies: Vec<Value>| {
            validate_company_directory_payload(&serde_json::json!({
                "schemaVersion": 3, "companies": companies
            }))
        };
        let first = branch("000000002");
        let second = branch("000000003");
        check(vec![head.clone(), first.clone(), second.clone()]).unwrap();
        check(vec![second.clone(), first.clone(), head.clone()]).unwrap();
        for invalid in ["", "000000002", "000000001", "00000004", "00000000a"] {
            assert!(check(vec![head.clone(), first.clone(), branch(invalid)]).is_err());
        }
        let mut other_head = second;
        other_head["legalType"] = serde_json::json!("domestic");
        assert!(check(vec![first.clone(), head.clone(), other_head]).is_err());
        let mut no_inn = first;
        no_inn["inn"] = serde_json::json!("");
        check(vec![head.clone(), no_inn.clone()]).unwrap();
        no_inn["kpp"] = head["kpp"].clone();
        assert!(check(vec![head.clone(), no_inn.clone()]).is_err());
        assert!(check(vec![no_inn, head]).is_err());
    }

    #[test]
    fn contract_performer_must_belong_to_internal_company_group() {
        let company_id = Uuid::new_v4().to_string();
        let record_id = Uuid::new_v4().to_string();
        let directory = serde_json::json!({ "schemaVersion": 2, "companies": [
            { "id": company_id, "name": "Внешняя", "scope": "external" }
        ] });
        let records = vec![ImportRecord {
            expected_updated_at: None,
            id: record_id,
            title: "Договор".to_string(),
            payload: serde_json::json!({
                "performingLegalEntityId": company_id,
                "customerCompanyId": ""
            }),
        }];
        assert!(
            validate_contract_company_references(&records, &directory)
                .unwrap_err()
                .contains("внешнюю компанию")
        );
    }

    #[test]
    fn contract_import_and_company_directory_commit_or_rollback_together() {
        let root = std::env::temp_dir().join(format!("sbk-company-import-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let mut connection = open_database(&root, "contract-experience").expect("database");
        let collision = Uuid::new_v4().to_string();
        connection.execute(
            "INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?1,'existing','{}',0,'now','now')",
            [&collision],
        ).expect("seed");
        let first = Uuid::new_v4().to_string();
        let company_id = Uuid::new_v4().to_string();
        let links = || CompanyLinkChanges {
            records: vec![ImportRecord {
                expected_updated_at: Some("now".into()),
                id: collision.clone(),
                title: "existing".into(),
                payload: serde_json::json!({"customerCompanyId":company_id}),
            }],
            history_limit: 100,
        };
        let result = import_contract_bundle_transaction(
            &mut connection,
            vec![
                ImportRecord {
                    expected_updated_at: None,
                    id: first.clone(),
                    title: "first".into(),
                    payload: serde_json::json!({"number":"1"}),
                },
                ImportRecord {
                    expected_updated_at: None,
                    id: collision.clone(),
                    title: "collision".into(),
                    payload: serde_json::json!({"number":"2"}),
                },
            ],
            &company_directory_value(&company_id, "ООО Тест"),
            links(),
        );
        assert!(result.is_err());
        assert_eq!(
            connection
                .query_row(
                    "SELECT payload FROM records WHERE id = ?1",
                    [&collision],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "{}"
        );
        assert_eq!(
            connection
                .query_row("SELECT COUNT(*) FROM history", [], |r| r.get::<_, usize>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM records WHERE id = ?1",
                    [&first],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM drafts WHERE key = ?1",
                    [COMPANY_DIRECTORY_DRAFT_KEY],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );

        let successful = Uuid::new_v4().to_string();
        assert_eq!(
            import_contract_bundle_transaction(
                &mut connection,
                vec![ImportRecord {
                    expected_updated_at: None,
                    id: successful.clone(),
                    title: "success".into(),
                    payload: serde_json::json!({"number":"3"})
                }],
                &company_directory_value(&company_id, "ООО Тест"),
                links(),
            )
            .expect("atomic import"),
            1
        );
        let updated: String = connection
            .query_row(
                "SELECT payload FROM records WHERE id = ?1",
                [&collision],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap()["customerCompanyId"],
            company_id
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM records WHERE id = ?1",
                    [&successful],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT COUNT(*) FROM drafts WHERE key = ?1",
                    [COMPANY_DIRECTORY_DRAFT_KEY],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        drop(connection);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn contract_batch_checks_each_reviewed_revision_inside_the_transaction() {
        let root = std::env::temp_dir().join(format!("sbk-batch-version-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let mut connection = open_database(&root, "contract-experience").expect("database");
        let a = Uuid::new_v4().to_string();
        let b = Uuid::new_v4().to_string();
        let directory = company_directory_value(&Uuid::new_v4().to_string(), "Тест");
        for id in [&a, &b] {
            connection.execute(
                "INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?1,'old','{}',0,'v1','v2')",
                [id],
            ).unwrap();
        }
        let row = |id: &str, version: &str| {
            serde_json::from_value::<ImportRecord>(serde_json::json!({
            "id": id, "title": "updated", "payload": {"number":"test"}, "expectedUpdatedAt": version
        })).unwrap()
        };
        let failed = update_contract_bundle_transaction(
            &mut connection,
            vec![row(&a, "v2"), row(&b, "v1")],
            &directory,
            100,
        );
        assert!(failed.unwrap_err().contains("изменился"));
        for query in [
            "SELECT count(*) FROM records WHERE title != 'old' OR updated_at != 'v2'",
            "SELECT count(*) FROM history",
            "SELECT count(*) FROM drafts",
        ] {
            assert_eq!(
                connection
                    .query_row(query, [], |r| r.get::<_, usize>(0))
                    .unwrap(),
                0
            );
        }
        assert_eq!(
            update_contract_bundle_transaction(
                &mut connection,
                vec![row(&a, "v2"), row(&b, "v2")],
                &directory,
                100
            )
            .unwrap(),
            2
        );
        drop(connection);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn company_rename_rolls_back_all_contracts_and_directory_on_missing_record() {
        let root = std::env::temp_dir().join(format!("sbk-company-update-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let mut connection = open_database(&root, "contract-experience").expect("database");
        let existing = Uuid::new_v4().to_string();
        connection.execute(
            "INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?1,'old','{\"customer\":\"old\"}',0,'now','now')",
            [&existing],
        ).expect("seed");
        let old_company = Uuid::new_v4().to_string();
        let transaction = connection.transaction().expect("draft transaction");
        write_company_directory(
            &transaction,
            &company_directory_value(&old_company, "Старое"),
            "now",
        )
        .expect("old directory");
        transaction.commit().expect("old commit");
        let missing = Uuid::new_v4().to_string();
        let new_company = Uuid::new_v4().to_string();
        let result = update_contract_bundle_transaction(
            &mut connection,
            vec![
                ImportRecord {
                    expected_updated_at: None,
                    id: existing.clone(),
                    title: "new".into(),
                    payload: serde_json::json!({"customer":"new"}),
                },
                ImportRecord {
                    expected_updated_at: None,
                    id: missing,
                    title: "missing".into(),
                    payload: serde_json::json!({}),
                },
            ],
            &company_directory_value(&new_company, "Новое"),
            100,
        );
        assert!(result.is_err());
        let payload: String = connection
            .query_row(
                "SELECT payload FROM records WHERE id = ?1",
                [&existing],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(payload, "{\"customer\":\"old\"}");
        let directory: String = connection
            .query_row(
                "SELECT payload FROM drafts WHERE key = ?1",
                [COMPANY_DIRECTORY_DRAFT_KEY],
                |row| row.get(0),
            )
            .unwrap();
        assert!(directory.contains("Старое"));
        assert!(!directory.contains("Новое"));
        drop(connection);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn individual_contract_and_company_directory_roll_back_together() {
        let root = std::env::temp_dir().join(format!("sbk-company-single-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let mut connection = open_database(&root, "contract-experience").expect("database");
        let record_id = Uuid::new_v4().to_string();
        let company_id = Uuid::new_v4().to_string();
        connection
            .execute(
                "INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES (?1,'old','{\"number\":\"old\"}',0,'now','now')",
                [&record_id],
            )
            .expect("seed contract");
        let transaction = connection.transaction().expect("draft transaction");
        write_company_directory(
            &transaction,
            &company_directory_value(&company_id, "Старое"),
            "now",
        )
        .expect("seed directory");
        transaction.commit().expect("seed commit");
        connection
            .execute_batch(
                "CREATE TRIGGER reject_directory_update BEFORE UPDATE ON drafts
                 WHEN NEW.key = 'company-directory-v1'
                 BEGIN SELECT RAISE(ABORT, 'synthetic directory failure'); END;",
            )
            .expect("failure trigger");

        let result = save_contract_bundle_transaction(
            &mut connection,
            &record_id,
            "new",
            &serde_json::json!({"number":"new", "customerCompanyId": company_id}),
            &company_directory_value(&company_id, "Новое"),
            CompanyLinkChanges {
                records: vec![],
                history_limit: 100,
            },
            None,
        );
        assert!(result.is_err());
        let payload: String = connection
            .query_row(
                "SELECT payload FROM records WHERE id = ?1",
                [&record_id],
                |row| row.get(0),
            )
            .expect("contract payload");
        assert_eq!(payload, "{\"number\":\"old\"}");
        let directory: String = connection
            .query_row(
                "SELECT payload FROM drafts WHERE key = ?1",
                [COMPANY_DIRECTORY_DRAFT_KEY],
                |row| row.get(0),
            )
            .expect("directory");
        assert!(directory.contains("Старое"));
        assert!(!directory.contains("Новое"));
        drop(connection);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unchanged_extraction_verifies_bytes_before_reusing_results() {
        let root =
            TemporaryDirectory(std::env::temp_dir().join(format!("sbk-hash-{}", Uuid::new_v4())));
        fs::create_dir_all(&root.0).unwrap();
        let file = root.0.join("file.pdf");
        fs::write(&file, b"sample").unwrap();
        let old = serde_json::json!(sha256_file(&file).unwrap());
        let hashes = [Value::Null, old.clone()];
        let stop = AtomicBool::new(false);
        let hit = unchanged_extraction(&file, &hashes, &stop)
            .unwrap()
            .unwrap();
        assert_eq!(hit["sha256"], old);
        assert!(hit["unchanged"] == true && hit.get("extractedText").is_none());
        fs::write(&file, b"change").unwrap();
        assert!(
            unchanged_extraction(&file, &hashes, &stop)
                .unwrap()
                .is_none()
        );
        stop.store(true, Ordering::Release);
        assert!(unchanged_extraction(&file, &hashes, &stop).is_err());
        fs::remove_file(&file).unwrap();
        assert!(unchanged_extraction(&file, &hashes, &stop).is_err());
    }

    #[test]
    fn standalone_requires_a_manifest_entry_and_exact_native_libraries() {
        let dir =
            TemporaryDirectory(std::env::temp_dir().join(format!("sbk-engine-{}", Uuid::new_v4())));
        let engine = dir.0.join(ENGINE_RELATIVE);
        let sidecar = dir.0.join("original");
        fs::create_dir_all(engine.parent().unwrap()).unwrap();
        fs::write(&engine, b"test").unwrap();
        let mut files = BTreeMap::new();
        assert_eq!(packaged_program(&sidecar, &dir.0, &files).unwrap(), sidecar);
        files.insert(
            ENGINE_RELATIVE.to_string(),
            RuntimeFileMeta {
                size_bytes: 4,
                sha256: sha256_file(&engine).unwrap(),
            },
        );
        assert_eq!(packaged_program(&sidecar, &dir.0, &files).unwrap(), engine);
        verify_runtime_resources(&dir.0, &files, false).unwrap();
        fs::write(&engine, b"edit").unwrap();
        assert!(verify_runtime_resources(&dir.0, &files, true).is_err());
        fs::write(dir.0.join("engine/extra.dll"), b"extra").unwrap();
        assert!(packaged_program(&sidecar, &dir.0, &files).is_err());
        fs::remove_file(&engine).unwrap();
        assert!(verify_runtime_resources(&dir.0, &files, false).is_err());
    }

    #[test]
    fn search_attachment_stays_in_current_module() {
        let root =
            TemporaryDirectory(std::env::temp_dir().join(format!("sbk-search-{}", Uuid::new_v4())));
        let relative = "attachments/staff/item/cert.pdf";
        let path = root.0.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "test").unwrap();
        assert_eq!(
            validated_search_attachment(&root.0, relative).unwrap(),
            path.canonicalize().unwrap()
        );
        for invalid in [
            "attachments/staff/../staff/item/cert.pdf",
            "attachments/staff/item/cert.pdf:alt",
            "attachments/staff/item/./cert.pdf",
            "../attachments/staff/item/cert.pdf",
        ] {
            assert!(validated_search_attachment(&root.0, invalid).is_err());
        }
        #[cfg(unix)]
        {
            let alias = "attachments/staff/item/alias.pdf";
            std::os::unix::fs::symlink(&path, root.0.join(alias)).unwrap();
            assert!(validated_search_attachment(&root.0, alias).is_err());
        }
    }

    #[test]
    fn attachment_sessions_accept_uuid_and_legacy_demo_ids_only() {
        assert!(valid_attachment_session_id(&Uuid::new_v4().to_string()));
        assert!(valid_attachment_session_id(
            "demo-procurement-security-audit"
        ));
        assert!(!valid_attachment_session_id(
            "demo-procurement-../../secret"
        ));
        assert!(!valid_attachment_session_id("ordinary-record-id"));
    }

    #[test]
    fn submission_capture_rolls_back_its_own_copies_when_second_digest_differs() {
        let root = TemporaryDirectory(
            std::env::temp_dir().join(format!("sbk-capture-test-{}", Uuid::new_v4())),
        );
        let input = root.0.join("captured");
        fs::create_dir_all(&input).unwrap();
        let id = Uuid::new_v4().to_string();
        let previous = root
            .0
            .join("attachment-staging")
            .join("procurement")
            .join(&id)
            .join("existing.pdf");
        fs::create_dir_all(previous.parent().unwrap()).unwrap();
        fs::write(&previous, b"already staged").unwrap();
        let first = input.join("document-0.pdf");
        fs::write(&first, b"approved proposal").unwrap();
        fs::write(input.join("document-1.docx"), b"later edit").unwrap();
        let digest = sha256_file(&first).unwrap();
        let wrong_digest = "0".repeat(64);
        let selection = vec![
            serde_json::json!({"name": "КП.pdf", "sha256": digest}),
            serde_json::json!({"name": "ТП.docx", "sha256": wrong_digest}),
        ];
        let mut result = serde_json::json!({"documents": [
            {"fileName": "КП.pdf", "packagePath": "КП.pdf", "sha256": digest},
            {"fileName": "ТП.docx", "packagePath": "ТП.docx", "sha256": wrong_digest}
        ]});
        assert!(finish_submission_capture(&root.0, &id, &input, &selection, &mut result).is_err());
        assert_eq!(fs::read_dir(previous.parent().unwrap()).unwrap().count(), 1);
        assert_eq!(fs::read(&previous).unwrap(), b"already staged");
    }

    #[test]
    fn xlsx_round_trip_preserves_unicode_cells() {
        let path = std::env::temp_dir().join(format!("sbk-tools-{}.xlsx", Uuid::new_v4()));
        write_xlsx(
            path.to_string_lossy().into_owned(),
            SpreadsheetData {
                date_columns: None,
                sheet_name: Some("Договоры".to_string()),
                rows: vec![
                    vec![
                        "Номер".to_string(),
                        "Заказчик".to_string(),
                        "Стоимость".to_string(),
                    ],
                    vec![
                        "18/24".to_string(),
                        "АО Энергосеть".to_string(),
                        "72000".to_string(),
                    ],
                ],
            },
        )
        .expect("xlsx write");
        let restored = read_xlsx(path.to_string_lossy().into_owned()).expect("xlsx read");
        assert_eq!(restored.sheet_name.as_deref(), Some("Договоры"));
        assert_eq!(restored.rows[1][1], "АО Энергосеть");
        let mut workbook = open_workbook_auto(&path).expect("open typed workbook");
        let range = workbook.worksheet_range("Договоры").expect("typed sheet");
        assert!(matches!(
            range.get((1, 2)),
            Some(calamine::Data::Float(72000.0))
        ));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn databases_are_isolated_by_module() {
        let root = std::env::temp_dir().join(format!("sbk-tools-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let calculator = open_database(&root, "calculator").expect("calculator db");
        calculator.execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES ('one', 'test', '{}', 0, 'now', 'now')",
            [],
        ).expect("insert");
        let staff = open_database(&root, "staff").expect("staff db");
        let count: i64 = staff
            .query_row("SELECT COUNT(*) FROM records", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0);
        let tender_calendar = open_database(&root, "tender-calendar").expect("calendar db");
        let calendar_count: i64 = tender_calendar
            .query_row("SELECT COUNT(*) FROM records", [], |row| row.get(0))
            .expect("calendar count");
        assert_eq!(calendar_count, 0);
        drop(calculator);
        drop(staff);
        drop(tender_calendar);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn backup_uses_consistent_sqlite_snapshot_and_checksums() {
        let root = std::env::temp_dir().join(format!("sbk-tools-backup-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let workspace = Workspace::for_test(root.clone(), true);
        let connection = open_database(&root, "calculator").expect("database");
        connection
            .execute(
                "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES ('calc', 'Тест', '{}', 0, 'now', 'now')",
                [],
            )
            .expect("insert");
        drop(connection);

        let info = create_backup_impl(&workspace, Some("calculator".to_string())).expect("backup");
        let file = File::open(&info.path).expect("backup file");
        let mut archive = zip::ZipArchive::new(file).expect("zip");
        let manifest: BackupManifest = {
            let mut entry = archive.by_name("manifest.json").expect("manifest");
            let mut text = String::new();
            entry.read_to_string(&mut text).expect("read manifest");
            serde_json::from_str(&text).expect("parse manifest")
        };
        assert_eq!(manifest.backup_format_version, 2);
        assert_eq!(manifest.modules, vec!["calculator"]);
        let expected = manifest
            .files
            .get("calculator/data.sqlite3")
            .expect("database checksum");
        let restore_stage = root.join("runtime-cache").join("restore-test");
        fs::create_dir_all(restore_stage.join("calculator")).expect("restore stage");
        let extracted = restore_stage.join("calculator").join("data.sqlite3");
        {
            let mut entry = archive
                .by_name("calculator/data.sqlite3")
                .expect("database entry");
            let mut output = File::create(&extracted).expect("output");
            std::io::copy(&mut entry, &mut output).expect("extract");
        }
        assert_eq!(sha256_file(&extracted).expect("hash"), expected.sha256);
        validate_sqlite_files(&restore_stage, &["calculator".to_string()])
            .expect("snapshot integrity");
        let restored = Connection::open(&extracted).expect("open snapshot");
        let count: i64 = restored
            .query_row("SELECT COUNT(*) FROM records", [], |row| row.get(0))
            .expect("query snapshot");
        assert_eq!(count, 1);
        drop(restored);
        drop(workspace);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn read_only_viewer_exports_records_and_attachments_outside_workspace() {
        let root = std::env::temp_dir().join(format!("sbk-tools-export-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let workspace = Workspace::for_test(root.clone(), false);
        let relative = "attachments/staff/person/certificate.pdf";
        let attachment = root.join(relative);
        fs::create_dir_all(attachment.parent().expect("attachment parent"))
            .expect("attachment directory");
        fs::write(&attachment, b"certificate").expect("attachment");
        let education_relative = "attachments/staff/person/education.pdf";
        let education_attachment = root.join(education_relative);
        fs::write(&education_attachment, b"education").expect("education attachment");
        let excluded_relative = "attachments/staff/other/private.pdf";
        let excluded_attachment = root.join(excluded_relative);
        fs::create_dir_all(excluded_attachment.parent().expect("excluded parent"))
            .expect("excluded directory");
        fs::write(&excluded_attachment, b"private").expect("excluded attachment");
        let connection = open_database(&root, "staff").expect("database");
        connection.execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES ('person', 'Иванов', ?1, 0, 'now', 'now')",
            [serde_json::json!({"disclosureAllowed":true,"notes":"private-qa","documents": [{"relativePath": relative,"sha256":sha256_file(&attachment).unwrap()}, {"relativePath": education_relative}]}).to_string()],
        ).expect("insert");
        connection.execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES ('other', 'Петров', ?1, 0, 'now', 'now')",
            [serde_json::json!({"documents": [{"relativePath": excluded_relative}]}).to_string()],
        ).expect("insert excluded");
        drop(connection);
        let destination = root.with_extension("viewer-export.zip");
        let selected = HashSet::from(["person".to_string()]);
        let selected_attachments = HashSet::from([relative.to_string()]);
        create_registry_archive_impl(
            &workspace,
            "staff",
            &destination,
            Some(&selected),
            Some(&selected_attachments),
        )
        .expect("archive");
        let mut archive =
            zip::ZipArchive::new(File::open(&destination).expect("open archive")).expect("zip");
        let records: Vec<Value> = {
            let mut entry = archive.by_name("records.json").expect("records");
            let mut text = String::new();
            entry.read_to_string(&mut text).expect("records text");
            serde_json::from_str(&text).expect("records json")
        };
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["id"], "1");
        assert!(!records[0].to_string().contains("private-qa"));
        assert!(
            archive
                .by_name("attachments/staff/001/document-001.pdf")
                .is_ok()
        );
        assert!(archive.by_name(relative).is_err());
        assert!(archive.by_name(education_relative).is_err());
        assert!(archive.by_name(excluded_relative).is_err());
        drop(archive);
        fs::remove_file(destination).expect("remove export");
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn registry_archive_rejects_attachment_symlink_outside_workspace() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("sbk-tools-export-link-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let workspace = Workspace::for_test(root.clone(), true);
        let outside = root.with_extension("secret.txt");
        fs::write(&outside, b"secret").expect("outside file");
        let relative = "attachments/staff/person/linked.pdf";
        let attachment = root.join(relative);
        fs::create_dir_all(attachment.parent().expect("attachment parent"))
            .expect("attachment directory");
        symlink(&outside, &attachment).expect("symlink");
        let connection = open_database(&root, "staff").expect("database");
        connection.execute(
            "INSERT INTO records(id, title, payload, archived, created_at, updated_at) VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            params!["person", "Person", serde_json::json!({ "documents": [{ "relativePath": relative }] }).to_string(), "now"],
        ).expect("record");
        drop(connection);
        let result =
            create_registry_archive_impl(&workspace, "staff", &root.join("export.zip"), None, None);
        let error = match result {
            Ok(_) => panic!("symlink must fail"),
            Err(error) => error,
        };
        assert!(error.contains("Символические ссылки"));
        assert!(!root.join("export.zip.part").exists());
        let _ = fs::remove_file(outside);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn backup_path_allowlist_rejects_traversal_and_other_modules() {
        let modules = HashSet::from(["calculator".to_string()]);
        assert!(valid_archive_path(
            Path::new("calculator/data.sqlite3"),
            &modules
        ));
        assert!(valid_archive_path(
            Path::new("attachments/calculator/id/file.pdf"),
            &modules
        ));
        assert!(!valid_archive_path(Path::new("../escape"), &modules));
        assert!(!valid_archive_path(
            Path::new("staff/data.sqlite3"),
            &modules
        ));
    }

    #[test]
    fn database_v1_migrates_to_v3_without_losing_records() {
        let root = std::env::temp_dir().join(format!("sbk-tools-migration-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let path = root.join("calculator").join("data.sqlite3");
        let legacy = Connection::open(&path).expect("legacy database");
        legacy
            .execute_batch(
                "CREATE TABLE records (
                    id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, payload TEXT NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL,
                    action TEXT NOT NULL, snapshot TEXT, created_at TEXT NOT NULL
                );
                INSERT INTO records VALUES ('legacy', 'Старый расчёт', '{}', 0, 'now', 'now');
                PRAGMA user_version = 1;",
            )
            .expect("legacy schema");
        drop(legacy);

        let migrated = open_database(&root, "calculator").expect("migration");
        let version: i64 = migrated
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("version");
        let records: i64 = migrated
            .query_row("SELECT COUNT(*) FROM records", [], |row| row.get(0))
            .expect("records");
        migrated
            .execute(
                "INSERT INTO drafts(key, payload, updated_at) VALUES ('current', '{}', 'now')",
                [],
            )
            .expect("draft table");
        assert_eq!(version, 3);
        assert_eq!(records, 1);
        let migration_backups = fs::read_dir(root.join("backups"))
            .expect("backups")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("before-migration-calculator-")
            })
            .count();
        assert_eq!(migration_backups, 1);
        drop(migrated);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn procurement_migration_creates_separate_ai_ready_tables() {
        let root = std::env::temp_dir().join(format!("sbk-tools-ai-migration-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let connection = open_database(&root, "procurement").expect("migration");
        for table in [
            "intelligence_providers",
            "analysis_jobs",
            "analysis_artifacts",
            "analysis_suggestions",
            "analysis_evidence",
            "document_versions",
            "document_text_extractions",
        ] {
            let exists: i64 = connection
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("schema query");
            assert_eq!(exists, 1, "missing table {table}");
        }
        let columns: Vec<String> = {
            let mut statement = connection
                .prepare("PRAGMA table_info(intelligence_providers)")
                .expect("pragma");
            statement
                .query_map([], |row| row.get(1))
                .expect("columns")
                .collect::<rusqlite::Result<Vec<_>>>()
                .expect("collect")
        };
        assert!(columns.contains(&"secret_reference".to_string()));
        assert!(!columns.contains(&"token".to_string()));
        drop(connection);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn encrypted_backup_round_trip_rejects_wrong_password() {
        let root = std::env::temp_dir().join(format!("sbk-tools-encryption-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("temp");
        let source = root.join("source.sbkbackup");
        let encrypted = root.join("source.sbkbackup.enc");
        let restored = root.join("restored.sbkbackup");
        fs::write(&source, b"synthetic non-confidential backup").expect("source");
        encrypt_backup(&source, &encrypted, "correct horse battery").expect("encrypt");
        assert!(decrypt_backup(&encrypted, &restored, "wrong password").is_err());
        decrypt_backup(&encrypted, &restored, "correct horse battery").expect("decrypt");
        assert_eq!(
            fs::read(restored).expect("restored"),
            b"synthetic non-confidential backup"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn partial_backup_guard_removes_unfinished_plaintext() {
        let path =
            std::env::temp_dir().join(format!("sbk-partial-{}.sbkbackup.part", Uuid::new_v4()));
        fs::write(&path, b"partial confidential backup").expect("partial file");
        {
            let _guard = PartialBackup {
                path: path.clone(),
                committed: false,
            };
        }
        assert!(!path.exists());
    }

    #[test]
    fn backup_rotation_keeps_newest_and_all_pinned_copies() {
        let root = std::env::temp_dir().join(format!("sbk-rotation-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let backups = root.join("backups");
        let pinned = "pinned.sbkbackup";
        fs::write(backups.join("old.sbkbackup"), b"old").expect("old");
        std::thread::sleep(Duration::from_millis(5));
        let workspace = Workspace::for_test(root.clone(), true);
        let valid = create_backup_impl(&workspace, None).expect("new verified copy");
        fs::rename(valid.path, backups.join("new.sbkbackup")).unwrap();
        drop(workspace);
        fs::write(backups.join(pinned), b"pinned").expect("pinned");
        write_pinned_backups(&root, &HashSet::from([pinned.to_string()])).expect("pin");
        assert_eq!(rotate_backups_impl(&root, 1, 3650).expect("rotation"), 1);
        assert!(!backups.join("old.sbkbackup").exists());
        assert!(backups.join("new.sbkbackup").exists());
        assert!(backups.join(pinned).exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn staged_attachments_are_finalized_and_can_be_rolled_back() {
        let root = std::env::temp_dir().join(format!("sbk-tools-staging-{}", Uuid::new_v4()));
        ensure_workspace(&root).expect("workspace");
        let record_id = Uuid::new_v4().to_string();
        let relative = PathBuf::from("attachment-staging")
            .join("staff")
            .join(&record_id)
            .join("file.pdf");
        let source = root.join(&relative);
        fs::create_dir_all(source.parent().expect("parent")).expect("staging directory");
        fs::write(&source, b"attachment").expect("staged attachment");
        // Attachment commands serialize portable slash-separated paths on all
        // platforms. Exercise the same wire format, not Windows PathBuf syntax.
        let mut payload = serde_json::json!({ "document": {
            "relativePath": relative.to_string_lossy().replace('\\', "/")
        } });
        let mut moves = Vec::new();
        finalize_staged_attachments(&mut payload, &root, "staff", &record_id, &mut moves)
            .expect("finalize");
        let final_relative = payload["document"]["relativePath"]
            .as_str()
            .expect("final path");
        assert!(Path::new(final_relative).starts_with(Path::new("attachments").join("staff")));
        assert!(root.join(final_relative).is_file());
        assert!(!source.exists());
        rollback_attachment_moves(&moves);
        assert!(source.is_file());
        assert!(!root.join(final_relative).exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn contract_selection_exports_valid_docx_and_pdf() {
        let requested_root = std::env::var_os("SBK_REPORT_TEST_OUTPUT").map(PathBuf::from);
        let root = requested_root.clone().unwrap_or_else(|| {
            std::env::temp_dir().join(format!("sbk-tools-report-{}", Uuid::new_v4()))
        });
        fs::create_dir_all(&root).expect("temp");
        let report = ContractReportData {
            title: "Подбор опыта для закупки".to_string(),
            criteria: "информационная безопасность".to_string(),
            rows: vec![ContractReportRow {
                legal_entity: "ООО СБК".to_string(),
                number: "42".to_string(),
                date: "01.05.2026".to_string(),
                customer: "Заказчик".to_string(),
                subject: "Аудит информационной безопасности".to_string(),
                amount: "1 000 000 ₽".to_string(),
                period: "2025—2026".to_string(),
                disclosure_status: "Запрещено раскрывать".to_string(),
            }],
        };
        let docx = root.join("report.docx");
        write_contract_report_docx(
            docx.to_string_lossy().into_owned(),
            ContractReportData {
                title: report.title.clone(),
                criteria: report.criteria.clone(),
                rows: report
                    .rows
                    .iter()
                    .map(|row| ContractReportRow {
                        legal_entity: row.legal_entity.clone(),
                        number: row.number.clone(),
                        date: row.date.clone(),
                        customer: row.customer.clone(),
                        subject: row.subject.clone(),
                        amount: row.amount.clone(),
                        period: row.period.clone(),
                        disclosure_status: row.disclosure_status.clone(),
                    })
                    .collect(),
            },
        )
        .expect("docx");
        let mut archive = zip::ZipArchive::new(File::open(&docx).expect("open docx")).expect("zip");
        let mut xml = String::new();
        archive
            .by_name("word/document.xml")
            .expect("document xml")
            .read_to_string(&mut xml)
            .expect("read");
        assert!(xml.contains("ООО СБК"));
        let pdf = root.join("report.pdf");
        write_contract_report_pdf(pdf.to_string_lossy().into_owned(), report).expect("pdf");
        assert!(fs::read(&pdf).expect("read pdf").starts_with(b"%PDF"));
        if requested_root.is_none() {
            let _ = fs::remove_dir_all(root);
        }
    }

    #[test]
    fn supplied_registry_files_are_supported_when_requested() {
        let Some(docx) = std::env::var_os("SBK_TEST_CONTRACT_DOCX") else {
            return;
        };
        let contract_table = read_docx_table(PathBuf::from(docx).to_string_lossy().into_owned())
            .expect("contract DOCX");
        assert_eq!(contract_table.rows.len(), 95);
        assert!(
            contract_table.rows[0]
                .iter()
                .any(|cell| cell.contains("Название организации"))
        );
        let Some(xlsx) = std::env::var_os("SBK_TEST_STAFF_XLSX") else {
            return;
        };
        let staff_table =
            read_xlsx(PathBuf::from(xlsx).to_string_lossy().into_owned()).expect("staff XLSX");
        assert!(staff_table.rows.len() >= 27);
        assert!(staff_table.rows[0].iter().any(|cell| cell.trim() == "ФИО"));
    }
}
