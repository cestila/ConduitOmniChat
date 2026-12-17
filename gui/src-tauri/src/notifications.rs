//! `conduit:showNotification` y `conduit:flashFrame` (T4c).
//!
//! - `showNotification` usa `tauri-plugin-notification` con los mismos defaults
//!   que `gui/main.js:150-185`: título `OmniChat`, cuerpo vacío, `silent` sólo si
//!   el argumento es truthy en JS. `conversationId` se conserva en el plan; el
//!   plugin v2 no expone un callback de click multiplataforma, así que el
//!   `conduit:openConversation` que emitía Electron queda documentado como gap.
//! - `flashFrame` no tiene equivalente directo en Tauri: se usa la API de
//!   atención de ventana más cercana (`request_user_attention`), `true` →
//!   `Some(UserAttentionType::Informational)` y `false` → `None` (cancelar).

use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType, WebviewWindow};
use tauri_plugin_notification::{ActionPerformed, NotificationExt};

/// Título por defecto de `gui/main.js:157` (`title || 'OmniChat'`).
pub const DEFAULT_NOTIFICATION_TITLE: &str = "OmniChat";
/// Evento que emite `mainWindow.webContents.send('conduit:openConversation', conversationId)`.
pub const OPEN_CONVERSATION_EVENT: &str = "conduit:openConversation";
/// Tope del mapa id→conversación para no crecer sin límite.
const MAX_TRACKED_NOTIFICATIONS: usize = 100;

/// Plan de notificación derivado de los argumentos del canal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationPlan {
    pub title: String,
    pub body: String,
    pub conversation_id: Option<String>,
    pub silent: bool,
}

/// Mapa `id` de notificación → `conversationId` para el click (`tap`), que el
/// plugin reporta con el `data` serializado del builder (incluye su `id`).
#[derive(Debug)]
pub struct NotificationTargets {
    next_id: AtomicI32,
    conversations: Mutex<HashMap<i32, String>>,
}

impl Default for NotificationTargets {
    fn default() -> Self {
        Self {
            next_id: AtomicI32::new(1),
            conversations: Mutex::new(HashMap::new()),
        }
    }
}

impl NotificationTargets {
    /// Reserva un id y recuerda la conversación asociada.
    pub fn register(&self, conversation_id: &str) -> i32 {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut map) = self.conversations.lock() {
            if map.len() >= MAX_TRACKED_NOTIFICATIONS {
                map.clear();
            }
            map.insert(id, conversation_id.to_string());
        }
        id
    }

    pub fn conversation_for(&self, notification_id: Option<i32>) -> Option<String> {
        let id = notification_id?;
        self.conversations.lock().ok()?.get(&id).cloned()
    }
}

/// Coerción truthy de JavaScript (`!!value`).
pub fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number
            .as_f64()
            .map(|value| value != 0.0 && !value.is_nan())
            .unwrap_or(true),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// `{ title, body, conversationId, silent } = options || {}` con los defaults
/// de `gui/main.js:157-159`.
pub fn notification_plan(args: &Value) -> NotificationPlan {
    let options = args.get(0).and_then(Value::as_object);
    let title = options
        .and_then(|options| options.get("title"))
        .and_then(Value::as_str)
        .filter(|title| !title.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| DEFAULT_NOTIFICATION_TITLE.to_string());
    let body = options
        .and_then(|options| options.get("body"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_default();
    let conversation_id = options
        .and_then(|options| options.get("conversationId"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let silent = js_truthy(options.and_then(|options| options.get("silent")));
    NotificationPlan {
        title,
        body,
        conversation_id,
        silent,
    }
}

/// `mainWindow.flashFrame(!!flag)` → atención de ventana equivalente.
pub fn flash_request(flag: bool) -> Option<UserAttentionType> {
    if flag {
        Some(UserAttentionType::Informational)
    } else {
        None
    }
}

/// `conduit:showNotification`: `{ supported: true, shown: true }` o
/// `{ supported: false, error }` (`gui/main.js:162-184`).
pub fn handle_show_notification(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let plan = notification_plan(args);
    let mut builder = app
        .notification()
        .builder()
        .title(plan.title.as_str())
        .body(plan.body.as_str());
    if plan.silent {
        builder = builder.silent();
    }
    if let Some(conversation_id) = plan.conversation_id.as_deref() {
        if let Some(targets) = app.try_state::<NotificationTargets>() {
            builder = builder.id(targets.register(conversation_id));
        }
    }
    match builder.show() {
        Ok(()) => Ok(json!({ "supported": true, "shown": true })),
        Err(err) => Ok(json!({ "supported": false, "error": err.to_string() })),
    }
}

/// Click en una notificación (`gui/main.js:166-176`): enfoca la ventana, limpia
/// la atención y emite `conduit:openConversation` si la notificación tenía una
/// conversación asociada.
pub fn handle_notification_action(app: &AppHandle, action: &ActionPerformed) {
    if action.action_id() != "tap" {
        return;
    }
    let conversation = app
        .try_state::<NotificationTargets>()
        .and_then(|targets| targets.conversation_for(action.notification().map(|n| n.id())));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.request_user_attention(None);
    }
    if let Some(conversation_id) = conversation {
        let _ = app.emit(OPEN_CONVERSATION_EVENT, conversation_id);
    }
}

/// Registra el handler de click de las notificaciones (una sola vez en `setup`).
pub fn register_notification_actions(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |action| {
        handle_notification_action(&handle, action);
    });
}

/// `conduit:flashFrame`: `true` si la ventana aceptó el pedido, `false` si no
/// (`gui/main.js:187-197`).
pub fn handle_flash_frame(window: &WebviewWindow, args: &Value) -> Result<Value, String> {
    let flag = js_truthy(args.get(0));
    Ok(Value::Bool(
        window.request_user_attention(flash_request(flag)).is_ok(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_truthy_matches_javascript_coercion() {
        assert!(!js_truthy(None));
        assert!(!js_truthy(Some(&Value::Null)));
        assert!(!js_truthy(Some(&json!(false))));
        assert!(!js_truthy(Some(&json!(0))));
        assert!(!js_truthy(Some(&json!(0.0))));
        assert!(!js_truthy(Some(&json!(""))));
        assert!(js_truthy(Some(&json!(true))));
        assert!(js_truthy(Some(&json!(1))));
        assert!(js_truthy(Some(&json!(-0.5))));
        assert!(js_truthy(Some(&json!("x"))));
        assert!(js_truthy(Some(&json!([1]))));
        assert!(js_truthy(Some(&json!({ "a": 1 }))));
    }

    #[test]
    fn notification_plan_keeps_the_main_js_defaults() {
        let plan = notification_plan(&json!([]));
        assert_eq!(
            plan,
            NotificationPlan {
                title: DEFAULT_NOTIFICATION_TITLE.to_string(),
                body: String::new(),
                conversation_id: None,
                silent: false,
            }
        );

        let plan = notification_plan(&json!([{
            "title": "Ana",
            "body": "hola",
            "conversationId": "conv-1",
            "silent": true,
        }]));
        assert_eq!(
            plan,
            NotificationPlan {
                title: "Ana".to_string(),
                body: "hola".to_string(),
                conversation_id: Some("conv-1".to_string()),
                silent: true,
            }
        );

        // Falsy en JS: `title || 'OmniChat'`, `silent: !!silent`.
        let plan = notification_plan(&json!([{ "title": "", "body": null, "silent": 0 }]));
        assert_eq!(plan.title, DEFAULT_NOTIFICATION_TITLE);
        assert_eq!(plan.body, "");
        assert_eq!(plan.conversation_id, None);
        assert!(!plan.silent);

        let plan = notification_plan(&json!([{ "title": "Conduit", "silent": "sí" }]));
        assert!(plan.silent);
    }

    #[test]
    fn flash_request_maps_to_the_closest_window_attention_api() {
        assert_eq!(flash_request(true), Some(UserAttentionType::Informational));
        assert_eq!(flash_request(false), None);
    }

    #[test]
    fn notification_targets_map_ids_to_conversations_and_bound_the_map() {
        let targets = NotificationTargets::default();
        let first = targets.register("conv-1");
        let second = targets.register("conv-2");
        assert_ne!(first, second);
        assert_eq!(targets.conversation_for(Some(first)).as_deref(), Some("conv-1"));
        assert_eq!(targets.conversation_for(Some(second)).as_deref(), Some("conv-2"));
        assert_eq!(targets.conversation_for(None), None);
        assert_eq!(targets.conversation_for(Some(9_999)), None);

        for index in 0..(MAX_TRACKED_NOTIFICATIONS * 2) {
            targets.register(&format!("conv-{}", index));
        }
        assert_eq!(targets.conversation_for(Some(first)), None, "el mapa se acota");
    }
}
