//! Port de `gui/save-attachment.js` (T4 lógica pura, T4c canal cableado):
//! expansión de `~`, `defaultPath` del diálogo, formas exactas de respuesta y el
//! flujo de `conduit:saveAttachmentAs` (descarga gRPC → `getSettings` → diálogo
//! de guardado → copia).

use std::path::Path;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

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

/// Normaliza el argumento del canal a un objeto JSON (`attachment || {}` de
/// `gui/main.js:672`).
pub fn attachment_from_args(args: &Value) -> Value {
    match args.get(0) {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    }
}

/// `attachment.download_status !== 'cached' || !attachment.local_path`
/// (`gui/save-attachment.js:14`).
pub fn attachment_needs_download(attachment: &Value) -> bool {
    let cached = attachment.get("download_status").and_then(Value::as_str) == Some("cached");
    !cached || attachment_local_path(attachment).is_none()
}

/// `local_path` no vacío del adjunto.
pub fn attachment_local_path(attachment: &Value) -> Option<String> {
    attachment
        .get("local_path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .map(str::to_string)
}

/// `result.download_status === 'cached' && result.local_path` de
/// `gui/save-attachment.js:17`.
pub fn downloaded_local_path(download: &Value) -> Option<String> {
    let cached = download.get("download_status").and_then(Value::as_str) == Some("cached");
    if !cached {
        return None;
    }
    download
        .get("local_path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .map(str::to_string)
}

/// Resuelve el path local a copiar: el del adjunto si ya está cacheado o el de
/// la descarga; si no, `Err("No se pudo descargar el archivo")`.
pub fn resolve_save_source(attachment: &Value, download: Option<&Value>) -> Result<String, String> {
    if !attachment_needs_download(attachment) {
        return attachment_local_path(attachment)
            .ok_or_else(|| DOWNLOAD_FAILED_MESSAGE.to_string());
    }
    match download {
        Some(download) => {
            downloaded_local_path(download).ok_or_else(|| DOWNLOAD_FAILED_MESSAGE.to_string())
        }
        None => Err(DOWNLOAD_FAILED_MESSAGE.to_string()),
    }
}

/// `defaultPath` del diálogo: `expandHome(settings.download_directory)` y
/// `attachment.file_name || basename(local_path)` (`gui/save-attachment.js:24-27`).
pub fn save_default_path(
    attachment: &Value,
    local_path: &str,
    settings: &Value,
    home: &str,
) -> String {
    let download_directory = settings
        .get("download_directory")
        .and_then(Value::as_str)
        .unwrap_or("");
    let file_name = attachment
        .get("file_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    default_save_path(download_directory, home, file_name, local_path)
}

/// Divide el `defaultPath` en `(directorio, nombre)` para el diálogo de Tauri
/// (`set_directory` + `set_file_name`).
pub fn dialog_directory_and_name(default_path: &str) -> (Option<String>, String) {
    let path = Path::new(default_path);
    match path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .filter(|name| !name.is_empty())
    {
        Some(name) => {
            let directory = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .map(|parent| parent.to_string_lossy().to_string());
            (directory, name)
        }
        None => (None, default_path.to_string()),
    }
}

/// `fs.copyFile(localPath, choice.filePath)`.
pub fn copy_saved_file(local_path: &str, destination: &str) -> Result<(), String> {
    std::fs::copy(local_path, destination)
        .map(|_| ())
        .map_err(|err| err.to_string())
}

/// Flujo completo de `gui/save-attachment.js:12-38` con las dependencias
/// externas inyectadas (gRPC, diálogo y copia), para poder testearlo sin red,
/// sin diálogo real y sin daemon.
pub fn save_attachment_flow(
    attachment: &Value,
    home: &str,
    download: &dyn Fn(&str) -> Result<Value, String>,
    settings: &dyn Fn() -> Result<Value, String>,
    pick_destination: &dyn Fn(&str) -> Option<String>,
    copy: &dyn Fn(&str, &str) -> Result<(), String>,
) -> Value {
    let download_result = if attachment_needs_download(attachment) {
        let attachment_id = attachment.get("id").and_then(Value::as_str).unwrap_or("");
        match download(attachment_id) {
            Ok(result) => Some(result),
            Err(message) => return error_response(&message),
        }
    } else {
        None
    };
    let local_path = match resolve_save_source(attachment, download_result.as_ref()) {
        Ok(path) => path,
        Err(message) => return error_response(&message),
    };
    let settings_value = match settings() {
        Ok(value) => value,
        Err(message) => return error_response(&message),
    };
    let default_path = save_default_path(attachment, &local_path, &settings_value, home);
    let destination = match pick_destination(&default_path) {
        Some(path) => path,
        None => return canceled_response(),
    };
    match copy(&local_path, &destination) {
        Ok(()) => saved_response(&destination),
        Err(message) => error_response(&message),
    }
}

/// Diálogo de guardado nativo (`showSaveDialog` de `gui/save-attachment.js:29-31`).
fn pick_save_path(app: &AppHandle, default_path: &str) -> Option<String> {
    let (directory, name) = dialog_directory_and_name(default_path);
    let mut builder = app.dialog().file();
    if let Some(directory) = directory {
        builder = builder.set_directory(directory);
    }
    if !name.is_empty() {
        builder = builder.set_file_name(name);
    }
    builder
        .blocking_save_file()
        .and_then(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().to_string())
}

/// `conduit:saveAttachmentAs`.
pub fn handle_save_attachment_as(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let attachment = attachment_from_args(args);
    let home = app
        .path()
        .home_dir()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    Ok(save_attachment_flow(
        &attachment,
        &home,
        &|attachment_id| crate::grpc::download_attachment_blocking(attachment_id, true),
        &|| crate::grpc::get_settings_blocking(),
        &|default_path| pick_save_path(app, default_path),
        &copy_saved_file,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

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

    #[test]
    fn attachment_from_args_defaults_to_an_empty_object() {
        assert_eq!(attachment_from_args(&json!([])), json!({}));
        assert_eq!(attachment_from_args(&json!([null])), json!({}));
        assert_eq!(attachment_from_args(&json!(["texto"])), json!({}));
        assert_eq!(
            attachment_from_args(&json!([{ "id": "att-1" }])),
            json!({ "id": "att-1" })
        );
    }

    #[test]
    fn attachment_needs_download_matches_the_cached_condition() {
        assert!(!attachment_needs_download(
            &json!({ "download_status": "cached", "local_path": "/media/a.pdf" })
        ));
        assert!(attachment_needs_download(
            &json!({ "download_status": "failed", "local_path": "/media/a.pdf" })
        ));
        assert!(attachment_needs_download(
            &json!({ "download_status": "cached", "local_path": "" })
        ));
        assert!(attachment_needs_download(
            &json!({ "download_status": "cached" })
        ));
        assert!(attachment_needs_download(&json!({})));
    }

    #[test]
    fn resolve_save_source_uses_the_download_and_keeps_the_exact_failure_message() {
        let cached = json!({ "download_status": "cached", "local_path": "/media/a.pdf" });
        assert_eq!(resolve_save_source(&cached, None), Ok("/media/a.pdf".to_string()));

        let pending = json!({ "id": "att-1", "download_status": "downloading" });
        let downloaded = json!({ "download_status": "cached", "local_path": "/media/b.pdf" });
        assert_eq!(
            resolve_save_source(&pending, Some(&downloaded)),
            Ok("/media/b.pdf".to_string())
        );
        assert_eq!(
            resolve_save_source(&pending, Some(&json!({ "download_status": "failed" }))),
            Err("No se pudo descargar el archivo".to_string())
        );
        assert_eq!(
            resolve_save_source(
                &pending,
                Some(&json!({ "download_status": "cached", "local_path": "" }))
            ),
            Err("No se pudo descargar el archivo".to_string())
        );
        assert_eq!(
            resolve_save_source(&pending, None),
            Err("No se pudo descargar el archivo".to_string())
        );
    }

    #[test]
    fn save_default_path_uses_the_attachment_name_or_the_local_basename() {
        let attachment = json!({ "file_name": "doc.pdf" });
        let settings = json!({ "download_directory": "~/Descargas" });
        assert_eq!(
            save_default_path(&attachment, "/media/x.pdf", &settings, "/home/tester"),
            "/home/tester/Descargas/doc.pdf"
        );

        let unnamed = json!({});
        assert_eq!(
            save_default_path(&unnamed, "/media/doc.pdf", &settings, "/home/tester"),
            "/home/tester/Descargas/doc.pdf"
        );
        assert_eq!(
            save_default_path(&unnamed, "/media/doc.pdf", &json!({}), "/home/tester"),
            "doc.pdf"
        );
    }

    #[test]
    fn dialog_directory_and_name_splits_the_default_path() {
        assert_eq!(
            dialog_directory_and_name("/home/tester/Descargas/doc.pdf"),
            (Some("/home/tester/Descargas".to_string()), "doc.pdf".to_string())
        );
        assert_eq!(
            dialog_directory_and_name("doc.pdf"),
            (None, "doc.pdf".to_string())
        );
    }

    #[test]
    fn copy_saved_file_copies_the_bytes_and_reports_errors() {
        let dir = TempDir::new("conduit-save-copy-");
        let source = dir.path().join("origen.pdf");
        let destination = dir.path().join("destino.pdf");
        std::fs::write(&source, b"pdf-bytes").unwrap();
        assert_eq!(
            copy_saved_file(
                &source.to_string_lossy(),
                &destination.to_string_lossy()
            ),
            Ok(())
        );
        assert_eq!(std::fs::read(&destination).unwrap(), b"pdf-bytes");

        let missing = dir.path().join("no-existe.pdf");
        assert!(copy_saved_file(
            &missing.to_string_lossy(),
            &destination.to_string_lossy()
        )
        .is_err());
    }

    #[test]
    fn save_attachment_flow_skips_the_download_when_cached_and_copies_to_the_choice() {
        let attachment = json!({
            "id": "att-1",
            "file_name": "doc.pdf",
            "download_status": "cached",
            "local_path": "/media/doc.pdf",
        });
        let downloads = std::cell::RefCell::new(Vec::<String>::new());
        let copies = std::cell::RefCell::new(Vec::<(String, String)>::new());
        let dialog_paths = std::cell::RefCell::new(Vec::<String>::new());
        let result = save_attachment_flow(
            &attachment,
            "/home/tester",
            &|id| {
                downloads.borrow_mut().push(id.to_string());
                Err("no debería descargar".to_string())
            },
            &|| Ok(json!({ "download_directory": "~/Descargas" })),
            &|default_path| {
                dialog_paths.borrow_mut().push(default_path.to_string());
                Some("/destino/doc.pdf".to_string())
            },
            &|from, to| {
                copies.borrow_mut().push((from.to_string(), to.to_string()));
                Ok(())
            },
        );
        assert_eq!(result, saved_response("/destino/doc.pdf"));
        assert!(downloads.borrow().is_empty());
        assert_eq!(*dialog_paths.borrow(), vec!["/home/tester/Descargas/doc.pdf".to_string()]);
        assert_eq!(
            *copies.borrow(),
            vec![("/media/doc.pdf".to_string(), "/destino/doc.pdf".to_string())]
        );
    }

    #[test]
    fn save_attachment_flow_downloads_first_then_cancels() {
        let attachment = json!({ "id": "att-2", "file_name": "foto.png", "download_status": "downloading" });
        let downloads = std::cell::RefCell::new(Vec::<String>::new());
        let result = save_attachment_flow(
            &attachment,
            "/home/tester",
            &|id| {
                downloads.borrow_mut().push(id.to_string());
                Ok(json!({ "download_status": "cached", "local_path": "/media/foto.png" }))
            },
            &|| Ok(json!({})),
            &|default_path| {
                assert_eq!(default_path, "foto.png");
                None
            },
            &|_, _| Err("no se debe copiar si se cancela".to_string()),
        );
        assert_eq!(result, canceled_response());
        assert_eq!(*downloads.borrow(), vec!["att-2".to_string()]);
    }

    #[test]
    fn save_attachment_flow_maps_every_failure_to_the_exact_error_shape() {
        let pending = json!({ "id": "att-3", "file_name": "a.pdf", "download_status": "failed" });
        let no_dialog = |_: &str| -> Option<String> { panic!("el diálogo no debe abrirse") };
        let no_copy = |_: &str, _: &str| -> Result<(), String> { Ok(()) };

        // Descarga OK pero no cacheada → mensaje exacto.
        let result = save_attachment_flow(
            &pending,
            "/home/tester",
            &|_| Ok(json!({ "download_status": "failed" })),
            &|| Ok(json!({})),
            &no_dialog,
            &no_copy,
        );
        assert_eq!(
            result,
            json!({ "error": "No se pudo descargar el archivo" })
        );

        // Error gRPC en la descarga → su mensaje.
        let result = save_attachment_flow(
            &pending,
            "/home/tester",
            &|_| Err("14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051".to_string()),
            &|| Ok(json!({})),
            &no_dialog,
            &no_copy,
        );
        assert_eq!(
            result,
            json!({ "error": "14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051" })
        );

        // Error gRPC en getSettings → su mensaje (save-attachment.js no lo traga).
        let cached = json!({ "download_status": "cached", "local_path": "/media/a.pdf" });
        let result = save_attachment_flow(
            &cached,
            "/home/tester",
            &|_| Ok(Value::Null),
            &|| Err("5 NOT_FOUND: settings".to_string()),
            &no_dialog,
            &no_copy,
        );
        assert_eq!(result, json!({ "error": "5 NOT_FOUND: settings" }));

        // Error de copia → su mensaje.
        let result = save_attachment_flow(
            &cached,
            "/home/tester",
            &|_| Ok(Value::Null),
            &|| Ok(json!({})),
            &|_| Some("/destino/a.pdf".to_string()),
            &|_, _| Err("Permission denied".to_string()),
        );
        assert_eq!(result, json!({ "error": "Permission denied" }));
    }
}
