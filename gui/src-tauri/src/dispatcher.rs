//! Dispatcher genérico del contrato `window.conduitAPI` (tarea T2).
//!
//! El mapa método→canal→dueño vive en `shim/channels.json`, la misma fuente que
//! consume el shim JS. T2 solo implementa los controles de ventana (`window:*`,
//! equivalente a `gui/main.js:623-634`); el resto de los canales pertenece a
//! tareas posteriores y responde `Err("unimplemented_channel: <channel>")`:
//!
//! - `t3-daemon`: ciclo de vida del daemon (`daemon-manager.js` → sidecar), en
//!   `src/daemon.rs`; T3 implementa `conduit:getDaemonInfo`,
//!   `conduit:restartDaemon` y `conduit:restartApp`.
//! - `t4-io`: cliente gRPC (`conduit-client.js`), fs, diálogo y updater. T4
//!   implementa los canales de shell sin gRPC (`conduit:pickFiles`,
//!   `conduit:saveTempAttachment`, `conduit:getAppInfo`,
//!   `conduit:checkAppUpdate`, `conduit:downloadAppUpdate`,
//!   `conduit:installAppUpdate`); los canales gRPC, notificaciones, opener y
//!   link preview siguen respondiendo `unimplemented_channel` hasta el port del
//!   cliente gRPC.
//!
//! Un canal desconocido (no listado en `channels.json`) también responde
//! `unimplemented_channel`, para no inventar comportamiento.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::Value;
use tauri::{Manager, WebviewWindow};

use crate::daemon;
use crate::io;
use crate::updater;

const CHANNELS_JSON: &str = include_str!("../shim/channels.json");
const LOCAL_MEDIA_URL_JS: &str = include_str!("../shim/local-media-url.js");
const SHIM_JS: &str = include_str!("../shim/conduit-shim.js");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    /// T2 — controles de ventana del shell.
    ShellWindow,
    /// T3 — ciclo de vida del daemon.
    Daemon,
    /// T4 — gRPC, fs, diálogo y updater.
    Io,
    /// Dueño no reconocido: se trata como no implementado.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    WindowMinimize,
    WindowMaximizeToggle,
    WindowClose,
    /// T3 — `conduit:getDaemonInfo`.
    DaemonInfo,
    /// T3 — `conduit:restartDaemon`.
    DaemonRestart,
    /// T3 — `conduit:restartApp`.
    DaemonRestartApp,
    /// T4 — `conduit:pickFiles`.
    IoPickFiles,
    /// T4 — `conduit:saveTempAttachment`.
    IoSaveTempAttachment,
    /// T4 — `conduit:getAppInfo`.
    IoGetAppInfo,
    /// T4 — `conduit:checkAppUpdate`.
    IoCheckAppUpdate,
    /// T4 — `conduit:downloadAppUpdate`.
    IoDownloadAppUpdate,
    /// T4 — `conduit:installAppUpdate`.
    IoInstallAppUpdate,
    Unimplemented,
}

fn owners() -> &'static HashMap<String, Owner> {
    static OWNERS: OnceLock<HashMap<String, Owner>> = OnceLock::new();
    OWNERS.get_or_init(|| {
        let parsed: Value =
            serde_json::from_str(CHANNELS_JSON).expect("shim/channels.json must be valid JSON");
        let mut map = HashMap::new();
        if let Some(entries) = parsed.get("owners").and_then(Value::as_object) {
            for (channel, owner) in entries {
                let owner = match owner.as_str() {
                    Some("t2-window") => Owner::ShellWindow,
                    Some("t3-daemon") => Owner::Daemon,
                    Some("t4-io") => Owner::Io,
                    _ => Owner::Unknown,
                };
                map.insert(channel.clone(), owner);
            }
        }
        map
    })
}

/// Resuelve un canal del contrato a la acción que lo implementa.
pub fn route(channel: &str) -> Action {
    match owners().get(channel) {
        Some(Owner::ShellWindow) => match channel {
            "window:minimize" => Action::WindowMinimize,
            "window:maximize" => Action::WindowMaximizeToggle,
            "window:close" => Action::WindowClose,
            _ => Action::Unimplemented,
        },
        Some(Owner::Daemon) => match channel {
            "conduit:getDaemonInfo" => Action::DaemonInfo,
            "conduit:restartDaemon" => Action::DaemonRestart,
            "conduit:restartApp" => Action::DaemonRestartApp,
            _ => Action::Unimplemented,
        },
        Some(Owner::Io) => match channel {
            "conduit:pickFiles" => Action::IoPickFiles,
            "conduit:saveTempAttachment" => Action::IoSaveTempAttachment,
            "conduit:getAppInfo" => Action::IoGetAppInfo,
            "conduit:checkAppUpdate" => Action::IoCheckAppUpdate,
            "conduit:downloadAppUpdate" => Action::IoDownloadAppUpdate,
            "conduit:installAppUpdate" => Action::IoInstallAppUpdate,
            _ => Action::Unimplemented,
        },
        _ => Action::Unimplemented,
    }
}

pub fn unimplemented_message(channel: &str) -> String {
    format!("unimplemented_channel: {}", channel)
}

/// Script de inicialización de la webview: el mapa de canales versionado, la
/// reescritura shell-side de `local-media://` y el shim que instala
/// `window.conduitAPI` antes de que corra `gui/src/app.js`.
pub fn initialization_script() -> String {
    format!(
        "globalThis.__CONDUIT_SHIM_CHANNELS__ = {};\n{}\n{}",
        CHANNELS_JSON.trim(),
        LOCAL_MEDIA_URL_JS,
        SHIM_JS
    )
}

/// Despacha un canal del comando genérico `conduit`.
pub fn dispatch(window: &WebviewWindow, channel: &str, args: &Value) -> Result<Value, String> {
    match route(channel) {
        Action::WindowMinimize => window
            .minimize()
            .map(|_| Value::Null)
            .map_err(|err| err.to_string()),
        Action::WindowMaximizeToggle => {
            let maximized = window.is_maximized().map_err(|err| err.to_string())?;
            if maximized {
                window
                    .unmaximize()
                    .map(|_| Value::Null)
                    .map_err(|err| err.to_string())
            } else {
                window
                    .maximize()
                    .map(|_| Value::Null)
                    .map_err(|err| err.to_string())
            }
        }
        Action::WindowClose => window
            .close()
            .map(|_| Value::Null)
            .map_err(|err| err.to_string()),
        Action::DaemonInfo => daemon::handle_get_daemon_info(window.app_handle()),
        Action::DaemonRestart => daemon::handle_restart_daemon(window.app_handle()),
        Action::DaemonRestartApp => daemon::handle_restart_app(window.app_handle()),
        Action::IoPickFiles => io::handle_pick_files(window.app_handle()),
        Action::IoSaveTempAttachment => io::handle_save_temp_attachment(args),
        Action::IoGetAppInfo => updater::handle_get_app_info(window.app_handle()),
        Action::IoCheckAppUpdate => updater::handle_check_app_update(window.app_handle()),
        Action::IoDownloadAppUpdate => updater::handle_download_app_update(window.app_handle()),
        Action::IoInstallAppUpdate => updater::handle_install_app_update(window.app_handle()),
        Action::Unimplemented => Err(unimplemented_message(channel)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_channels_map_to_shell_actions() {
        assert_eq!(route("window:minimize"), Action::WindowMinimize);
        assert_eq!(route("window:maximize"), Action::WindowMaximizeToggle);
        assert_eq!(route("window:close"), Action::WindowClose);
    }

    #[test]
    fn daemon_channels_route_to_the_sidecar_actions_in_t3() {
        assert_eq!(route("conduit:getDaemonInfo"), Action::DaemonInfo);
        assert_eq!(route("conduit:restartDaemon"), Action::DaemonRestart);
        assert_eq!(route("conduit:restartApp"), Action::DaemonRestartApp);
    }

    #[test]
    fn io_shell_channels_route_to_their_actions_in_t4() {
        assert_eq!(route("conduit:pickFiles"), Action::IoPickFiles);
        assert_eq!(
            route("conduit:saveTempAttachment"),
            Action::IoSaveTempAttachment
        );
        assert_eq!(route("conduit:getAppInfo"), Action::IoGetAppInfo);
        assert_eq!(route("conduit:checkAppUpdate"), Action::IoCheckAppUpdate);
        assert_eq!(
            route("conduit:downloadAppUpdate"),
            Action::IoDownloadAppUpdate
        );
        assert_eq!(
            route("conduit:installAppUpdate"),
            Action::IoInstallAppUpdate
        );
    }

    #[test]
    fn grpc_and_plugin_io_channels_stay_unimplemented_until_the_grpc_port() {
        assert_eq!(route("conduit:getStatus"), Action::Unimplemented);
        assert_eq!(route("conduit:listConversations"), Action::Unimplemented);
        assert_eq!(route("conduit:saveAttachmentAs"), Action::Unimplemented);
        assert_eq!(route("conduit:openExternal"), Action::Unimplemented);
        assert_eq!(route("conduit:showNotification"), Action::Unimplemented);
        assert_eq!(route("conduit:event"), Action::Unimplemented);
    }

    #[test]
    fn initialization_script_injects_channel_map_then_local_media_rewrite_then_shim() {
        let script = initialization_script();
        let channels_at = script
            .find("__CONDUIT_SHIM_CHANNELS__")
            .expect("channel map must be in the initialization script");
        let rewrite_at = script
            .find("rewriteLocalMediaUrl")
            .expect("local-media URL rewrite must be injected");
        let shim_at = script
            .find("installConduitAPI")
            .expect("conduit-shim must be injected");
        assert!(
            channels_at < rewrite_at && rewrite_at < shim_at,
            "channels={} rewrite={} shim={}",
            channels_at,
            rewrite_at,
            shim_at
        );
    }

    #[test]
    fn unknown_channels_are_unimplemented_with_the_same_error_shape() {
        assert_eq!(route("conduit:doesNotExist"), Action::Unimplemented);
        assert_eq!(
            unimplemented_message("conduit:getStatus"),
            "unimplemented_channel: conduit:getStatus"
        );
    }

    #[test]
    fn owner_table_comes_from_the_versioned_channel_map() {
        let map = owners();
        assert_eq!(map.len(), 60);
        assert_eq!(map.get("window:minimize"), Some(&Owner::ShellWindow));
        assert_eq!(map.get("conduit:getDaemonInfo"), Some(&Owner::Daemon));
        assert_eq!(map.get("conduit:getStatus"), Some(&Owner::Io));
    }
}
