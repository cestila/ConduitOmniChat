//! Port de la lógica pura de `gui/save-attachment.js` (T4): expansión de `~`,
//! `defaultPath` del diálogo y formas exactas de respuesta.
//!
//! El canal `conduit:saveAttachmentAs` todavía no está cableado porque depende
//! del cliente gRPC (`downloadAttachment` y `getSettings`), que es la parte
//! pendiente del port de `conduit-client.js`.
#![allow(dead_code)] // El canal se cablea en T4b cuando exista el cliente gRPC.

use std::path::Path;

use serde_json::{json, Value};

/// `gui/save-attachment.js:15`: mensaje exacto cuando la descarga no queda
/// cacheada.
pub const DOWNLOAD_FAILED_MESSAGE: &str = "No se pudo descargar el archivo";

/// `expandHome` de `gui/save-attachment.js:4-9`.
pub fn expand_home(dir: &str, home: &str) -> String {
    if dir.is_empty() {
        return String::new();
    }
    if dir == "~" {
        return home.to_string();
    }
    if let Some(rest) = dir.strip_prefix("~/") {
        return Path::new(home).join(rest).to_string_lossy().to_string();
    }
    dir.to_string()
}

/// `options.defaultPath` del diálogo de guardado (`gui/save-attachment.js:26-27`):
/// `dir ? path.join(dir, fileName) : fileName`, con
/// `fileName = attachment.file_name || path.basename(localPath)`.
pub fn default_save_path(
    download_directory: &str,
    home: &str,
    file_name: &str,
    local_path: &str,
) -> String {
    let resolved_name = if file_name.is_empty() {
        Path::new(local_path)
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default()
    } else {
        file_name.to_string()
    };
    let dir = expand_home(download_directory, home);
    if dir.is_empty() {
        resolved_name
    } else {
        Path::new(&dir)
            .join(&resolved_name)
            .to_string_lossy()
            .to_string()
    }
}

/// `{ canceled: true }` (`gui/save-attachment.js:32`).
pub fn canceled_response() -> Value {
    json!({ "canceled": true })
}

/// `{ canceled: false, path }` (`gui/save-attachment.js:35`).
pub fn saved_response(path: &str) -> Value {
    json!({ "canceled": false, "path": path })
}

/// `{ error }` (`gui/save-attachment.js:37`).
pub fn error_response(message: &str) -> Value {
    json!({ "error": message })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_home_matches_save_attachment_js() {
        assert_eq!(expand_home("", "/home/tester"), "");
        assert_eq!(expand_home("~", "/home/tester"), "/home/tester");
        assert_eq!(
            expand_home("~/Descargas", "/home/tester"),
            "/home/tester/Descargas"
        );
        assert_eq!(expand_home("/data/dl", "/home/tester"), "/data/dl");
        assert_eq!(expand_home("~/a/b", "/home/tester"), "/home/tester/a/b");
    }

    #[test]
    fn default_save_path_matches_the_dialog_default_path_cases() {
        assert_eq!(
            default_save_path("~/Descargas", "/home/tester", "doc.pdf", "/m/doc.pdf"),
            "/home/tester/Descargas/doc.pdf"
        );
        assert_eq!(
            default_save_path("/data/dl", "/home/tester", "f.txt", "/m/f.txt"),
            "/data/dl/f.txt"
        );
        assert_eq!(
            default_save_path("~", "/home/tester", "f.txt", "/m/f.txt"),
            "/home/tester/f.txt"
        );
        assert_eq!(
            default_save_path("", "/home/tester", "f.txt", "/m/f.txt"),
            "f.txt"
        );
        assert_eq!(
            default_save_path("", "/home/tester", "", "/m/doc.pdf"),
            "doc.pdf"
        );
        assert_eq!(
            default_save_path("~/dl", "/home/tester", "", "/m/doc.pdf"),
            "/home/tester/dl/doc.pdf"
        );
    }

    #[test]
    fn responses_keep_the_exact_save_attachment_js_shapes() {
        assert_eq!(canceled_response(), json!({ "canceled": true }));
        assert_eq!(
            saved_response("/dest/out.pdf"),
            json!({ "canceled": false, "path": "/dest/out.pdf" })
        );
        assert_eq!(
            error_response(DOWNLOAD_FAILED_MESSAGE),
            json!({ "error": "No se pudo descargar el archivo" })
        );
    }
}
