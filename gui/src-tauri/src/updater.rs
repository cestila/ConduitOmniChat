//! Port de `gui/updater-guard.js` (T4): detección del modo de empaquetado y del
//! soporte de auto-actualización, más los canales `conduit:getAppInfo`,
//! `conduit:checkAppUpdate`, `conduit:downloadAppUpdate` y
//! `conduit:installAppUpdate` con las mismas formas de respuesta que
//! `gui/main.js`.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{json, Value};
use tauri::AppHandle;

/// Mensaje de error cuando el empaquetado soporta auto-update pero el backend
/// firmado de Tauri todavía no está configurado (`bundle.active = false`, T5).
pub const SELF_UPDATE_UNAVAILABLE: &str = "self-update backend is not available in this build";

/// Mismo string que `gui/main.js:520` (`No downloaded update ready to install`).
pub const NO_DOWNLOADED_UPDATE_MESSAGE: &str = "No downloaded update ready to install";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackagingInfo {
    pub packaging_mode: &'static str,
    pub self_update_supported: bool,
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

/// `gui/main.js:476-484`: sin updater (empaquetado sin self-update) responde
/// `{ supported:false, updateAvailable:false, packagingMode }`.
pub fn check_app_update_response(info: &Value) -> Value {
    let supported = info
        .get("selfUpdateSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !supported {
        return json!({
            "supported": false,
            "updateAvailable": false,
            "packagingMode": info.get("packagingMode").cloned().unwrap_or(Value::Null),
        });
    }
    json!({
        "supported": true,
        "updateAvailable": false,
        "error": SELF_UPDATE_UNAVAILABLE,
    })
}

/// `gui/main.js:494-505`.
pub fn download_app_update_response(info: &Value) -> Value {
    let supported = info
        .get("selfUpdateSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !supported {
        return json!({ "supported": false, "started": false });
    }
    json!({
        "supported": true,
        "started": false,
        "error": SELF_UPDATE_UNAVAILABLE,
    })
}

/// `gui/main.js:507-518`.
pub fn install_app_update_response(info: &Value) -> Value {
    let supported = info
        .get("selfUpdateSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !supported {
        return json!({ "supported": false, "installed": false });
    }
    json!({
        "supported": true,
        "installed": false,
        "error": NO_DOWNLOADED_UPDATE_MESSAGE,
    })
}

pub fn handle_check_app_update(app: &AppHandle) -> Result<Value, String> {
    Ok(check_app_update_response(&app_info_for(app)))
}

pub fn handle_download_app_update(app: &AppHandle) -> Result<Value, String> {
    Ok(download_app_update_response(&app_info_for(app)))
}

pub fn handle_install_app_update(app: &AppHandle) -> Result<Value, String> {
    Ok(install_app_update_response(&app_info_for(app)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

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
        let case = |is_packaged: bool, platform: &str, pairs: &[(&str, &str)], writable: Option<bool>| {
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
            case(false, "linux", &[("APPIMAGE", "/home/user/Conduit.AppImage")], None),
            ("dev", false)
        );
        assert_eq!(case(false, "win32", &[], None), ("dev", false));
        assert_eq!(
            case(true, "win32", &[("PORTABLE_EXECUTABLE_DIR", "D:\\Conduit")], None),
            ("win32-portable", false)
        );
        assert_eq!(case(true, "win32", &[], None), ("win32-nsis", true));
        assert_eq!(case(true, "darwin", &[], None), ("darwin", true));
        assert_eq!(
            case(true, "linux", &[("APPIMAGE", "/nix/store/abc-conduit.AppImage")], None),
            ("nix-appimage", false)
        );
        assert_eq!(
            case(true, "linux", &[("APPIMAGE", "/home/user/Conduit.AppImage")], Some(true)),
            ("appimage", true)
        );
        assert_eq!(
            case(true, "linux", &[("APPIMAGE", "/home/user/Conduit.AppImage")], Some(false)),
            ("appimage-readonly", false)
        );
        assert_eq!(case(true, "linux", &[], None), ("archive", false));
        assert_eq!(
            case(true, "linux", &[("APPIMAGE", "/opt/conduit/Conduit.AppImage")], Some(false)),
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
    fn updater_channels_keep_the_exact_electron_response_shapes() {
        let unsupported = app_info("0.2.0", "linux", true, &env(&[]));
        assert_eq!(
            check_app_update_response(&unsupported),
            json!({
                "supported": false,
                "updateAvailable": false,
                "packagingMode": "archive",
            })
        );
        assert_eq!(
            download_app_update_response(&unsupported),
            json!({ "supported": false, "started": false })
        );
        assert_eq!(
            install_app_update_response(&unsupported),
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
        assert_eq!(check_app_update_response(&supported)["supported"], json!(true));
        assert_eq!(
            check_app_update_response(&supported)["error"],
            json!(SELF_UPDATE_UNAVAILABLE)
        );
        assert_eq!(
            download_app_update_response(&supported),
            json!({ "supported": true, "started": false, "error": SELF_UPDATE_UNAVAILABLE })
        );
        assert_eq!(
            install_app_update_response(&supported),
            json!({
                "supported": true,
                "installed": false,
                "error": "No downloaded update ready to install",
            })
        );
        assert_eq!(NO_DOWNLOADED_UPDATE_MESSAGE, "No downloaded update ready to install");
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
}
