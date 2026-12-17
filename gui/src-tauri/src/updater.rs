//! Port de `gui/updater-guard.js` (T4) y backend firmado del updater (T5).
//!
//! - Detección del modo de empaquetado (`detect_packaging_mode`,
//!   `is_path_writable`, `platform_name`) y respuesta de `conduit:getAppInfo`.
//! - `conduit:checkAppUpdate`, `conduit:downloadAppUpdate` y
//!   `conduit:installAppUpdate` usan `tauri-plugin-updater` (`UpdaterExt`): la
//!   pubkey y los endpoints viven en `tauri.conf.json` y la clave privada de
//!   firma sólo en el entorno de CI (nunca en el repo).
//! - Los eventos `conduit:appUpdateEvent` (`checking-for-update`,
//!   `update-available`, `update-not-available`, `download-progress`,
//!   `update-downloaded`, `update-error`) mantienen la forma que escucha
//!   `gui/src/app.js`.
//! - Las respuestas de los canales conservan las formas exactas de
//!   `gui/main.js:466-519`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Mismo string que `gui/main.js:514` (`No downloaded update ready to install`).
pub const NO_DOWNLOADED_UPDATE_MESSAGE: &str = "No downloaded update ready to install";

/// Evento que reemplaza a `webContents.send('conduit:appUpdateEvent', ...)`.
pub const APP_UPDATE_EVENT_NAME: &str = "conduit:appUpdateEvent";

/// Atraso del chequeo en segundo plano al arrancar (`gui/main.js:893`).
pub const BACKGROUND_CHECK_DELAY: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackagingInfo {
    pub packaging_mode: &'static str,
    pub self_update_supported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateSummary {
    pub version: String,
    pub release_date: String,
    pub release_name: String,
    pub release_notes: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallOutcome {
    NotReady,
    Installed,
    Failed(String),
}

struct DownloadedUpdate {
    update: Update,
    bytes: Vec<u8>,
}

/// Estado del updater: último `Update` anunciado por `check` y bytes ya
/// descargados y verificados por `download` (equivalente a `updateDownloaded`
/// de `gui/main.js`).
#[derive(Default)]
pub struct UpdaterState {
    available: Mutex<Option<Update>>,
    downloaded: Mutex<Option<DownloadedUpdate>>,
}

impl UpdaterState {
    pub fn downloaded_ready(&self) -> bool {
        self.downloaded
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }
}

pub fn platform_name(os: &str) -> &str {
    match os {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

pub fn is_path_writable(target: &Path) -> bool {
    if target.as_os_str().is_empty() {
        return false;
    }
    let parent = match target.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    writable_path(target) && writable_path(parent)
}

#[cfg(unix)]
fn writable_path(path: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    match CString::new(path.as_os_str().as_bytes()) {
        Ok(c_path) => unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 },
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn writable_path(path: &Path) -> bool {
    std::fs::OpenOptions::new().write(true).open(path).is_ok()
}

pub fn detect_packaging_mode(
    is_packaged: bool,
    platform: &str,
    env: &HashMap<String, String>,
    is_writable: Option<&dyn Fn(&str) -> bool>,
) -> PackagingInfo {
    let dev = PackagingInfo {
        packaging_mode: "dev",
        self_update_supported: false,
    };
    if !is_packaged {
        return dev;
    }
    match platform {
        "win32" => {
            if env
                .get("PORTABLE_EXECUTABLE_DIR")
                .map(|value| !value.is_empty())
                .unwrap_or(false)
            {
                PackagingInfo {
                    packaging_mode: "win32-portable",
                    self_update_supported: false,
                }
            } else {
                PackagingInfo {
                    packaging_mode: "win32-nsis",
                    self_update_supported: true,
                }
            }
        }
        "darwin" => PackagingInfo {
            packaging_mode: "darwin",
            self_update_supported: true,
        },
        "linux" => {
            let app_image = env
                .get("APPIMAGE")
                .map(|value| value.trim().to_string())
                .unwrap_or_default();
            if app_image.is_empty() {
                return PackagingInfo {
                    packaging_mode: "archive",
                    self_update_supported: false,
                };
            }
            if app_image == "/nix/store" || app_image.starts_with("/nix/store/") {
                return PackagingInfo {
                    packaging_mode: "nix-appimage",
                    self_update_supported: false,
                };
            }
            let writable = match is_writable {
                Some(checker) => checker(&app_image),
                None => is_path_writable(Path::new(&app_image)),
            };
            if !writable {
                return PackagingInfo {
                    packaging_mode: "appimage-readonly",
                    self_update_supported: false,
                };
            }
            PackagingInfo {
                packaging_mode: "appimage",
                self_update_supported: true,
            }
        }
        _ => PackagingInfo {
            packaging_mode: "unknown",
            self_update_supported: false,
        },
    }
}

fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}

/// `{ version, platform, packagingMode, selfUpdateSupported }`, misma forma que
/// `getAppInfo()` de `gui/main.js:21-33`.
pub fn app_info(
    version: &str,
    os: &str,
    is_packaged: bool,
    env: &HashMap<String, String>,
) -> Value {
    let platform = platform_name(os);
    let info = detect_packaging_mode(is_packaged, platform, env, None);
    json!({
        "version": version,
        "platform": platform,
        "packagingMode": info.packaging_mode,
        "selfUpdateSupported": info.self_update_supported,
    })
}

/// En Tauri "empaquetado" es el binario release (`!cfg!(debug_assertions)`), el
/// equivalente de `app.isPackaged` en Electron.
pub fn app_info_for(app: &AppHandle) -> Value {
    let version = app.package_info().version.to_string();
    let env = env_map();
    app_info(
        &version,
        std::env::consts::OS,
        !cfg!(debug_assertions),
        &env,
    )
}

pub fn handle_get_app_info(app: &AppHandle) -> Result<Value, String> {
    Ok(app_info_for(app))
}

pub fn self_update_enabled(info: &Value) -> bool {
    info.get("selfUpdateSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Resumen puro de un `Update` para las respuestas/eventos (sin depender del
/// tipo del plugin en los tests).
pub fn summarize_update(
    version: &str,
    body: Option<&str>,
    date: Option<&str>,
    raw_json: &Value,
) -> UpdateSummary {
    let release_date = raw_json
        .get("pub_date")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| date.map(str::to_string))
        .unwrap_or_default();
    let release_name = raw_json
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    UpdateSummary {
        version: version.to_string(),
        release_date,
        release_name,
        release_notes: body.unwrap_or_default().to_string(),
    }
}

fn summary_from_update(update: &Update) -> UpdateSummary {
    let date = update.date.map(|value| value.to_string());
    summarize_update(
        &update.version,
        update.body.as_deref(),
        date.as_deref(),
        &update.raw_json,
    )
}

/// Payload de `conduit:appUpdateEvent`: `{ type, ...data }`, la misma forma que
/// `sendAppUpdateEvent` de `gui/main.js:36-41`.
pub fn app_update_event(event_type: &str, data: Value) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("type".to_string(), Value::String(event_type.to_string()));
    if let Value::Object(extra) = data {
        for (key, value) in extra {
            payload.insert(key, value);
        }
    }
    Value::Object(payload)
}

fn emit_update_event(app: &AppHandle, event_type: &str, data: Value) {
    let _ = app.emit(APP_UPDATE_EVENT_NAME, app_update_event(event_type, data));
}

/// `gui/main.js:476-484`: sin updater (empaquetado sin self-update) responde
/// `{ supported:false, updateAvailable:false, packagingMode }`; con soporte,
/// refleja el resultado de `Updater::check`.
pub fn check_app_update_response(
    info: &Value,
    result: Result<Option<UpdateSummary>, String>,
) -> Value {
    if !self_update_enabled(info) {
        return json!({
            "supported": false,
            "updateAvailable": false,
            "packagingMode": info.get("packagingMode").cloned().unwrap_or(Value::Null),
        });
    }
    match result {
        Ok(Some(summary)) => json!({
            "supported": true,
            "updateAvailable": true,
            "updateInfo": {
                "version": summary.version,
                "releaseDate": summary.release_date,
            },
        }),
        Ok(None) => json!({
            "supported": true,
            "updateAvailable": false,
            "updateInfo": Value::Null,
        }),
        Err(err) => json!({
            "supported": true,
            "updateAvailable": false,
            "error": err,
        }),
    }
}

/// `gui/main.js:496-505`.
pub fn download_app_update_response(info: &Value, result: Result<(), String>) -> Value {
    if !self_update_enabled(info) {
        return json!({ "supported": false, "started": false });
    }
    match result {
        Ok(()) => json!({ "supported": true, "started": true, "downloaded": true }),
        Err(err) => json!({ "supported": true, "started": false, "error": err }),
    }
}

/// `gui/main.js:507-518`.
pub fn install_app_update_response(info: &Value, outcome: InstallOutcome) -> Value {
    if !self_update_enabled(info) {
        return json!({ "supported": false, "installed": false });
    }
    match outcome {
        InstallOutcome::NotReady => json!({
            "supported": true,
            "installed": false,
            "error": NO_DOWNLOADED_UPDATE_MESSAGE,
        }),
        InstallOutcome::Installed => json!({ "supported": true, "installed": true }),
        InstallOutcome::Failed(err) => json!({
            "supported": true,
            "installed": false,
            "error": err,
        }),
    }
}

fn check_for_update(app: &AppHandle, background: bool) -> Result<Option<UpdateSummary>, String> {
    emit_update_event(app, "checking-for-update", json!({}));
    let task_app = app.clone();
    let result = crate::grpc::run_blocking(async move {
        let updater = task_app.updater().map_err(|err| err.to_string())?;
        let update = updater.check().await.map_err(|err| err.to_string())?;
        match update {
            Some(update) => {
                let summary = summary_from_update(&update);
                if let Some(state) = task_app.try_state::<UpdaterState>() {
                    if let Ok(mut available) = state.available.lock() {
                        *available = Some(update);
                    }
                    if let Ok(mut downloaded) = state.downloaded.lock() {
                        *downloaded = None;
                    }
                }
                emit_update_event(
                    &task_app,
                    "update-available",
                    json!({
                        "version": summary.version,
                        "releaseDate": summary.release_date,
                        "releaseName": summary.release_name,
                        "releaseNotes": summary.release_notes,
                    }),
                );
                Ok(Some(summary))
            }
            None => {
                if let Some(state) = task_app.try_state::<UpdaterState>() {
                    if let Ok(mut available) = state.available.lock() {
                        *available = None;
                    }
                }
                emit_update_event(&task_app, "update-not-available", json!({ "version": "" }));
                Ok(None)
            }
        }
    });
    if let Err(err) = &result {
        if !background {
            emit_update_event(app, "update-error", json!({ "message": err }));
        }
    }
    result
}

/// Chequeo en segundo plano a los 5 s del arranque (`gui/main.js:892-903`):
/// sólo corre en empaquetados con self-update y suprime `update-error`.
pub fn schedule_background_check(app: AppHandle) {
    let info = app_info_for(&app);
    if !self_update_enabled(&info) {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(BACKGROUND_CHECK_DELAY);
        let _ = check_for_update(&app, true);
    });
}

pub fn handle_check_app_update(app: &AppHandle) -> Result<Value, String> {
    let info = app_info_for(app);
    if !self_update_enabled(&info) {
        return Ok(check_app_update_response(&info, Ok(None)));
    }
    let result = check_for_update(app, false);
    Ok(check_app_update_response(&info, result))
}

pub fn handle_download_app_update(app: &AppHandle) -> Result<Value, String> {
    let info = app_info_for(app);
    if !self_update_enabled(&info) {
        return Ok(download_app_update_response(&info, Err(String::new())));
    }
    let task_app = app.clone();
    let result = crate::grpc::run_blocking(async move {
        let state = task_app
            .try_state::<UpdaterState>()
            .ok_or_else(|| "updater state unavailable".to_string())?;
        let available = state
            .available
            .lock()
            .map_err(|_| "updater state poisoned".to_string())?
            .clone();
        let update = match available {
            Some(update) => update,
            None => {
                let updater = task_app.updater().map_err(|err| err.to_string())?;
                updater
                    .check()
                    .await
                    .map_err(|err| err.to_string())?
                    .ok_or_else(|| "No update available to download".to_string())?
            }
        };
        if let Ok(mut downloaded) = state.downloaded.lock() {
            *downloaded = None;
        }
        let progress_app = task_app.clone();
        let mut transferred = 0u64;
        let on_chunk = move |chunk: usize, total: Option<u64>| {
            transferred += chunk as u64;
            let percent = match total {
                Some(total) if total > 0 => transferred as f64 * 100.0 / total as f64,
                _ => 0.0,
            };
            emit_update_event(
                &progress_app,
                "download-progress",
                json!({
                    "percent": percent,
                    "transferred": transferred,
                    "total": total.unwrap_or(0),
                    "bytesPerSecond": 0,
                }),
            );
        };
        let bytes = update
            .download(on_chunk, || {})
            .await
            .map_err(|err| err.to_string())?;
        emit_update_event(
            &task_app,
            "download-progress",
            json!({
                "percent": 100.0,
                "transferred": bytes.len(),
                "total": bytes.len(),
                "bytesPerSecond": 0,
            }),
        );
        if let Ok(mut downloaded) = state.downloaded.lock() {
            *downloaded = Some(DownloadedUpdate {
                update: update.clone(),
                bytes,
            });
        }
        emit_update_event(
            &task_app,
            "update-downloaded",
            json!({ "version": update.version }),
        );
        Ok(())
    });
    if let Err(err) = &result {
        emit_update_event(app, "update-error", json!({ "message": err }));
    }
    Ok(download_app_update_response(&info, result))
}

pub fn handle_install_app_update(app: &AppHandle) -> Result<Value, String> {
    let info = app_info_for(app);
    if !self_update_enabled(&info) {
        return Ok(install_app_update_response(&info, InstallOutcome::NotReady));
    }
    let Some(state) = app.try_state::<UpdaterState>() else {
        return Ok(install_app_update_response(&info, InstallOutcome::NotReady));
    };
    if !state.downloaded_ready() {
        return Ok(install_app_update_response(&info, InstallOutcome::NotReady));
    }
    let pending = state
        .downloaded
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let Some(pending) = pending else {
        return Ok(install_app_update_response(&info, InstallOutcome::NotReady));
    };
    match pending.update.install(&pending.bytes) {
        Ok(()) => {
            // Igual que `cleanupAndQuit()` antes de `quitAndInstall()`.
            if let Some(state) = app.try_state::<crate::daemon::DaemonState>() {
                state.0.stop();
            }
            let handle = app.clone();
            std::thread::spawn(move || {
                // Dar tiempo a que el invoke responda antes de relanzar.
                std::thread::sleep(Duration::from_millis(50));
                handle.restart();
            });
            Ok(install_app_update_response(&info, InstallOutcome::Installed))
        }
        Err(err) => Ok(install_app_update_response(
            &info,
            InstallOutcome::Failed(err.to_string()),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;
    use serde_json::json;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn platform_names_match_electron_process_platform() {
        assert_eq!(platform_name("linux"), "linux");
        assert_eq!(platform_name("windows"), "win32");
        assert_eq!(platform_name("macos"), "darwin");
        assert_eq!(platform_name("freebsd"), "freebsd");
    }

    #[test]
    fn packaging_mode_table_matches_updater_guard_js() {
        let case =
            |is_packaged: bool, platform: &str, pairs: &[(&str, &str)], writable: Option<bool>| {
                let env = env(pairs);
                let checker = |_: &str| writable.unwrap_or(true);
                let info = detect_packaging_mode(
                    is_packaged,
                    platform,
                    &env,
                    writable.map(|_| &checker as &dyn Fn(&str) -> bool),
                );
                (info.packaging_mode, info.self_update_supported)
            };

        assert_eq!(
            case(
                false,
                "linux",
                &[("APPIMAGE", "/home/user/Conduit.AppImage")],
                None
            ),
            ("dev", false)
        );
        assert_eq!(case(false, "win32", &[], None), ("dev", false));
        assert_eq!(
            case(
                true,
                "win32",
                &[("PORTABLE_EXECUTABLE_DIR", "D:\\Conduit")],
                None
            ),
            ("win32-portable", false)
        );
        assert_eq!(case(true, "win32", &[], None), ("win32-nsis", true));
        assert_eq!(case(true, "darwin", &[], None), ("darwin", true));
        assert_eq!(
            case(
                true,
                "linux",
                &[("APPIMAGE", "/nix/store/abc-conduit.AppImage")],
                None
            ),
            ("nix-appimage", false)
        );
        assert_eq!(
            case(
                true,
                "linux",
                &[("APPIMAGE", "/home/user/Conduit.AppImage")],
                Some(true)
            ),
            ("appimage", true)
        );
        assert_eq!(
            case(
                true,
                "linux",
                &[("APPIMAGE", "/home/user/Conduit.AppImage")],
                Some(false)
            ),
            ("appimage-readonly", false)
        );
        assert_eq!(case(true, "linux", &[], None), ("archive", false));
        assert_eq!(
            case(
                true,
                "linux",
                &[("APPIMAGE", "/opt/conduit/Conduit.AppImage")],
                Some(false)
            ),
            ("appimage-readonly", false)
        );
        assert_eq!(case(true, "freebsd", &[], None), ("unknown", false));
    }

    #[test]
    fn appimage_env_is_trimmed_and_nix_store_root_is_not_self_updated() {
        let nix_env = env(&[("APPIMAGE", "  /nix/store/abc.AppImage  ")]);
        let info = detect_packaging_mode(true, "linux", &nix_env, None);
        assert_eq!(info.packaging_mode, "nix-appimage");

        let blank_env = env(&[("APPIMAGE", "   ")]);
        let info = detect_packaging_mode(true, "linux", &blank_env, None);
        assert_eq!(info.packaging_mode, "archive");

        let root_env = env(&[("APPIMAGE", "/nix/store")]);
        let info = detect_packaging_mode(true, "linux", &root_env, None);
        assert_eq!(info.packaging_mode, "nix-appimage");
    }

    #[cfg(unix)]
    #[test]
    fn is_path_writable_checks_the_file_and_its_parent_directory() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new("conduit-updater-guard-");
        let file = dir.path().join("Conduit.AppImage");
        std::fs::write(&file, b"appimage").unwrap();
        assert!(is_path_writable(&file));

        let env = env(&[("APPIMAGE", file.to_str().unwrap())]);
        assert_eq!(
            detect_packaging_mode(true, "linux", &env, None).packaging_mode,
            "appimage"
        );

        let is_root = unsafe { libc::getuid() } == 0;
        if !is_root {
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
            assert!(!is_path_writable(&file));
            assert_eq!(
                detect_packaging_mode(true, "linux", &env, None).packaging_mode,
                "appimage-readonly"
            );
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        assert!(!is_path_writable(&dir.path().join("missing.AppImage")));
        assert!(!is_path_writable(Path::new("")));
    }

    #[test]
    fn app_info_matches_the_electron_shape() {
        assert_eq!(
            app_info("0.2.0", "linux", true, &env(&[])),
            json!({
                "version": "0.2.0",
                "platform": "linux",
                "packagingMode": "archive",
                "selfUpdateSupported": false,
            })
        );
        assert_eq!(
            app_info("0.2.0", "windows", true, &env(&[])),
            json!({
                "version": "0.2.0",
                "platform": "win32",
                "packagingMode": "win32-nsis",
                "selfUpdateSupported": true,
            })
        );
        assert_eq!(
            app_info("0.2.0", "macos", false, &env(&[])),
            json!({
                "version": "0.2.0",
                "platform": "darwin",
                "packagingMode": "dev",
                "selfUpdateSupported": false,
            })
        );
    }

    #[test]
    fn updater_channels_keep_the_electron_response_shapes() {
        let unsupported = app_info("0.2.0", "linux", true, &env(&[]));
        assert_eq!(
            check_app_update_response(&unsupported, Ok(None)),
            json!({
                "supported": false,
                "updateAvailable": false,
                "packagingMode": "archive",
            })
        );
        assert_eq!(
            download_app_update_response(&unsupported, Ok(())),
            json!({ "supported": false, "started": false })
        );
        assert_eq!(
            install_app_update_response(&unsupported, InstallOutcome::Installed),
            json!({ "supported": false, "installed": false })
        );

        let app_dir = TempDir::new("conduit-updater-appimage-");
        let app_image = app_dir.path().join("Conduit.AppImage");
        std::fs::write(&app_image, b"appimage").unwrap();
        let supported = app_info(
            "0.2.0",
            "linux",
            true,
            &env(&[("APPIMAGE", app_image.to_str().unwrap())]),
        );
        assert_eq!(supported["packagingMode"], json!("appimage"));
        assert_eq!(supported["selfUpdateSupported"], json!(true));

        let summary = UpdateSummary {
            version: "0.3.0".to_string(),
            release_date: "2026-12-17T00:00:00Z".to_string(),
            release_name: "v0.3.0".to_string(),
            release_notes: "notes".to_string(),
        };
        assert_eq!(
            check_app_update_response(&supported, Ok(Some(summary))),
            json!({
                "supported": true,
                "updateAvailable": true,
                "updateInfo": {
                    "version": "0.3.0",
                    "releaseDate": "2026-12-17T00:00:00Z",
                },
            })
        );
        assert_eq!(
            check_app_update_response(&supported, Ok(None)),
            json!({
                "supported": true,
                "updateAvailable": false,
                "updateInfo": null,
            })
        );
        assert_eq!(
            check_app_update_response(&supported, Err("network error".to_string())),
            json!({
                "supported": true,
                "updateAvailable": false,
                "error": "network error",
            })
        );
        assert_eq!(
            download_app_update_response(&supported, Ok(())),
            json!({ "supported": true, "started": true, "downloaded": true })
        );
        assert_eq!(
            download_app_update_response(&supported, Err("download failed".to_string())),
            json!({
                "supported": true,
                "started": false,
                "error": "download failed",
            })
        );
        assert_eq!(
            install_app_update_response(&supported, InstallOutcome::NotReady),
            json!({
                "supported": true,
                "installed": false,
                "error": "No downloaded update ready to install",
            })
        );
        assert_eq!(
            install_app_update_response(&supported, InstallOutcome::Installed),
            json!({ "supported": true, "installed": true })
        );
        assert_eq!(
            install_app_update_response(&supported, InstallOutcome::Failed("bad sig".to_string())),
            json!({
                "supported": true,
                "installed": false,
                "error": "bad sig",
            })
        );
        assert_eq!(
            NO_DOWNLOADED_UPDATE_MESSAGE,
            "No downloaded update ready to install"
        );
    }

    #[test]
    fn appimage_without_an_existing_writable_file_is_not_self_updated() {
        let info = app_info(
            "0.2.0",
            "linux",
            true,
            &env(&[("APPIMAGE", "/nonexistent/Conduit.AppImage")]),
        );
        assert_eq!(
            info,
            json!({
                "version": "0.2.0",
                "platform": "linux",
                "packagingMode": "appimage-readonly",
                "selfUpdateSupported": false,
            })
        );
    }

    #[test]
    fn update_summary_and_events_match_main_js_payloads() {
        let raw = json!({
            "pub_date": "2026-12-17T10:00:00Z",
            "name": "Conduit v0.5.0",
            "notes": "ignored by summary",
        });
        let summary = summarize_update("0.5.0", Some("release body"), None, &raw);
        assert_eq!(
            summary,
            UpdateSummary {
                version: "0.5.0".to_string(),
                release_date: "2026-12-17T10:00:00Z".to_string(),
                release_name: "Conduit v0.5.0".to_string(),
                release_notes: "release body".to_string(),
            }
        );
        assert_eq!(
            summarize_update("0.5.0", None, Some("fallback-date"), &json!({})).release_date,
            "fallback-date"
        );
        assert_eq!(
            app_update_event(
                "update-available",
                json!({ "version": "0.5.0", "releaseDate": "2026-12-17T10:00:00Z" })
            ),
            json!({
                "type": "update-available",
                "version": "0.5.0",
                "releaseDate": "2026-12-17T10:00:00Z",
            })
        );
        assert_eq!(
            app_update_event("checking-for-update", json!({})),
            json!({ "type": "checking-for-update" })
        );
        assert_eq!(
            app_update_event(
                "download-progress",
                json!({ "percent": 25.0, "transferred": 1, "total": 4, "bytesPerSecond": 0 })
            )["type"],
            json!("download-progress")
        );
        assert_eq!(
            app_update_event("update-downloaded", json!({ "version": "0.5.0" })),
            json!({ "type": "update-downloaded", "version": "0.5.0" })
        );
        assert_eq!(
            app_update_event("update-error", json!({ "message": "boom" })),
            json!({ "type": "update-error", "message": "boom" })
        );
        assert_eq!(BACKGROUND_CHECK_DELAY, Duration::from_secs(5));
        assert_eq!(APP_UPDATE_EVENT_NAME, "conduit:appUpdateEvent");
    }

    #[test]
    fn updater_state_starts_without_a_downloaded_update() {
        let state = UpdaterState::default();
        assert!(!state.downloaded_ready());
    }
}
