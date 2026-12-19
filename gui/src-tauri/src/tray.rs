//! Bandeja del sistema y ajustes de shell (Fase 3): `minimize_to_tray`,
//! `start_minimized`, `show_unread_badge`, `hardware_acceleration`,
//! `language` y `timezone`.
//!
//! Los ajustes se persisten en un JSON dentro del directorio de configuración
//! (`$XDG_CONFIG_HOME/conduit-shell/shell-settings.json`, o
//! `~/.config/conduit-shell/shell-settings.json`) para poder aplicarlos también
//! en el arranque, antes de tener un `AppHandle`. Sin `cargo` en el entorno de
//! autoría esta lógica queda cubierta por los tests de contrato JS.

use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

static MINIMIZE_TO_TRAY: AtomicBool = AtomicBool::new(true);
static SHOW_UNREAD_BADGE: AtomicBool = AtomicBool::new(true);
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);

fn settings_path() -> PathBuf {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("conduit-shell").join("shell-settings.json")
}

fn load_settings_file() -> Value {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

fn save_settings_file(value: &Value) {
    let path = settings_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(value) {
        if let Ok(mut file) = std::fs::File::create(&path) {
            let _ = file.write_all(serialized.as_bytes());
        }
    }
}

/// Aplica el env de aceleración por hardware; debe llamarse antes de construir
/// el builder de Tauri (WebKitGTK lee la variable al crear el webview).
pub fn apply_startup_env() {
    let settings = load_settings_file();
    if settings.get("hardware_acceleration").and_then(Value::as_bool) == Some(false) {
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }
    if let Some(minimize) = settings.get("minimize_to_tray").and_then(Value::as_bool) {
        MINIMIZE_TO_TRAY.store(minimize, Ordering::Relaxed);
    }
    if let Some(show) = settings.get("show_unread_badge").and_then(Value::as_bool) {
        SHOW_UNREAD_BADGE.store(show, Ordering::Relaxed);
    }
}

/// `start_minimized` persistido, leído en el arranque antes de mostrar la ventana.
pub fn startup_start_minimized() -> bool {
    load_settings_file()
        .get("start_minimized")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub fn minimize_to_tray_enabled() -> bool {
    // Sin bandeja disponible, cerrar debe cerrar la app: ocultar la ventana sin
    // icono dejaría la app inaccesible.
    TRAY_AVAILABLE.load(Ordering::Relaxed) && MINIMIZE_TO_TRAY.load(Ordering::Relaxed)
}

pub fn tray_available() -> bool {
    TRAY_AVAILABLE.load(Ordering::Relaxed)
}

/// En Linux, `libappindicator-sys` hace `dlopen` de appindicator al crear el
/// icono y entra en pánico si la librería no está instalada. Se busca primero
/// en `LD_LIBRARY_PATH` y rutas estándar para degradar sin pánico.
#[cfg(target_os = "linux")]
fn linux_appindicator_available() -> bool {
    let mut dirs: Vec<PathBuf> = std::env::var("LD_LIBRARY_PATH")
        .map(|value| value.split(':').filter(|dir| !dir.is_empty()).map(PathBuf::from).collect())
        .unwrap_or_default();
    for dir in [
        "/run/current-system/sw/lib",
        "/usr/lib",
        "/usr/lib64",
        "/usr/lib/x86_64-linux-gnu",
        "/usr/lib/aarch64-linux-gnu",
        "/usr/local/lib",
    ] {
        dirs.push(PathBuf::from(dir));
    }
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("libayatana-appindicator3.so") || name.starts_with("libappindicator3.so") {
                return true;
            }
        }
    }
    false
}

/// Crea el icono de bandeja: click izquierdo muestra y enfoca la ventana.
/// Si el SO no tiene appindicator (Linux) o el build falla, la app sigue
/// funcionando sin bandeja (`minimize_to_tray` queda deshabilitado).
pub fn setup(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if !linux_appindicator_available() {
        TRAY_AVAILABLE.store(false, Ordering::Relaxed);
        return Ok(());
    }
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build_tray(app)));
    match result {
        Ok(Ok(())) => {
            TRAY_AVAILABLE.store(true, Ordering::Relaxed);
            Ok(())
        }
        Ok(Err(err)) => {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            Err(err)
        }
        Err(_) => {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            Ok(())
        }
    }
}

fn build_tray(app: &AppHandle) -> Result<(), String> {
    use tauri::tray::TrayIconBuilder;
    TrayIconBuilder::with_id("conduit-tray")
        .tooltip("Conduit")
        .on_tray_icon_event(|tray, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)
        .map(|_| ())
        .map_err(|err| err.to_string())
}

/// `conduit:applyShellSettings`: guarda y aplica los ajustes del shell.
pub fn handle_apply_settings(args: &Value) -> Result<Value, String> {
    let incoming = args.get(0).cloned().unwrap_or_else(|| json!({}));
    let mut merged = load_settings_file();
    if let (Some(target), Some(source)) = (merged.as_object_mut(), incoming.as_object()) {
        for (key, value) in source {
            if !value.is_null() {
                target.insert(key.clone(), value.clone());
            }
        }
    } else {
        merged = incoming.clone();
    }
    if let Some(minimize) = merged.get("minimize_to_tray").and_then(Value::as_bool) {
        MINIMIZE_TO_TRAY.store(minimize, Ordering::Relaxed);
    }
    if let Some(show) = merged.get("show_unread_badge").and_then(Value::as_bool) {
        SHOW_UNREAD_BADGE.store(show, Ordering::Relaxed);
    }
    if merged.get("hardware_acceleration").and_then(Value::as_bool) == Some(false) {
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }
    save_settings_file(&merged);
    Ok(json!({
        "success": true,
        "settings": merged,
        "minimize_to_tray": minimize_to_tray_enabled(),
        "tray_available": tray_available(),
    }))
}

/// `conduit:setUnreadBadge`: refleja el total de no leídos en el tooltip de la
/// bandeja y en el título de la ventana (los badges numéricos dependen del SO).
pub fn handle_set_unread_badge(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let count = args
        .get(0)
        .and_then(|value| value.as_i64())
        .unwrap_or(0)
        .max(0);
    let label = if count > 0 {
        format!("Conduit ({count})")
    } else {
        "Conduit".to_string()
    };
    if let Some(tray) = app.tray_by_id("conduit-tray") {
        let tooltip = if SHOW_UNREAD_BADGE.load(Ordering::Relaxed) {
            label.as_str()
        } else {
            "Conduit"
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(&label);
    }
    Ok(json!({ "success": true, "count": count }))
}
