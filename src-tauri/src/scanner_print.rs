//! Print only registered scanner PDFs. Both platforms present a printer dialog,
//! never a silent default-printer action. No browser chrome or preview is printed.
use crate::{AppState, network_diagnostics, scanner_outputs::ScannerOutputs};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

static PRINTING: AtomicBool = AtomicBool::new(false);

struct PrintGuard;
impl Drop for PrintGuard {
    fn drop(&mut self) {
        PRINTING.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) async fn print_scanner_output(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<bool, String> {
    let permit = network_diagnostics::enter_operation()?;
    let outputs = state.scanner_outputs.clone();
    if PRINTING.swap(true, Ordering::AcqRel) {
        return Err("Закройте текущее окно печати, прежде чем выбрать другой документ.".into());
    }
    let guard = PrintGuard;
    tauri::async_runtime::spawn_blocking(move || {
        let (_permit, _guard) = (permit, guard);
        #[cfg(target_os = "macos")]
        let dialog = |file: &Path| {
            // Validate on the worker. Only the application UI thread may present
            // an AppKit print panel. Keep the guard until the user finishes.
            let file = file.to_owned();
            let (send, receive) = std::sync::mpsc::channel();
            app.run_on_main_thread(move || {
                let _ = send.send(print_dialog(&file));
            })
            .map_err(|_| "Не удалось показать окно печати.")?;
            receive.recv().map_err(|_| "Окно печати закрыто.")?
        };
        #[cfg(not(target_os = "macos"))]
        let dialog = {
            let _ = app;
            print_dialog
        };
        with_pdf(&outputs, Path::new(&path), dialog)
    })
    .await
    .map_err(|error| format!("Не удалось открыть окно печати: {error}"))?
}

fn with_pdf(
    outputs: &ScannerOutputs,
    requested: &Path,
    print: impl FnOnce(&Path) -> Result<bool, String>,
) -> Result<bool, String> {
    // File-only resolution also re-checks the signature after saving.
    let path = outputs.resolve(requested, true)?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        return Err("Печатать можно только сохранённые сканером файлы PDF.".into());
    }
    print(&path)
}

#[cfg(any(target_os = "macos", windows, test))]
fn outcome(status: &str) -> Result<bool, String> {
    match status.trim() {
        "submitted" => Ok(true),
        "cancelled" => Ok(false),
        "invalid" => Err("Не удалось прочитать PDF для печати. Проверьте сохранённый файл.".into()),
        "no-printer" => Err("Принтеры не найдены. Проверьте настройки печати в Windows.".into()),
        "failed" => Err("Ошибка при передаче документа принтеру. Проверьте очередь печати.".into()),
        _ => Err("Не удалось открыть системное окно печати. Откройте PDF и выберите печать в программе просмотра.".into()),
    }
}

#[cfg(windows)]
fn run_dialog(command: &mut std::process::Command) -> Result<bool, String> {
    // The path is never substituted into executable text. The subprocess reports
    // ASCII status codes only, independent of OS locale and document name.
    let output = command
        .output()
        .map_err(|error| format!("Не удалось запустить окно печати: {error}"))?;
    if !output.status.success() {
        return outcome("");
    }
    outcome(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(target_os = "macos")]
fn print_dialog(path: &Path) -> Result<bool, String> {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::NSPrintInfo;
    use objc2_foundation::{NSCopying, NSString, NSURL};
    use objc2_pdf_kit::{PDFDocument, PDFPrintScalingMode};

    let mtm = MainThreadMarker::new().ok_or("Недоступен интерфейс печати macOS.")?;
    let Some(url) = NSURL::from_file_path(path) else {
        return outcome("invalid");
    };
    let info = NSPrintInfo::sharedPrintInfo().copy();
    // SAFETY: PDFKit receives a file URL and an owned copy of NSPrintInfo on
    // the main thread. Both and the document live through the modal operation.
    let Some(pdf) = (unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }) else {
        return outcome("invalid");
    };
    if unsafe { pdf.isLocked() || !pdf.allowsPrinting() || pdf.pageCount() == 0 } {
        return outcome("invalid");
    }
    let Some(operation) = (unsafe {
        pdf.printOperationForPrintInfo_scalingMode_autoRotate(
            Some(&info),
            PDFPrintScalingMode::PageScaleDownToFit,
            true,
            mtm,
        )
    }) else {
        return outcome("unavailable");
    };
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        operation.setJobTitle(Some(&NSString::from_str(name)));
    }
    operation.setShowsPrintPanel(true);
    operation.setShowsProgressPanel(true);
    if !operation.showsPrintPanel() {
        return outcome("unavailable");
    }
    Ok(operation.runOperation())
}

#[cfg(windows)]
fn print_dialog(path: &Path) -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;

    // Windows shell "print" can skip the printer dialog entirely. Use the
    // Windows PDF decoder and the WinForms dialog instead. Keep only the
    // current page in memory and render after confirmation, at up to 300 dpi.
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Runtime.WindowsRuntime
$storageFile = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$pdfType = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$streamType = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$optionsType = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
$tasks = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1
}
$asyncOp = $tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$asyncAction = $tasks | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Read-Operation($operation, $type) {
    $task = $asyncOp.MakeGenericMethod($type).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}
try {
    $file = Read-Operation ($storageFile::GetFileFromPathAsync($env:SBK_PRINT_PDF)) $storageFile
    $pdf = Read-Operation ($pdfType::LoadFromFileAsync($file)) $pdfType
    if (!$pdf.PageCount) { return 'invalid' }
} catch { return 'invalid' }
if (![System.Drawing.Printing.PrinterSettings]::InstalledPrinters.Count) { return 'no-printer' }
$doc = [System.Drawing.Printing.PrintDocument]::new()
$dialog = [System.Windows.Forms.PrintDialog]::new()
try {
    $doc.DocumentName = [IO.Path]::GetFileName($env:SBK_PRINT_PDF)
    $settings = $doc.PrinterSettings
    $settings.MinimumPage = 1
    $settings.MaximumPage = [int]$pdf.PageCount
    $settings.FromPage = 1
    $settings.ToPage = [int]$pdf.PageCount
    $dialog.Document = $doc
    $dialog.AllowSomePages = $true
    $dialog.UseEXDialog = $true
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return 'cancelled' }
    $range = @{ current = 1; last = [int]$pdf.PageCount }
    if ($doc.PrinterSettings.PrintRange -eq [System.Drawing.Printing.PrintRange]::SomePages) {
        $range.current = $doc.PrinterSettings.FromPage
        $range.last = $doc.PrinterSettings.ToPage
    }
    if ($range.current -lt 1 -or $range.last -gt $pdf.PageCount -or $range.last -lt $range.current) { return 'invalid' }
    $doc.add_PrintPage({
        param($sender, $eventArgs)
        $page = $pdf.GetPage($range.current - 1)
        $buffer = $streamType::new()
        $stream = $image = $null
        try {
            $size = $page.Size
            $scale = [Math]::Min(300.0 / 96, 5000.0 / [Math]::Max($size.Width, $size.Height))
            $options = $optionsType::new()
            $options.DestinationWidth = [uint32][Math]::Max(1.0, $size.Width * $scale)
            $options.DestinationHeight = [uint32][Math]::Max(1.0, $size.Height * $scale)
            $action = $page.RenderToStreamAsync($buffer, $options)
            $asyncAction.Invoke($null, @($action)).GetAwaiter().GetResult()
            $buffer.Seek(0)
            $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsStream($buffer)
            $image = [System.Drawing.Image]::FromStream($stream)
            $area = $eventArgs.PageSettings.PrintableArea
            if (($image.Width -gt $image.Height) -ne ($area.Width -gt $area.Height)) {
                $image.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone)
            }
            # PDF dimensions are in 1/96 inch, PrintDocument uses 1/100 inch.
            # Like PDFKit, shrink oversized pages without enlarging small ones.
            $fit = [Math]::Min(100.0 / (96.0 * $scale), [Math]::Min($area.Width / $image.Width, $area.Height / $image.Height))
            $w = $image.Width * $fit
            $h = $image.Height * $fit
            $box = [System.Drawing.RectangleF]::new(($area.Width - $w)/2, ($area.Height - $h)/2, $w, $h)
            $eventArgs.Graphics.DrawImage($image, $box)
            $range.current++
            $eventArgs.HasMorePages = $range.current -le $range.last
        } catch {
            $eventArgs.Cancel = $true
            throw
        } finally {
            if ($image) { $image.Dispose() }
            if ($stream) { $stream.Dispose() } else { $buffer.Dispose() }
            $page.Dispose()
        }
    })
    # PrintController may set Cancel on the event after EndPrint is raised.
    $doc.add_EndPrint({ param($sender, $eventArgs) $range.finished = $eventArgs })
    $doc.Print()
    if (!$range.finished -or $range.finished.Cancel -or $range.current -le $range.last) { return 'cancelled' }
    return 'submitted'
} catch { return 'failed' }
finally { $dialog.Dispose(); $doc.Dispose() }
"#;
    let windows = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("Не удалось определить системную папку Windows.")?;
    run_dialog(
        std::process::Command::new(windows.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW: the native PrintDialog is the only UI.
            .env("SBK_PRINT_PDF", crate::scanner_outputs::shell_path(path)?)
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", SCRIPT]),
    )
}

#[cfg(not(any(windows, target_os = "macos")))]
fn print_dialog(_: &Path) -> Result<bool, String> {
    Err("Печать из СБК доступна в приложении для Windows и macOS.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_a_registered_pdf_can_reach_the_dialog() {
        let root = std::env::temp_dir().join(format!("sbk-print-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let scoped = ScannerOutputs::default();
        let pdf = root.join("Счёт $ (тест).PDF");
        let jpg = root.join("image.jpg");
        fs::write(&pdf, b"%PDF-1.7\n%%EOF").unwrap();
        fs::write(&jpg, b"\xff\xd8\xff12345").unwrap();
        let reject = |_: &Path| -> Result<bool, String> { panic!("unexpected dialog") };
        assert!(with_pdf(&scoped, &pdf, reject).is_err());
        scoped.register(&pdf, &pdf).unwrap();
        scoped
            .register_conversion(&root, &pdf, "jpeg", [jpg.as_path()].into_iter())
            .unwrap();
        assert!(with_pdf(&scoped, &jpg, reject).is_err());
        assert!(with_pdf(&scoped, &root, reject).is_err());
        assert!(
            !with_pdf(&scoped, &pdf, |path| {
                assert_eq!(path, pdf.canonicalize().unwrap());
                Ok(false)
            })
            .unwrap()
        );
        fs::write(&pdf, b"not a PDF").unwrap();
        assert!(with_pdf(&scoped, &pdf, reject).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn never_report_success_for_cancellation_or_a_bridge_error() {
        assert_eq!(outcome("submitted\r\n"), Ok(true));
        assert_eq!(outcome("cancelled\n"), Ok(false));
        for failure in ["", "invalid", "no-printer", "failed", "error"] {
            assert!(outcome(failure).is_err());
        }
    }
}
