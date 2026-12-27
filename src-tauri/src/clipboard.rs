//! Windows WebView2 can resolve writeText even when another process has the
//! clipboard open. Accept success only from the OS. This command never reads
//! existing clipboard data and the dispatcher admits only the main webview.
const COPY_FAILED: &str = "Не удалось записать текст в буфер обмена. Повторите копирование.";

fn unicode_text(text: &str) -> Result<Vec<u16>, &'static str> {
    // CF_UNICODETEXT is a NUL-terminated UTF-16 string with CRLF line breaks.
    if text.contains('\0') {
        return Err(COPY_FAILED);
    }
    let mut output = Vec::with_capacity(text.len() + 1);
    let mut previous_cr = false;
    for unit in text.encode_utf16() {
        if unit == 10 && !previous_cr {
            output.push(13);
        }
        output.push(unit);
        previous_cr = unit == 13;
    }
    output.push(0);
    Ok(output)
}

#[cfg(windows)]
#[tauri::command]
pub(crate) fn write_clipboard_text(
    window: tauri::WebviewWindow,
    text: String,
) -> Result<(), &'static str> {
    use windows_sys::Win32::{
        Foundation::GlobalFree,
        System::{
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
        },
        UI::WindowsAndMessaging::GetForegroundWindow,
    };
    const CF_UNICODETEXT: u32 = 13;
    let owner = window.hwnd().map_err(|_| COPY_FAILED)?.0;
    let data = unicode_text(&text)?;
    let bytes = std::mem::size_of_val(data.as_slice());
    // SAFETY: the live top-level main window owns the clipboard. All calls
    // including CloseClipboard run in the same synchronous dispatch worker.
    // The global handle is either freed here or handed to Windows, never both.
    unsafe {
        if owner.is_null() || GetForegroundWindow() != owner {
            return Err(COPY_FAILED);
        }
        let memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if memory.is_null() {
            return Err(COPY_FAILED);
        }
        let ptr = GlobalLock(memory).cast::<u16>();
        if ptr.is_null() {
            GlobalFree(memory);
            return Err(COPY_FAILED);
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr, data.len());
        GlobalUnlock(memory);
        if GetForegroundWindow() != owner || OpenClipboard(owner) == 0 {
            GlobalFree(memory);
            return Err(COPY_FAILED);
        }
        let sent = GetForegroundWindow() == owner
            && EmptyClipboard() != 0
            && !SetClipboardData(CF_UNICODETEXT, memory).is_null();
        let closed = CloseClipboard() != 0;
        if !sent {
            GlobalFree(memory);
        }
        if sent && closed {
            Ok(())
        } else {
            Err(COPY_FAILED)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn russian_and_surrogate_pairs_survive_windows_line_endings() {
        let data = unicode_text("СБК\n📄\r\nСтрока 3\n").unwrap();
        assert_eq!(data.last(), Some(&0));
        assert_eq!(
            String::from_utf16(&data[..data.len() - 1]).unwrap(),
            "СБК\r\n📄\r\nСтрока 3\r\n"
        );
        assert_eq!(unicode_text("").unwrap(), [0]);
    }

    #[test]
    fn embedded_nul_never_claims_to_copy_a_truncated_string() {
        assert_eq!(unicode_text("начало\0конец"), Err(COPY_FAILED));
    }
}
