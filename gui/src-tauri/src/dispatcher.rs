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
//! - `t4-io`: cliente gRPC (`conduit-client.js`), fs, diálogo y updater.
//!
//! Un canal desconocido (no listado en `channels.json`) también responde
//! `unimplemented_channel`, para no inventar comportamiento.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::Value;
use tauri::{Manager, WebviewWindow};

use crate::daemon;

const CHANNELS_JSON: &str = include_str!("../shim/channels.json");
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
        _ => Action::Unimplemented,
    }
}

pub fn unimplemented_message(channel: &str) -> String {
    format!("unimplemented_channel: {}", channel)
}

/// Script de inicialización de la webview: el mapa de canales versionado más el
/// shim que instala `window.conduitAPI` antes de que corra `gui/src/app.js`.
pub fn initialization_script() -> String {
    format!(
        "globalThis.__CONDUIT_SHIM_CHANNELS__ = {};\n{}",
        CHANNELS_JSON.trim(),
        SHIM_JS
    )
}

/// Despacha un canal del comando genérico `conduit`.
pub fn dispatch(window: &WebviewWindow, channel: &str, _args: &Value) -> Result<Value, String> {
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
    fn io_channels_stay_unimplemented_until_t4() {
        assert_eq!(route("conduit:getStatus"), Action::Unimplemented);
        assert_eq!(route("conduit:pickFiles"), Action::Unimplemented);
        assert_eq!(route("conduit:checkAppUpdate"), Action::Unimplemented);
        assert_eq!(route("conduit:event"), Action::Unimplemented);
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
