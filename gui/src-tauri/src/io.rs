//! Canales de I/O del shell (T4): `conduit:pickFiles` y
//! `conduit:saveTempAttachment`.
//!
//! - `pickFiles` abre el diálogo nativo (`tauri-plugin-dialog`) con el mismo
//!   título que `gui/main.js:638` y devuelve `[{ path, name, size }]`. Los paths
//!   elegidos por el usuario se registran como grants en
//!   `local_media::MediaGrantState` para que `local-media://` los sirva (antes
//!   respondían 404 por quedar fuera de la allowlist).
//! - `saveTempAttachment` escribe el buffer en un directorio de staging
//!   `conduit-paste-*` (ya permitido por `local_media`) y devuelve el path o
//!   `""` en error, como `gui/main.js:660-673`. El buffer viaja desde la webview
//!   como `{ "__conduit_binary__": "<base64>" }` (el IPC JSON de Tauri no
//!   transporta binarios).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::local_media;

/// Clave del envoltorio con el que el shim manda binarios por el IPC JSON.
pub const BINARY_ENVELOPE_KEY: &str = "__conduit_binary__";
/// Prefijo del directorio de staging de adjuntos pegados (`gui/main.js:663`).
pub const PASTE_STAGING_PREFIX: &str = "conduit-paste-";
/// Título del diálogo de adjuntos (`gui/main.js:638`).
pub const PICK_DIALOG_TITLE: &str = "Attach files";
/// Nombre por defecto cuando el llamador no manda uno (`gui/main.js:665`).
pub const DEFAULT_PASTED_NAME: &str = "pasted-file";

/// Decodifica `{ "__conduit_binary__": "<base64>" }` al buffer original.
pub fn decode_binary_value(value: &Value) -> Option<Vec<u8>> {
    let encoded = value.as_object()?.get(BINARY_ENVELOPE_KEY)?.as_str()?;
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
}

/// `path.basename(String(name || 'pasted-file'))` con separadores POSIX y
/// Windows. A diferencia de Electron, `..` y `.` caen al nombre por defecto
/// para que el staging nunca escriba fuera de su directorio.
pub fn safe_file_name(name: &str, fallback: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    let base = trimmed
        .rsplit(|ch| ch == '/' || ch == '\\')
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() || base == "." || base == ".." {
        return fallback.to_string();
    }
    base.to_string()
}

/// Payload de `conduit:pickFiles` (`gui/main.js:642-651`): un objeto por path
/// con `{ path, name, size }`; si `statSync` fallaría, `size` es 0.
pub fn picked_files_payload(paths: &[PathBuf]) -> Vec<Value> {
    paths
        .iter()
        .map(|path| {
            let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            json!({
                "path": path.to_string_lossy(),
                "name": name,
                "size": size,
            })
        })
        .collect()
}

/// Crea `temp_root/<prefix><pid>-<nanos>-<n>` con `create_dir` exclusivo
/// (equivalente a `fs.mkdtempSync`).
pub fn create_staging_dir(temp_root: &Path, prefix: &str) -> std::io::Result<PathBuf> {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    for _ in 0..64 {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        let dir = temp_root.join(format!("{}{}-{}-{}", prefix, std::process::id(), nanos, n));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not create a staging directory",
    ))
}

/// Escribe `bytes` en un staging `conduit-paste-*` y devuelve el path escrito.
pub fn stage_temp_attachment(
    temp_root: &Path,
    name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let dir = create_staging_dir(temp_root, PASTE_STAGING_PREFIX).map_err(|err| err.to_string())?;
    let safe_name = safe_file_name(name, DEFAULT_PASTED_NAME);
    let path = dir.join(safe_name);
    std::fs::write(&path, bytes).map_err(|err| err.to_string())?;
    Ok(path)
}

/// Respuesta de `conduit:saveTempAttachment`: el path escrito, o `""` en error
/// (`gui/main.js:662-672`).
pub fn save_temp_attachment_response(args: &Value, temp_root: &Path) -> String {
    let bytes = match args.get(0).and_then(decode_binary_value) {
        Some(bytes) => bytes,
        None => return String::new(),
    };
    let name = args
        .get(1)
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_PASTED_NAME);
    match stage_temp_attachment(temp_root, name, &bytes) {
        Ok(path) => path.to_string_lossy().to_string(),
        Err(_) => String::new(),
    }
}

/// `conduit:pickFiles`: diálogo nativo multiselección; cancelar o fallar
/// devuelve `[]`. Cada path elegido queda autorizado para `local-media://`.
pub fn handle_pick_files(app: &AppHandle) -> Result<Value, String> {
    let picked = app
        .dialog()
        .file()
        .set_title(PICK_DIALOG_TITLE)
        .blocking_pick_files();
    let paths: Vec<PathBuf> = match picked {
        Some(files) => files
            .into_iter()
            .filter_map(|file| file.into_path().ok())
            .collect(),
        None => Vec::new(),
    };
    if let Some(state) = app.try_state::<local_media::MediaGrantState>() {
        for path in &paths {
            let _ = state.grant(path);
        }
    }
    Ok(Value::Array(picked_files_payload(&paths)))
}

/// `conduit:saveTempAttachment`.
pub fn handle_save_temp_attachment(args: &Value) -> Result<Value, String> {
    Ok(Value::String(save_temp_attachment_response(
        args,
        &std::env::temp_dir(),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use tauri::http::StatusCode;

    fn envelope(bytes: &[u8]) -> Value {
        json!({ BINARY_ENVELOPE_KEY: base64::engine::general_purpose::STANDARD.encode(bytes) })
    }

    #[test]
    fn decode_binary_value_decodes_the_shim_envelope() {
        assert_eq!(
            decode_binary_value(&envelope(b"opaque-bytes")).as_deref(),
            Some(&b"opaque-bytes"[..])
        );
        assert_eq!(decode_binary_value(&envelope(b"")), Some(Vec::new()));
        assert_eq!(decode_binary_value(&json!("plain string")), None);
        assert_eq!(decode_binary_value(&json!(null)), None);
        assert_eq!(
            decode_binary_value(&json!({ BINARY_ENVELOPE_KEY: "no-es-base64!!" })),
            None
        );
    }

    #[test]
    fn safe_file_name_matches_basename_and_rejects_traversal_names() {
        assert_eq!(safe_file_name("evil.png", DEFAULT_PASTED_NAME), "evil.png");
        assert_eq!(safe_file_name("../evil.png", DEFAULT_PASTED_NAME), "evil.png");
        assert_eq!(
            safe_file_name("C:\\Users\\tester\\foto.PNG", DEFAULT_PASTED_NAME),
            "foto.PNG"
        );
        assert_eq!(safe_file_name("", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
        assert_eq!(safe_file_name("..", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
        assert_eq!(safe_file_name("a/b/", DEFAULT_PASTED_NAME), DEFAULT_PASTED_NAME);
    }

    #[test]
    fn picked_files_payload_matches_the_electron_shape() {
        let dir = TempDir::new("conduit-pick-test-");
        let photo = dir.path().join("Photo.PNG");
        std::fs::write(&photo, b"12345").unwrap();
        let empty = dir.path().join("vacio.pdf");
        std::fs::write(&empty, b"").unwrap();
        let missing = dir.path().join("missing.bin");

        let payload = picked_files_payload(&[photo.clone(), empty.clone(), missing.clone()]);
        assert_eq!(
            payload[0],
            json!({
                "path": photo.to_string_lossy(),
                "name": "Photo.PNG",
                "size": 5,
            })
        );
        assert_eq!(payload[1]["name"], json!("vacio.pdf"));
        assert_eq!(payload[1]["size"], json!(0));
        assert_eq!(payload[2]["name"], json!("missing.bin"));
        assert_eq!(payload[2]["size"], json!(0));
    }

    #[test]
    fn staged_temp_attachments_land_in_an_allowlisted_paste_directory() {
        let temp = TempDir::new("conduit-tmp-root-");
        let path = stage_temp_attachment(temp.path(), "Foto 1.PNG", b"png-bytes").unwrap();

        let dir_name = path
            .parent()
            .and_then(|parent| parent.file_name())
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        assert!(
            dir_name.starts_with(PASTE_STAGING_PREFIX),
            "dir={}",
            dir_name
        );
        assert_eq!(path.file_name().unwrap(), "Foto 1.PNG");
        assert_eq!(std::fs::read(&path).unwrap(), b"png-bytes");

        let policy = local_media::MediaPolicy {
            media_root: None,
            temp_root: temp.path().to_path_buf(),
            max_bytes: local_media::MAX_MEDIA_BYTES,
            grants: local_media::MediaGrants::default(),
        };
        let url = format!("local-media://localhost{}", path.to_str().unwrap());
        let response = local_media::local_media_response_with(&url, &policy);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"png-bytes");

        let second = stage_temp_attachment(temp.path(), "Foto 1.PNG", b"png-bytes").unwrap();
        assert_ne!(second.parent(), path.parent());
    }

    #[test]
    fn save_temp_attachment_response_returns_the_path_or_an_empty_string() {
        let temp = TempDir::new("conduit-tmp-root-");
        let args = json!([envelope(b"clipboard-bytes"), "../note.txt"]);
        let path = save_temp_attachment_response(&args, temp.path());
        assert!(!path.is_empty(), "path={}", path);
        assert_eq!(std::fs::read(&path).unwrap(), b"clipboard-bytes");
        assert_eq!(Path::new(&path).file_name().unwrap(), "note.txt");

        let missing_buffer = json!([null, "note.txt"]);
        assert_eq!(save_temp_attachment_response(&missing_buffer, temp.path()), "");
    }
}
