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
//!   `conduit:installAppUpdate`); **T4b implementa los canales gRPC**
//!   (`Action::Grpc` → `src/grpc.rs`); **T4c cierra los canales no-gRPC
//!   restantes**: `saveAttachmentAs`, `saveVoiceNote`, `openPath`,
//!   `openExternal`, `fetchLinkPreview`, `showNotification` y `flashFrame`.
//!
//! Un canal desconocido (no listado en `channels.json`) también responde
//! `unimplemented_channel`, para no inventar comportamiento.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::Value;

use crate::tray;
use tauri::{Manager, WebviewWindow};

use crate::daemon;
use crate::grpc;
use crate::io;
use crate::link_preview;
use crate::notifications;
use crate::opener;
use crate::save_attachment;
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
    /// Clipboard media fallback (`conduit:readClipboardMedia`).
    IoReadClipboardMedia,
    /// Fase 3 — `conduit:applyShellSettings`.
    ShellApplySettings,
    /// Fase 3 — `conduit:setUnreadBadge`.
    ShellUnreadBadge,
    /// T4 — `conduit:getAppInfo`.
    IoGetAppInfo,
    /// T4 — `conduit:checkAppUpdate`.
    IoCheckAppUpdate,
    /// T4 — `conduit:downloadAppUpdate`.
    IoDownloadAppUpdate,
    /// T4 — `conduit:installAppUpdate`.
    IoInstallAppUpdate,
    /// T4b — canales gRPC del cliente (`conduit-client.js`), despachados a
    /// `grpc::dispatch` por nombre de canal.
    Grpc,
    /// T4c — `conduit:openPath`.
    IoOpenPath,
    /// T4c — `conduit:openExternal`.
    IoOpenExternal,
    /// T4c — `conduit:fetchLinkPreview`.
    IoFetchLinkPreview,
    /// T4c — `conduit:saveAttachmentAs`.
    IoSaveAttachmentAs,
    /// T4c — `conduit:saveVoiceNote`.
    IoSaveVoiceNote,
    /// T4c — `conduit:showNotification`.
    IoShowNotification,
    /// T4c — `conduit:flashFrame`.
    IoFlashFrame,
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
            "conduit:readClipboardMedia" => Action::IoReadClipboardMedia,
            "conduit:getAppInfo" => Action::IoGetAppInfo,
            "conduit:checkAppUpdate" => Action::IoCheckAppUpdate,
            "conduit:downloadAppUpdate" => Action::IoDownloadAppUpdate,
            "conduit:installAppUpdate" => Action::IoInstallAppUpdate,
            // T4b — cliente gRPC (`gui/conduit-client.js` → `src/grpc.rs`).
            "conduit:getStatus" => Action::Grpc,
            "conduit:listConversations" => Action::Grpc,
            "conduit:getMessages" => Action::Grpc,
            "conduit:markConversationRead" => Action::Grpc,
            "conduit:sendMessage" => Action::Grpc,
            "conduit:sendReaction" => Action::Grpc,
            "conduit:sendVote" => Action::Grpc,
            "conduit:sendLocation" => Action::Grpc,
            "conduit:sendSharedContact" => Action::Grpc,
            "conduit:forwardMessage" => Action::Grpc,
            "conduit:sendChatAction" => Action::Grpc,
            "conduit:saveDraft" => Action::Grpc,
            "conduit:clearDraft" => Action::Grpc,
            "conduit:listDrafts" => Action::Grpc,
            "conduit:applyShellSettings" => Action::ShellApplySettings,
            "conduit:setUnreadBadge" => Action::ShellUnreadBadge,
            "conduit:updateConversationState" => Action::Grpc,
            "conduit:deleteConversation" => Action::Grpc,
            "conduit:clearConversation" => Action::Grpc,
            "conduit:listFolders" => Action::Grpc,
            "conduit:updateFolder" => Action::Grpc,
            "conduit:deleteFolder" => Action::Grpc,
            "conduit:listStatuses" => Action::Grpc,
            "conduit:sendEventRsvp" => Action::Grpc,
            "conduit:listFavoriteStickers" => Action::Grpc,
            "conduit:saveFavoriteSticker" => Action::Grpc,
            "conduit:deleteFavoriteSticker" => Action::Grpc,
            "conduit:recordFavoriteStickerUse" => Action::Grpc,
            "conduit:sendScheduledMessage" => Action::Grpc,
            "conduit:createGroup" => Action::Grpc,
            "conduit:updateGroupInfo" => Action::Grpc,
            "conduit:manageInviteLink" => Action::Grpc,
            "conduit:manageGroupMember" => Action::Grpc,
            "conduit:listForumTopics" => Action::Grpc,
            "conduit:manageForumTopic" => Action::Grpc,
            "conduit:getPostComments" => Action::Grpc,
            "conduit:listBotCommands" => Action::Grpc,
            "conduit:sendInteractiveMessage" => Action::Grpc,
            "conduit:listScheduledMessages" => Action::Grpc,
            "conduit:cancelScheduledMessage" => Action::Grpc,
            "conduit:blockContact" => Action::Grpc,
            "conduit:updateOwnProfile" => Action::Grpc,
            "conduit:submitAuthStep" => Action::Grpc,
            "conduit:sendPoll" => Action::Grpc,
            "conduit:closePoll" => Action::Grpc,
            "conduit:getPollVoters" => Action::Grpc,
            "conduit:clickButton" => Action::Grpc,
            "conduit:editMessage" => Action::Grpc,
            "conduit:deleteMessage" => Action::Grpc,
            "conduit:pinMessage" => Action::Grpc,
            "conduit:getPinnedMessages" => Action::Grpc,
            "conduit:searchMessages" => Action::Grpc,
            "conduit:listAccounts" => Action::Grpc,
            "conduit:addAccount" => Action::Grpc,
            "conduit:removeAccount" => Action::Grpc,
            "conduit:connectAccount" => Action::Grpc,
            "conduit:disconnectAccount" => Action::Grpc,
            "conduit:listPlugins" => Action::Grpc,
            "conduit:installPlugin" => Action::Grpc,
            "conduit:uninstallPlugin" => Action::Grpc,
            "conduit:updatePlugin" => Action::Grpc,
            "conduit:checkUpdates" => Action::Grpc,
            "conduit:markPluginsSeen" => Action::Grpc,
            "conduit:togglePlugin" => Action::Grpc,
            "conduit:listContacts" => Action::Grpc,
            "conduit:getConversationDetails" => Action::Grpc,
            "conduit:syncContacts" => Action::Grpc,
            "conduit:addGroupMember" => Action::Grpc,
            "conduit:removeGroupMember" => Action::Grpc,
            "conduit:setGroupMemberRole" => Action::Grpc,
            "conduit:leaveGroup" => Action::Grpc,
            "conduit:searchDirectory" => Action::Grpc,
            "conduit:startChat" => Action::Grpc,
            "conduit:renameContact" => Action::Grpc,
            "conduit:getSettings" => Action::Grpc,
            "conduit:updateSettings" => Action::Grpc,
            "conduit:downloadAttachment" => Action::Grpc,
            // T4c: canales no-gRPC (notificaciones, opener, fs, etc.).
            "conduit:openPath" => Action::IoOpenPath,
            "conduit:openExternal" => Action::IoOpenExternal,
            "conduit:fetchLinkPreview" => Action::IoFetchLinkPreview,
            "conduit:saveAttachmentAs" => Action::IoSaveAttachmentAs,
            "conduit:saveVoiceNote" => Action::IoSaveVoiceNote,
            "conduit:showNotification" => Action::IoShowNotification,
            "conduit:flashFrame" => Action::IoFlashFrame,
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

/// Variante que también expone `globalThis.__CONDUIT_MEDIA_BASE_URL__` para el
/// servidor HTTP loopback de media y embeds de YouTube.
pub fn initialization_script_with_media_base(media_base_url: Option<&str>) -> String {
    let base_script = initialization_script();
    match media_base_url {
        Some(url) if !url.is_empty() => {
            let encoded = serde_json::to_string(url).unwrap_or_else(|_| "\"\"".to_string());
            format!("globalThis.__CONDUIT_MEDIA_BASE_URL__ = {encoded};\n{base_script}")
        }
        _ => base_script,
    }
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
        Action::DaemonRestart => {
            let result = daemon::handle_restart_daemon(window.app_handle())?;
            // `gui/main.js:242-252`: tras reiniciar el daemon se reconecta el
            // cliente gRPC (`connectGrpc()`) sólo si el reinicio fue exitoso.
            if result.get("success") == Some(&Value::Bool(true)) {
                grpc::start_event_stream(window.app_handle());
            }
            Ok(result)
        }
        Action::DaemonRestartApp => daemon::handle_restart_app(window.app_handle()),
        Action::ShellApplySettings => tray::handle_apply_settings(args),
        Action::ShellUnreadBadge => tray::handle_set_unread_badge(window.app_handle(), args),
        Action::IoPickFiles => io::handle_pick_files(window.app_handle()),
        Action::IoSaveTempAttachment => io::handle_save_temp_attachment(args),
        Action::IoReadClipboardMedia => io::handle_read_clipboard_media(window.app_handle()),
        Action::IoGetAppInfo => updater::handle_get_app_info(window.app_handle()),
        Action::IoCheckAppUpdate => updater::handle_check_app_update(window.app_handle()),
        Action::IoDownloadAppUpdate => updater::handle_download_app_update(window.app_handle()),
        Action::IoInstallAppUpdate => updater::handle_install_app_update(window.app_handle()),
        Action::Grpc => grpc::dispatch(window.app_handle(), channel, args),
        Action::IoOpenPath => opener::handle_open_path(window.app_handle(), args),
        Action::IoOpenExternal => opener::handle_open_external(window.app_handle(), args),
        Action::IoFetchLinkPreview => link_preview::handle_fetch_link_preview(window.app_handle(), args),
        Action::IoSaveAttachmentAs => save_attachment::handle_save_attachment_as(window.app_handle(), args),
        Action::IoSaveVoiceNote => io::handle_save_voice_note(args),
        Action::IoShowNotification => notifications::handle_show_notification(window.app_handle(), args),
        Action::IoFlashFrame => notifications::handle_flash_frame(window, args),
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
        assert_eq!(
            route("conduit:readClipboardMedia"),
            Action::IoReadClipboardMedia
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
    fn grpc_channels_route_to_the_grpc_client_in_t4b() {
        for channel in [
            "conduit:getStatus",
            "conduit:listConversations",
            "conduit:getMessages",
            "conduit:markConversationRead",
            "conduit:sendMessage",
            "conduit:sendLocation",
            "conduit:sendSharedContact",
            "conduit:sendReaction",
            "conduit:sendVote",
            "conduit:forwardMessage",
            "conduit:sendChatAction",
            "conduit:saveDraft",
            "conduit:clearDraft",
            "conduit:listDrafts",
            "conduit:updateConversationState",
            "conduit:deleteConversation",
            "conduit:clearConversation",
            "conduit:listFolders",
            "conduit:updateFolder",
            "conduit:deleteFolder",
            "conduit:sendPoll",
            "conduit:closePoll",
            "conduit:getPollVoters",
            "conduit:clickButton",
            "conduit:editMessage",
            "conduit:deleteMessage",
            "conduit:pinMessage",
            "conduit:getPinnedMessages",
            "conduit:searchMessages",
            "conduit:listAccounts",
            "conduit:addAccount",
            "conduit:removeAccount",
            "conduit:connectAccount",
            "conduit:disconnectAccount",
            "conduit:listPlugins",
            "conduit:installPlugin",
            "conduit:uninstallPlugin",
            "conduit:updatePlugin",
            "conduit:checkUpdates",
            "conduit:markPluginsSeen",
            "conduit:togglePlugin",
            "conduit:listContacts",
            "conduit:getConversationDetails",
            "conduit:syncContacts",
            "conduit:addGroupMember",
            "conduit:removeGroupMember",
            "conduit:setGroupMemberRole",
            "conduit:leaveGroup",
            "conduit:searchDirectory",
            "conduit:startChat",
            "conduit:renameContact",
            "conduit:getSettings",
            "conduit:updateSettings",
            "conduit:downloadAttachment",
        ] {
            assert_eq!(route(channel), Action::Grpc, "channel={}", channel);
        }
    }

    #[test]
    fn non_grpc_io_channels_route_to_their_actions_in_t4c() {
        assert_eq!(route("conduit:openPath"), Action::IoOpenPath);
        assert_eq!(route("conduit:openExternal"), Action::IoOpenExternal);
        assert_eq!(
            route("conduit:fetchLinkPreview"),
            Action::IoFetchLinkPreview
        );
        assert_eq!(
            route("conduit:saveAttachmentAs"),
            Action::IoSaveAttachmentAs
        );
        assert_eq!(route("conduit:saveVoiceNote"), Action::IoSaveVoiceNote);
        assert_eq!(
            route("conduit:showNotification"),
            Action::IoShowNotification
        );
        assert_eq!(route("conduit:flashFrame"), Action::IoFlashFrame);
        // Fase 3: ajustes de shell y badge de no leídos.
        assert_eq!(
            route("conduit:applyShellSettings"),
            Action::ShellApplySettings
        );
        assert_eq!(route("conduit:setUnreadBadge"), Action::ShellUnreadBadge);
        // Los eventos (`conduit:event`, `conduit:appUpdateEvent`,
        // `conduit:openConversation`) no son canales de método.
        assert_eq!(route("conduit:event"), Action::Unimplemented);
    }

    #[test]
    fn every_method_channel_of_the_contract_has_a_route() {
        let parsed: Value =
            serde_json::from_str(CHANNELS_JSON).expect("shim/channels.json must be valid JSON");
        let methods = parsed
            .get("methods")
            .and_then(Value::as_object)
            .expect("methods");
        let mut unimplemented: Vec<String> = Vec::new();
        for entry in methods.values() {
            let channel = entry
                .get("channel")
                .and_then(Value::as_str)
                .expect("channel");
            if route(channel) == Action::Unimplemented {
                unimplemented.push(channel.to_string());
            }
        }
        unimplemented.sort();
        assert!(
            unimplemented.is_empty(),
            "canales sin port: {:?}",
            unimplemented
        );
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
        assert_eq!(map.len(), 100);
        assert_eq!(map.get("window:minimize"), Some(&Owner::ShellWindow));
        assert_eq!(map.get("conduit:getDaemonInfo"), Some(&Owner::Daemon));
        assert_eq!(map.get("conduit:getStatus"), Some(&Owner::Io));
        assert_eq!(map.get("conduit:readClipboardMedia"), Some(&Owner::Io));
    }
}
