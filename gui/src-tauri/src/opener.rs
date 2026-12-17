//! `conduit:openPath` y `conduit:openExternal` (T4c): allowlist de esquemas de
//! `gui/main.js` sobre `tauri-plugin-opener`.
//!
//! `gui/main.js:686-695` (`conduit:openExternal`) acepta sólo `http(s)://` y
//! `gui/main.js:115-119` (`setWindowOpenHandler`) acepta `http(s)://` y
//! `mailto:`; el port aplica la unión de ambas listas (http/https/mailto) a las
//! dos superficies. Cualquier otro esquema (`file:`, `javascript:`, `data:`,
//! `smb:`, …) se rechaza con `false` sin invocar al opener.

use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// Resultado de clasificar el argumento de `conduit:openPath`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenTarget<'a> {
    /// Path del filesystem (se abre con `open_path`).
    Path(&'a str),
    /// URL con esquema permitido (se abre con `open_url`).
    Url(&'a str),
    /// Vacío o esquema fuera de la allowlist.
    Rejected,
}

/// Esquema de una URL (`scheme:`), si el string empieza con uno válido
/// (`[A-Za-z][A-Za-z0-9+.-]*`). Devuelve el esquema sin los dos puntos.
pub fn url_scheme(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let first = *bytes.first()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    for (index, byte) in bytes.iter().enumerate().skip(1) {
        if *byte == b':' {
            return Some(value[..index].to_string());
        }
        if !(byte.is_ascii_alphanumeric() || *byte == b'+' || *byte == b'.' || *byte == b'-') {
            return None;
        }
    }
    None
}

/// Allowlist combinada de `gui/main.js`: `http://`, `https://` (con `//`, como
/// el regex `^https?://` de `openExternal`) y `mailto:` (del
/// `setWindowOpenHandler`), sin distinguir mayúsculas/minúsculas.
pub fn external_url_allowed(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

/// Drive de Windows (`C:\...`, `C:/...` o `C:`): no es un esquema de URL.
fn is_windows_drive(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
        return false;
    }
    matches!(bytes.get(2), None | Some(b'/') | Some(b'\\'))
}

/// `conduit:openPath`: un path normal va a `open_path`; si trae esquema de URL
/// se valida contra la misma allowlist (los botones de `gui/src/app.js:1767`
/// pasan URLs a `openPath`). Un drive de Windows (`C:\...`/`C:/...`) sigue
/// siendo un path.
pub fn classify_open_path(value: &str) -> OpenTarget<'_> {
    if value.is_empty() {
        return OpenTarget::Rejected;
    }
    match url_scheme(value) {
        Some(scheme) => {
            if scheme.len() == 1 && is_windows_drive(value) {
                return OpenTarget::Path(value);
            }
            if external_url_allowed(value) {
                OpenTarget::Url(value)
            } else {
                OpenTarget::Rejected
            }
        }
        None => OpenTarget::Path(value),
    }
}

/// `conduit:openExternal`.
pub fn handle_open_external(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let url = match args.get(0).and_then(Value::as_str) {
        Some(url) if external_url_allowed(url) => url,
        _ => return Ok(Value::Bool(false)),
    };
    Ok(Value::Bool(
        app.opener().open_url(url, None::<&str>).is_ok(),
    ))
}

/// `conduit:openPath`.
pub fn handle_open_path(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let raw = match args.get(0).and_then(Value::as_str) {
        Some(raw) if !raw.is_empty() => raw,
        _ => return Ok(Value::Bool(false)),
    };
    let opener = app.opener();
    let opened = match classify_open_path(raw) {
        OpenTarget::Path(path) => opener.open_path(path, None::<&str>).is_ok(),
        OpenTarget::Url(url) => opener.open_url(url, None::<&str>).is_ok(),
        OpenTarget::Rejected => false,
    };
    Ok(Value::Bool(opened))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_scheme_reads_the_prefix_before_the_colon() {
        assert_eq!(url_scheme("https://example.com/x").as_deref(), Some("https"));
        assert_eq!(url_scheme("mailto:ana@example.com").as_deref(), Some("mailto"));
        assert_eq!(url_scheme("file:///etc/passwd").as_deref(), Some("file"));
        assert_eq!(url_scheme("C:\\Users\\tester\\doc.pdf").as_deref(), Some("C"));
        assert_eq!(url_scheme("/tmp/a:b"), None);
        assert_eq!(url_scheme("1abc:x"), None);
        assert_eq!(url_scheme(""), None);
        assert_eq!(url_scheme("sin-esquema.pdf"), None);
    }

    #[test]
    fn external_url_allowed_matches_the_main_js_allowlist() {
        assert!(external_url_allowed("http://example.com"));
        assert!(external_url_allowed("https://example.com/a?b=1"));
        assert!(external_url_allowed("HTTPS://EXAMPLE.COM"));
        assert!(external_url_allowed("mailto:ana@example.com"));
        assert!(!external_url_allowed("ftp://example.com"));
        assert!(!external_url_allowed("file:///etc/passwd"));
        assert!(!external_url_allowed("javascript:alert(1)"));
        assert!(!external_url_allowed("data:text/html,<b>x</b>"));
        assert!(!external_url_allowed("smb://host/share"));
        assert!(!external_url_allowed("http:example.com"));
        assert!(!external_url_allowed(" https://example.com"));
        assert!(!external_url_allowed("httpx://example.com"));
        assert!(!external_url_allowed(""));
    }

    #[test]
    fn classify_open_path_splits_paths_from_urls_and_rejects_other_schemes() {
        assert_eq!(classify_open_path("/tmp/doc.pdf"), OpenTarget::Path("/tmp/doc.pdf"));
        assert_eq!(
            classify_open_path("C:\\Users\\tester\\doc.pdf"),
            OpenTarget::Path("C:\\Users\\tester\\doc.pdf")
        );
        assert_eq!(classify_open_path("C:/Users/tester/doc.pdf"), OpenTarget::Path("C:/Users/tester/doc.pdf"));
        assert_eq!(
            classify_open_path("https://example.com/botón"),
            OpenTarget::Url("https://example.com/botón")
        );
        assert_eq!(
            classify_open_path("mailto:ana@example.com"),
            OpenTarget::Url("mailto:ana@example.com")
        );
        assert_eq!(classify_open_path("file:///etc/passwd"), OpenTarget::Rejected);
        assert_eq!(classify_open_path("javascript:alert(1)"), OpenTarget::Rejected);
        assert_eq!(classify_open_path("data:text/html,x"), OpenTarget::Rejected);
        assert_eq!(classify_open_path("smb://host/share"), OpenTarget::Rejected);
        assert_eq!(classify_open_path("http:example.com"), OpenTarget::Rejected);
        assert_eq!(classify_open_path(""), OpenTarget::Rejected);
    }
}
