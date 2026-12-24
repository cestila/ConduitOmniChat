//! Cliente gRPC del shell Tauri (T4b): port de `gui/conduit-client.js`.
//!
//! - **Contrato**: el mismo `sdk/proto/conduit.proto` que cargaba el cliente JS;
//!   `build.rs` genera los mensajes prost y un `FileDescriptorSet` que acá se usa
//!   con `prost-reflect` para serializar respuestas con la misma forma JSON que
//!   producía proto-loader (`keepCase`, `longs: String`, `enums: String`,
//!   `defaults: true`): nombres snake_case, int64 como string, enums por nombre
//!   (`PROVIDER_TELEGRAM`), escalares con su default y repetidos como `[]`.
//! - **Dirección**: `127.0.0.1:50051`, igual que `gui/main.js:159`
//!   (`new ConduitRpcClient('127.0.0.1:50051')`).
//! - **Errores**: se conservan los mensajes exactos de `gui/main.js`
//!   (`Cliente RPC no inicializado`, `RPC client not initialized`) y las
//!   respuestas de relleno por canal (`[]`, `{}`, `{ success: false }`); los
//!   errores gRPC se formatean como grpc-js: `<code> <CODE_NAME>: <detalle>`.
//! - **Stream de eventos**: `StreamEvents` se reenvía como evento Tauri
//!   `conduit:event` (el que escucha `shim/conduit-shim.js`). Tras
//!   `conduit:restartDaemon` o `conduit:daemon-exit` el stream se reabre; si la
//!   conexión falla, se reintenta con `ReconnectSchedule` (backoff acotado, sin
//!   busy loop) y se corta de inmediato al cancelar o cerrar la app.
//! - **QR**: `listAccounts`/`connectAccount` agregan `qr_data_url` cuando la
//!   cuenta trae `qr_code`, como hacía `gui/main.js` con el paquete `qrcode`
//!   (acá SVG data URL, sin dependencia de imágenes).

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use prost::Message as _;
use prost_reflect::{DescriptorPool, DynamicMessage, SerializeOptions};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;
use tonic::transport::{Channel, Endpoint};
use tonic::Code;

#[allow(dead_code)]
pub mod proto {
    tonic::include_proto!("conduit.v1");
}

/// `FileDescriptorSet` generado por `build.rs` desde `sdk/proto/conduit.proto`.
pub const DESCRIPTOR_SET: &[u8] = tonic::include_file_descriptor_set!("conduit_descriptor");

/// Mensaje de `gui/main.js:434,439,444,449,455,460` cuando no hay cliente RPC.
pub const RPC_NOT_INITIALIZED_MESSAGE: &str = "RPC client not initialized";
/// `error` de `conduit:getStatus` sin cliente RPC (`gui/main.js:178`).
pub const GET_STATUS_NOT_INITIALIZED_MESSAGE: &str = "Cliente RPC no inicializado";
/// Prefijo del warning del stream en `gui/main.js:168`.
pub const STREAM_NOTICE_PREFIX: &str = "gRPC Stream notice:";
/// Evento Tauri que reemplaza a `webContents.send('conduit:event', envelope)`.
pub const EVENT_NAME: &str = "conduit:event";

/// Backoff de reconexión del stream en milisegundos (primer intento 500 ms,
/// tope 5 s). Nunca es 0: no hay busy loop.
pub const RECONNECT_DELAYS_MS: [u64; 5] = [500, 1000, 2000, 4000, 5000];

// --- Endpoint -----------------------------------------------------------------

/// `http://<host>:<port>`, con brackets para IPv6 (`::1` → `[::1]`).
pub fn endpoint_for(host: &str, port: u16) -> String {
    let host = host.trim();
    if host.starts_with('[') || !host.contains(':') {
        format!("http://{}:{}", host, port)
    } else {
        format!("http://[{}]:{}", host, port)
    }
}

/// Endpoint del daemon: mismo host/puerto que `gui/main.js:159`.
pub fn default_endpoint() -> String {
    endpoint_for(crate::daemon::DEFAULT_HOST, crate::daemon::DEFAULT_PORT)
}

fn endpoint() -> Result<Endpoint, String> {
    Endpoint::from_shared(default_endpoint())
        .map_err(|err| format!("{}: {}", RPC_NOT_INITIALIZED_MESSAGE, err))
}

async fn connect() -> Result<Channel, String> {
    let endpoint = endpoint()?;
    endpoint
        .connect()
        .await
        .map_err(|err| transport_status_message(&err))
}

// --- Errores ------------------------------------------------------------------

/// Código numérico de gRPC (el mismo `code` que exponía grpc-js).
pub fn grpc_code_number(code: Code) -> u32 {
    match code {
        Code::Ok => 0,
        Code::Cancelled => 1,
        Code::Unknown => 2,
        Code::InvalidArgument => 3,
        Code::DeadlineExceeded => 4,
        Code::NotFound => 5,
        Code::AlreadyExists => 6,
        Code::PermissionDenied => 7,
        Code::ResourceExhausted => 8,
        Code::FailedPrecondition => 9,
        Code::Aborted => 10,
        Code::OutOfRange => 11,
        Code::Unimplemented => 12,
        Code::Internal => 13,
        Code::Unavailable => 14,
        Code::DataLoss => 15,
        Code::Unauthenticated => 16,
    }
}

/// Nombre del código con la misma grafía que `grpc.status` de grpc-js.
pub fn grpc_code_name(code: Code) -> &'static str {
    match code {
        Code::Ok => "OK",
        Code::Cancelled => "CANCELLED",
        Code::Unknown => "UNKNOWN",
        Code::InvalidArgument => "INVALID_ARGUMENT",
        Code::DeadlineExceeded => "DEADLINE_EXCEEDED",
        Code::NotFound => "NOT_FOUND",
        Code::AlreadyExists => "ALREADY_EXISTS",
        Code::PermissionDenied => "PERMISSION_DENIED",
        Code::ResourceExhausted => "RESOURCE_EXHAUSTED",
        Code::FailedPrecondition => "FAILED_PRECONDITION",
        Code::Aborted => "ABORTED",
        Code::OutOfRange => "OUT_OF_RANGE",
        Code::Unimplemented => "UNIMPLEMENTED",
        Code::Internal => "INTERNAL",
        Code::Unavailable => "UNAVAILABLE",
        Code::DataLoss => "DATA_LOSS",
        Code::Unauthenticated => "UNAUTHENTICATED",
    }
}

/// Mismo formato que `e.message` de grpc-js: `"<code> <CODE_NAME>: <detalle>"`.
pub fn grpc_status_message(code: Code, details: &str) -> String {
    format!(
        "{} {}: {}",
        grpc_code_number(code),
        grpc_code_name(code),
        details
    )
}

fn error_chain_summary(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(item) = current {
        let text = item.to_string();
        if !text.is_empty() && !parts.iter().any(|part| part == &text) {
            parts.push(text);
        }
        current = item.source();
    }
    parts.join(": ")
}

/// `tonic::Status` → mensaje con formato grpc-js (incluye la cadena de causas,
/// p. ej. `Connection refused`).
pub fn status_message(status: &tonic::Status) -> String {
    grpc_status_message(status.code(), &error_chain_summary(status))
}

fn transport_status_message(err: &tonic::transport::Error) -> String {
    grpc_status_message(Code::Unavailable, &error_chain_summary(err))
}

fn logged_error(channel: &str, message: &str) -> String {
    eprintln!("Error {}: {}", channel, message);
    message.to_string()
}

/// `conduit:getStatus` sin cliente RPC (`gui/main.js:178`).
pub fn get_status_not_initialized() -> Value {
    json!({ "error": GET_STATUS_NOT_INITIALIZED_MESSAGE, "healthy": false })
}

/// `conduit:getStatus` con error de RPC (`gui/main.js:181`).
pub fn get_status_failure(message: &str) -> Value {
    json!({ "error": message, "healthy": false })
}

// --- JSON con forma de proto-loader -------------------------------------------

fn pool() -> &'static DescriptorPool {
    static POOL: OnceLock<DescriptorPool> = OnceLock::new();
    POOL.get_or_init(|| {
        DescriptorPool::decode(DESCRIPTOR_SET).expect("conduit descriptor set must decode")
    })
}

fn message_descriptor(name: &str) -> Result<prost_reflect::MessageDescriptor, String> {
    pool()
        .get_message_by_name(name)
        .ok_or_else(|| format!("conduit proto message not found: {}", name))
}

fn serialize_options() -> SerializeOptions {
    SerializeOptions::new()
        .use_proto_field_name(true)
        .skip_default_fields(false)
}

fn deserialize_options() -> prost_reflect::DeserializeOptions {
    prost_reflect::DeserializeOptions::new().deny_unknown_fields(false)
}

fn serialize_message_bytes(name: &str, bytes: &[u8]) -> Result<Value, String> {
    let descriptor = message_descriptor(name)?;
    let dynamic = DynamicMessage::decode(descriptor, bytes)
        .map_err(|err| format!("{}: {}", name, err))?;
    let mut serializer = serde_json::Serializer::new(Vec::new());
    dynamic
        .serialize_with_options(&mut serializer, &serialize_options())
        .map_err(|err| format!("{}: {}", name, err))?;
    serde_json::from_slice(&serializer.into_inner()).map_err(|err| format!("{}: {}", name, err))
}

/// Convierte un mensaje prost a la forma JSON de proto-loader.
pub fn message_to_json<M: prost::Message>(name: &str, message: &M) -> Result<Value, String> {
    serialize_message_bytes(name, &message.encode_to_vec())
}

/// Convierte JSON (forma proto-loader, snake_case) a un mensaje prost.
pub fn json_to_message<M: prost::Message + Default>(name: &str, value: &Value) -> Result<M, String> {
    let descriptor = message_descriptor(name)?;
    let dynamic = DynamicMessage::deserialize_with_options(descriptor, value, &deserialize_options())
        .map_err(|err| format!("{}: {}", name, err))?;
    let bytes = dynamic.encode_to_vec();
    M::decode(bytes.as_slice()).map_err(|err| format!("{}: {}", name, err))
}

fn optional_message_to_json<M: prost::Message>(
    name: &str,
    message: &Option<M>,
) -> Result<Value, String> {
    match message {
        Some(message) => message_to_json(name, message),
        None => Ok(Value::Null),
    }
}

fn message_list_to_json<M: prost::Message>(name: &str, messages: &[M]) -> Result<Value, String> {
    let mut items = Vec::with_capacity(messages.len());
    for message in messages {
        items.push(message_to_json(name, message)?);
    }
    Ok(Value::Array(items))
}

/// `EventEnvelope` → payload JSON de `conduit:event`.
pub fn envelope_to_json(envelope: &proto::EventEnvelope) -> Result<Value, String> {
    message_to_json("conduit.v1.EventEnvelope", envelope)
}

// --- QR de `qr_data_url` ------------------------------------------------------

/// Data URL SVG del QR (main.js usaba `QRCode.toDataURL(qr_code, ...)`).
pub fn qr_data_url(qr_code: &str) -> Option<String> {
    let code = qrcode::QrCode::new(qr_code.as_bytes()).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(180, 180)
        .quiet_zone(true)
        .build();
    let encoded = base64::engine::general_purpose::STANDARD.encode(svg.as_bytes());
    Some(format!("data:image/svg+xml;base64,{}", encoded))
}

/// Agrega `qr_data_url` cuando la cuenta trae `qr_code` y no es ya un data URL
/// (`gui/main.js:385-391,412-418`).
pub fn with_qr_data_url(account: &mut Value) {
    let qr_code = match account.get("qr_code").and_then(Value::as_str) {
        Some(qr_code) if !qr_code.is_empty() && !qr_code.starts_with("data:image") => {
            qr_code.to_string()
        }
        _ => return,
    };
    if let Some(data_url) = qr_data_url(&qr_code) {
        if let Some(object) = account.as_object_mut() {
            object.insert("qr_data_url".to_string(), Value::String(data_url));
        }
    }
}

// --- Reconexión del stream ----------------------------------------------------

/// Backoff por número de intento (saturado en el último escalón).
pub fn reconnect_delay_ms(attempt: usize) -> u64 {
    let index = attempt.min(RECONNECT_DELAYS_MS.len() - 1);
    RECONNECT_DELAYS_MS[index]
}

/// Backoff exponencial acotado del stream de eventos.
#[derive(Debug, Clone)]
pub struct ReconnectSchedule {
    attempt: usize,
}

impl Default for ReconnectSchedule {
    fn default() -> Self {
        Self::new()
    }
}

impl ReconnectSchedule {
    pub fn new() -> Self {
        ReconnectSchedule { attempt: 0 }
    }

    pub fn next_delay(&mut self) -> Duration {
        let delay = Duration::from_millis(reconnect_delay_ms(self.attempt));
        self.attempt = self.attempt.saturating_add(1);
        delay
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }
}

/// El stream cancelado (`CANCELLED`) se cierra a propósito y no reconecta
/// (`gui/conduit-client.js:456`).
pub fn should_reconnect(code: Code) -> bool {
    code != Code::Cancelled
}

// --- Args posicionales del contrato ------------------------------------------

fn arg_string(args: &Value, index: usize) -> String {
    match args.get(index) {
        Some(Value::String(value)) => value.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        _ => String::new(),
    }
}

fn arg_i64(args: &Value, index: usize, default: i64) -> i64 {
    match args.get(index) {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value as i64))
            .unwrap_or(default),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn arg_i32(args: &Value, index: usize, default: i32) -> i32 {
    match args.get(index) {
        Some(Value::Number(number)) => number
            .as_i64()
            .map(|value| value as i32)
            .or_else(|| number.as_f64().map(|value| value as i32))
            .unwrap_or(default),
        Some(Value::String(text)) => text.trim().parse::<f64>().map(|v| v as i32).unwrap_or(default),
        _ => default,
    }
}

fn arg_f64(args: &Value, index: usize, default: f64) -> f64 {
    match args.get(index) {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(default),
        Some(Value::String(text)) => text.trim().parse::<f64>().unwrap_or(default),
        _ => default,
    }
}

fn arg_bool(args: &Value, index: usize, default: bool) -> bool {
    match args.get(index) {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().map(|value| value != 0.0).unwrap_or(default),
        Some(Value::String(text)) => !text.is_empty() && text != "false" && text != "0",
        _ => default,
    }
}

fn arg_string_list(args: &Value, index: usize) -> Vec<String> {
    match args.get(index) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(|text| text.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

/// `(limit, offset)` de `listConversations(limit = 50, offset = 0)`.
pub fn list_conversations_args(args: &Value) -> (i32, i32) {
    (arg_i32(args, 0, 50), arg_i32(args, 1, 0))
}

/// `(conversation_id, limit, before_message_id)` de
/// `getMessages(conversationId, limit = 50, beforeMessageId = '')`.
pub fn get_messages_args(args: &Value) -> (String, i32, String) {
    (
        arg_string(args, 0),
        arg_i32(args, 1, 50),
        arg_string(args, 2),
    )
}

fn first_string(object: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(Value::String(text)) = object.get(*key) {
            if !text.is_empty() {
                return text.clone();
            }
        }
    }
    String::new()
}

fn first_i64(object: &Value, keys: &[&str]) -> i64 {
    for key in keys {
        match object.get(*key) {
            None | Some(Value::Null) => continue,
            Some(value) => return json_number_to_i64(value).unwrap_or(0),
        }
    }
    0
}


fn first_bool(object: &Value, keys: &[&str]) -> bool {
    for key in keys {
        match object.get(*key) {
            None | Some(Value::Null) => continue,
            Some(Value::Bool(flag)) => return *flag,
            Some(Value::Number(number)) => return number.as_f64().map(|v| v != 0.0).unwrap_or(false),
            Some(Value::String(text)) => return !text.is_empty() && text != "false" && text != "0",
            _ => {}
        }
    }
    false
}

fn first_i32_list(object: &Value, keys: &[&str]) -> Vec<i32> {
    for key in keys {
        if let Some(Value::Array(items)) = object.get(*key) {
            return items
                .iter()
                .filter_map(|item| json_number_to_i64(item).map(|value| value as i32))
                .collect();
        }
    }
    Vec::new()
}

fn json_number_to_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float as i64)),
        Value::String(text) => text
            .trim()
            .parse::<i64>()
            .ok()
            .or_else(|| text.trim().parse::<f64>().ok().map(|float| float as i64)),
        Value::Bool(flag) => Some(if *flag { 1 } else { 0 }),
        _ => None,
    }
}

/// Adjuntos salientes con los mismos fallbacks que `gui/conduit-client.js:76-82`.
pub fn outgoing_attachments_from_json(value: &Value) -> Vec<proto::OutgoingAttachment> {
    let items = match value {
        Value::Array(items) => items,
        _ => return Vec::new(),
    };
    items
        .iter()
        .map(|item| proto::OutgoingAttachment {
            file_path: first_string(item, &["path", "file_path"]),
            file_name: first_string(item, &["name", "file_name"]),
            mime_type: first_string(item, &["mime", "mime_type"]),
            file_size: first_i64(item, &["size", "file_size"]),
            width: first_i64(item, &["width"]) as i32,
            height: first_i64(item, &["height"]) as i32,
            duration_seconds: first_i64(item, &["duration_seconds", "durationSeconds"]) as i32,
            waveform: first_i32_list(item, &["waveform"]),
            is_voice: first_bool(item, &["is_voice", "isVoice", "voice"]),
            is_animated: first_bool(item, &["is_animated", "isAnimated", "animated"]),
            view_once: first_bool(item, &["view_once", "viewOnce"]),
            has_spoiler: first_bool(item, &["has_spoiler", "hasSpoiler", "spoiler"]),
            album_id: first_string(item, &["album_id", "albumId"]),
        })
        .collect()
}

/// `Provider` del argumento de `addAccount`: nombre de enum del manifiesto
/// (`PROVIDER_TELEGRAM`), nombre corto (`telegram`) o número.
pub fn provider_from_arg(value: &Value) -> i32 {
    match value {
        Value::Number(number) => number.as_i64().map(|v| v as i32).unwrap_or(0),
        Value::String(text) => {
            let trimmed = text.trim();
            if let Ok(number) = trimmed.parse::<i32>() {
                return number;
            }
            let upper = trimmed.to_ascii_uppercase();
            let name = if upper.starts_with("PROVIDER_") {
                upper
            } else {
                format!("PROVIDER_{}", upper)
            };
            match name.as_str() {
                "PROVIDER_WHATSAPP" => proto::Provider::Whatsapp as i32,
                "PROVIDER_TELEGRAM" => proto::Provider::Telegram as i32,
                "PROVIDER_DISCORD" => proto::Provider::Discord as i32,
                "PROVIDER_SLACK" => proto::Provider::Slack as i32,
                "PROVIDER_GMAIL" => proto::Provider::Gmail as i32,
                _ => proto::Provider::Unspecified as i32,
            }
        }
        _ => proto::Provider::Unspecified as i32,
    }
}

// --- Cliente -----------------------------------------------------------------

fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("conduit-grpc")
            .enable_all()
            .build()
            .expect("conduit gRPC runtime must build")
    })
}

/// Corre un future en el runtime propio y bloquea al llamador (el dispatcher ya
/// corre en el pool de bloqueo de Tauri). Evita `block_on` anidados.
pub(crate) fn run_blocking<F, T>(future: F) -> T
where
    F: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    runtime().spawn(async move {
        let _ = tx.send(future.await);
    });
    rx.recv().expect("conduit gRPC task dropped before completing")
}

async fn unary<Req, Resp>(method: &'static str, request: Req) -> Result<Resp, String>
where
    Req: prost::Message + Default + Send + Sync + 'static,
    Resp: prost::Message + Default + Send + Sync + 'static,
{
    let channel = connect().await?;
    let mut grpc = tonic::client::Grpc::new(channel);
    grpc.ready()
        .await
        .map_err(|err| grpc_status_message(Code::Unknown, &format!("Service was not ready: {}", err)))?;
    let codec: tonic::codec::ProstCodec<Req, Resp> = tonic::codec::ProstCodec::default();
    let path = tonic::codegen::http::uri::PathAndQuery::from_static(method);
    let response = grpc
        .unary(tonic::Request::new(request), path, codec)
        .await
        .map_err(|status| status_message(&status))?;
    Ok(response.into_inner())
}

async fn open_event_stream() -> Result<tonic::codec::Streaming<proto::EventEnvelope>, String> {
    let channel = connect().await?;
    let mut grpc = tonic::client::Grpc::new(channel);
    grpc.ready()
        .await
        .map_err(|err| grpc_status_message(Code::Unknown, &format!("Service was not ready: {}", err)))?;
    let codec: tonic::codec::ProstCodec<proto::StreamEventsRequest, proto::EventEnvelope> =
        tonic::codec::ProstCodec::default();
    let path = tonic::codegen::http::uri::PathAndQuery::from_static(
        "/conduit.v1.ConduitService/StreamEvents",
    );
    let request = tonic::Request::new(proto::StreamEventsRequest {
        event_types: Vec::new(),
    });
    let response = grpc
        .server_streaming(request, path, codec)
        .await
        .map_err(|status| status_message(&status))?;
    Ok(response.into_inner())
}

// --- Stream de eventos --------------------------------------------------------

/// Estado del stream de eventos (`conduit:event`), en `app.manage`.
#[derive(Default)]
pub struct EventStreamState {
    cancel: Mutex<Option<watch::Sender<u64>>>,
}

impl EventStreamState {
    /// Cancela el stream vigente y abre uno nuevo de inmediato.
    pub fn start(&self, app: &AppHandle) {
        self.stop();
        let (tx, rx) = watch::channel(0u64);
        {
            let mut guard = self.cancel.lock().unwrap_or_else(|err| err.into_inner());
            *guard = Some(tx);
        }
        let app = app.clone();
        runtime().spawn(async move {
            stream_loop(app, rx).await;
        });
    }

    /// Corta el stream vigente (no reconecta).
    pub fn stop(&self) {
        let sender = {
            let mut guard = self.cancel.lock().unwrap_or_else(|err| err.into_inner());
            guard.take()
        };
        if let Some(sender) = sender {
            let _ = sender.send(1);
        }
    }
}

type CancelSignal = watch::Receiver<u64>;

/// `true` si el stream fue cancelado mientras se esperaba `duration`.
async fn cancelled_or_sleep(cancel: &mut CancelSignal, duration: Duration) -> bool {
    tokio::select! {
        changed = cancel.changed() => {
            let _ = changed;
            true
        }
        _ = tokio::time::sleep(duration) => false,
    }
}

async fn stream_loop(app: AppHandle, mut cancel: CancelSignal) {
    let mut schedule = ReconnectSchedule::new();
    loop {
        match open_event_stream().await {
            Ok(mut stream) => {
                schedule.reset();
                loop {
                    tokio::select! {
                        changed = cancel.changed() => {
                            let _ = changed;
                            return;
                        }
                        item = stream.message() => {
                            match item {
                                Ok(Some(envelope)) => emit_envelope(&app, &envelope),
                                Ok(None) => break,
                                Err(status) => {
                                    if !should_reconnect(status.code()) {
                                        return;
                                    }
                                    eprintln!("{} {}", STREAM_NOTICE_PREFIX, status_message(&status));
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            Err(message) => eprintln!("{} {}", STREAM_NOTICE_PREFIX, message),
        }
        if cancelled_or_sleep(&mut cancel, schedule.next_delay()).await {
            return;
        }
    }
}

fn grant_attachment_paths_in_value(grants: &crate::local_media::MediaGrantState, value: &Value) {
    match value {
        Value::Array(items) => {
            for item in items {
                grant_attachment_paths_in_value(grants, item);
            }
        }
        Value::Object(map) => {
            for path_key in ["local_path", "file_path"] {
                if let Some(p) = map.get(path_key).and_then(Value::as_str) {
                    let trimmed = p.trim();
                    if !trimmed.is_empty() {
                        let _ = grants.grant(std::path::Path::new(trimmed));
                    }
                }
            }
            for key in [
                "attachments",
                "message",
                "messages",
                "message_received",
                "message_updated",
                "message_sent",
                "attachment",
                "stickers",
                "sticker",
            ] {
                if let Some(child) = map.get(key) {
                    grant_attachment_paths_in_value(grants, child);
                }
            }
        }
        _ => {}
    }
}

fn grant_attachments_from_value(app: &AppHandle, value: &Value) {
    if let Some(state) = app.try_state::<crate::local_media::MediaGrantState>() {
        grant_attachment_paths_in_value(state.inner(), value);
    }
}

fn channel_returns_attachments(channel: &str) -> bool {
    matches!(
        channel,
        "conduit:getMessages"
            | "conduit:sendMessage"
            | "conduit:forwardMessage"
            | "conduit:downloadAttachment"
            | "conduit:searchMessages"
            | "conduit:getPinnedMessages"
            | "conduit:editMessage"
            | "conduit:getPostComments"
            | "conduit:listFavoriteStickers"
            | "conduit:saveFavoriteSticker"
            | "conduit:recordFavoriteStickerUse"
    )
}

fn emit_envelope(app: &AppHandle, envelope: &proto::EventEnvelope) {
    match envelope_to_json(envelope) {
        Ok(payload) => {
            grant_attachments_from_value(app, &payload);
            let _ = app.emit(EVENT_NAME, payload);
        }
        Err(err) => eprintln!("{} {}", STREAM_NOTICE_PREFIX, err),
    }
}

/// Arranca (o reinicia) el stream de eventos: cancela el anterior y abre uno
/// nuevo de inmediato, como `connectGrpc()` en `gui/main.js:152-171`.
pub fn start_event_stream(app: &AppHandle) {
    if let Some(state) = app.try_state::<EventStreamState>() {
        state.start(app);
    }
}

/// `conduit:daemon-exit`: el daemon se cayó, se reabre el stream (reintenta con
/// backoff hasta que vuelva a atender).
pub fn handle_daemon_exit(app: &AppHandle) {
    start_event_stream(app);
}

/// Cierre de la app: corta el stream y sus reintentos.
pub fn stop_event_stream(app: &AppHandle) {
    if let Some(state) = app.try_state::<EventStreamState>() {
        state.stop();
    }
}

// --- Canales `t4-io` gRPC -----------------------------------------------------

fn accounts_to_json(accounts: &[proto::ProtoAccount]) -> Result<Value, String> {
    let mut items = Vec::with_capacity(accounts.len());
    for account in accounts {
        let mut value = message_to_json("conduit.v1.ProtoAccount", account)?;
        with_qr_data_url(&mut value);
        items.push(value);
    }
    Ok(Value::Array(items))
}

fn fallback_empty_list(channel: &str, message: &str) -> Result<Value, String> {
    logged_error(channel, message);
    Ok(Value::Array(Vec::new()))
}

fn fallback_object(channel: &str, message: &str, fallback: Value) -> Result<Value, String> {
    logged_error(channel, message);
    Ok(fallback)
}

async fn call_channel(channel: &str, args: &Value, app_version: &str) -> Result<Value, String> {
    match channel {
        "conduit:getStatus" => match unary::<_, proto::GetStatusResponse>(
            "/conduit.v1.ConduitService/GetStatus",
            proto::GetStatusRequest {},
        )
        .await
        {
            Ok(response) => message_to_json("conduit.v1.GetStatusResponse", &response),
            Err(err) if err.starts_with(RPC_NOT_INITIALIZED_MESSAGE) => {
                Ok(get_status_not_initialized())
            }
            Err(err) => Ok(get_status_failure(&err)),
        },
        "conduit:listConversations" => {
            let (limit, offset) = list_conversations_args(args);
            let request = proto::ListConversationsRequest { limit, offset };
            match unary::<_, proto::ListConversationsResponse>(
                "/conduit.v1.ConduitService/ListConversations",
                request,
            )
            .await
            {
                Ok(response) => {
                    message_list_to_json("conduit.v1.ProtoConversation", &response.conversations)
                }
                Err(err) => fallback_empty_list("listConversations", &err),
            }
        }
        "conduit:getMessages" => {
            let (conversation_id, limit, before_message_id) = get_messages_args(args);
            let request = proto::GetMessagesRequest {
                conversation_id,
                limit,
                before_message_id,
            };
            match unary::<_, proto::GetMessagesResponse>(
                "/conduit.v1.ConduitService/GetMessages",
                request,
            )
            .await
            {
                Ok(response) => message_list_to_json("conduit.v1.ProtoMessage", &response.messages),
                Err(err) => fallback_empty_list("getMessages", &err),
            }
        }
        "conduit:markConversationRead" => {
            let request = proto::MarkConversationReadRequest {
                conversation_id: arg_string(args, 0),
            };
            match unary::<_, proto::MarkConversationReadResponse>(
                "/conduit.v1.ConduitService/MarkConversationRead",
                request,
            )
            .await
            {
                Ok(response) => {
                    message_to_json("conduit.v1.MarkConversationReadResponse", &response)
                }
                Err(err) => fallback_object(
                    "markConversationRead",
                    &err,
                    json!({ "success": false }),
                ),
            }
        }
        "conduit:sendMessage" => {
            let request = proto::SendMessageRequest {
                conversation_id: arg_string(args, 0),
                body: arg_string(args, 1),
                target_channel_id: arg_string(args, 2),
                reply_to_message_id: arg_string(args, 3),
                attachments: outgoing_attachments_from_json(args.get(4).unwrap_or(&Value::Null)),
                location: None,
                shared_contact: None,
                silent: false,
                schedule_at_unix: 0,
            };
            let response: proto::SendMessageResponse = unary(
                "/conduit.v1.ConduitService/SendMessage",
                request,
            )
            .await
            .map_err(|err| logged_error("sendMessage", &err))?;
            optional_message_to_json("conduit.v1.ProtoMessage", &response.message)
        }
        "conduit:sendReaction" => {
            let request = proto::SendReactionRequest {
                message_id: arg_string(args, 0),
                emoji: arg_string(args, 1),
            };
            let response: proto::SendReactionResponse = unary(
                "/conduit.v1.ConduitService/SendReaction",
                request,
            )
            .await
            .map_err(|err| logged_error("sendReaction", &err))?;
            message_to_json("conduit.v1.SendReactionResponse", &response)
        }
        "conduit:sendVote" => {
            let request = proto::SendVoteRequest {
                message_id: arg_string(args, 0),
                selected_options: arg_string_list(args, 1),
            };
            let response: proto::SendVoteResponse =
                unary("/conduit.v1.ConduitService/SendVote", request)
                    .await
                    .map_err(|err| logged_error("sendVote", &err))?;
            message_to_json("conduit.v1.SendVoteResponse", &response)
        }
        "conduit:sendPoll" => {
            let request = proto::SendPollRequest {
                conversation_id: arg_string(args, 0),
                question: arg_string(args, 1),
                options: arg_string_list(args, 2),
                selectable_count: arg_i32(args, 3, 1),
                is_anonymous: arg_bool(args, 4, false),
                is_quiz: arg_bool(args, 5, false),
                correct_option_ids: arg_string_list(args, 6),
                explanation: arg_string(args, 7),
                close_at_unix: arg_i64(args, 8, 0),
                allow_retract: arg_bool(args, 9, true),
                hide_results_until_close: arg_bool(args, 10, false),
                shuffle_options: arg_bool(args, 11, false),
                title: arg_string(args, 12),
                reply_to_message_id: String::new(),
            };
            let response: proto::SendPollResponse =
                unary("/conduit.v1.ConduitService/SendPoll", request)
                    .await
                    .map_err(|err| logged_error("sendPoll", &err))?;
            optional_message_to_json("conduit.v1.ProtoMessage", &response.message)
        }
        "conduit:closePoll" => {
            let request = proto::ClosePollRequest {
                message_id: arg_string(args, 0),
            };
            let response: proto::ClosePollResponse =
                unary("/conduit.v1.ConduitService/ClosePoll", request)
                    .await
                    .map_err(|err| logged_error("closePoll", &err))?;
            message_to_json("conduit.v1.ClosePollResponse", &response)
        }
        "conduit:getPollVoters" => {
            let request = proto::GetPollVotersRequest {
                message_id: arg_string(args, 0),
                option_id: arg_string(args, 1),
                limit: arg_i32(args, 2, 50),
                offset: 0,
            };
            let response: proto::GetPollVotersResponse =
                unary("/conduit.v1.ConduitService/GetPollVoters", request)
                    .await
                    .map_err(|err| logged_error("getPollVoters", &err))?;
            message_to_json("conduit.v1.GetPollVotersResponse", &response)
        }
        "conduit:clickButton" => {
            let request = proto::ClickButtonRequest {
                message_id: arg_string(args, 0),
                button_id: arg_string(args, 1),
                button_text: arg_string(args, 2),
            };
            let response: proto::ClickButtonResponse =
                unary("/conduit.v1.ConduitService/ClickButton", request)
                    .await
                    .map_err(|err| logged_error("clickButton", &err))?;
            message_to_json("conduit.v1.ClickButtonResponse", &response)
        }
        "conduit:editMessage" => {
            let request = proto::EditMessageRequest {
                message_id: arg_string(args, 0),
                new_body: arg_string(args, 1),
            };
            let response: proto::EditMessageResponse =
                unary("/conduit.v1.ConduitService/EditMessage", request)
                    .await
                    .map_err(|err| logged_error("editMessage", &err))?;
            optional_message_to_json("conduit.v1.ProtoMessage", &response.message)
        }
        "conduit:sendLocation" => {
            let request = proto::SendMessageRequest {
                conversation_id: arg_string(args, 0),
                body: String::new(),
                target_channel_id: String::new(),
                reply_to_message_id: String::new(),
                attachments: Vec::new(),
                location: Some(proto::ProtoLocation {
                    latitude: arg_f64(args, 1, 0.0),
                    longitude: arg_f64(args, 2, 0.0),
                    title: arg_string(args, 3),
                    address: arg_string(args, 4),
                }),
                shared_contact: None,
                silent: false,
                schedule_at_unix: 0,
            };
            let response: proto::SendMessageResponse = unary(
                "/conduit.v1.ConduitService/SendMessage",
                request,
            )
            .await
            .map_err(|err| logged_error("sendLocation", &err))?;
            optional_message_to_json("conduit.v1.ProtoMessage", &response.message)
        }
        "conduit:sendSharedContact" => {
            let request = proto::SendMessageRequest {
                conversation_id: arg_string(args, 0),
                body: String::new(),
                target_channel_id: String::new(),
                reply_to_message_id: String::new(),
                attachments: Vec::new(),
                location: None,
                shared_contact: Some(proto::ProtoSharedContact {
                    display_name: arg_string(args, 1),
                    phone_number: arg_string(args, 2),
                    vcard: arg_string(args, 3),
                }),
                silent: false,
                schedule_at_unix: 0,
            };
            let response: proto::SendMessageResponse = unary(
                "/conduit.v1.ConduitService/SendMessage",
                request,
            )
            .await
            .map_err(|err| logged_error("sendSharedContact", &err))?;
            optional_message_to_json("conduit.v1.ProtoMessage", &response.message)
        }
        "conduit:forwardMessage" => {
            let request = proto::ForwardMessageRequest {
                message_ids: arg_string_list(args, 0),
                target_conversation_id: arg_string(args, 1),
                drop_author: arg_bool(args, 2, false),
                silent: arg_bool(args, 3, false),
            };
            let response: proto::ForwardMessageResponse =
                unary("/conduit.v1.ConduitService/ForwardMessage", request)
                    .await
                    .map_err(|err| logged_error("forwardMessage", &err))?;
            message_to_json("conduit.v1.ForwardMessageResponse", &response)
        }
        "conduit:sendChatAction" => {
            let request = proto::SendChatActionRequest {
                conversation_id: arg_string(args, 0),
                action: arg_string(args, 1),
            };
            let response: proto::SendChatActionResponse =
                unary("/conduit.v1.ConduitService/SendChatAction", request)
                    .await
                    .map_err(|err| logged_error("sendChatAction", &err))?;
            message_to_json("conduit.v1.SendChatActionResponse", &response)
        }
        "conduit:saveDraft" => {
            let request = proto::SaveDraftRequest {
                conversation_id: arg_string(args, 0),
                body: arg_string(args, 1),
                reply_to_message_id: arg_string(args, 2),
            };
            let response: proto::SaveDraftResponse =
                unary("/conduit.v1.ConduitService/SaveDraft", request)
                    .await
                    .map_err(|err| logged_error("saveDraft", &err))?;
            message_to_json("conduit.v1.SaveDraftResponse", &response)
        }
        "conduit:clearDraft" => {
            let request = proto::ClearDraftRequest {
                conversation_id: arg_string(args, 0),
            };
            let response: proto::ClearDraftResponse =
                unary("/conduit.v1.ConduitService/ClearDraft", request)
                    .await
                    .map_err(|err| logged_error("clearDraft", &err))?;
            message_to_json("conduit.v1.ClearDraftResponse", &response)
        }
        "conduit:listDrafts" => {
            let request = proto::ListDraftsRequest {};
            let response: proto::ListDraftsResponse =
                unary("/conduit.v1.ConduitService/ListDrafts", request)
                    .await
                    .map_err(|err| logged_error("listDrafts", &err))?;
            message_to_json("conduit.v1.ListDraftsResponse", &response)
        }
        "conduit:updateConversationState" => {
            let mut request = proto::UpdateConversationStateRequest {
                conversation_id: arg_string(args, 0),
                ..Default::default()
            };
            let state_value = args.get(1).cloned().unwrap_or(Value::Null);
            if let Some(value) = state_value.get("archived").and_then(Value::as_bool) {
                request.archived = value;
                request.set_archived = true;
            }
            if let Some(value) = state_value.get("muted_until_unix") {
                request.muted_until_unix = value.as_i64().unwrap_or(0);
                request.set_muted = true;
            }
            if let Some(value) = state_value.get("pinned").and_then(Value::as_bool) {
                request.pinned = value;
                request.set_pinned = true;
            }
            if let Some(value) = state_value.get("unread_marked").and_then(Value::as_bool) {
                request.unread_marked = value;
                request.set_unread_marked = true;
            }
            if let Some(value) = state_value.get("disappearing_ttl_seconds") {
                request.disappearing_ttl_seconds = value.as_i64().unwrap_or(0);
                request.set_disappearing_ttl = true;
            }
            let response: proto::UpdateConversationStateResponse =
                unary("/conduit.v1.ConduitService/UpdateConversationState", request)
                    .await
                    .map_err(|err| logged_error("updateConversationState", &err))?;
            message_to_json("conduit.v1.UpdateConversationStateResponse", &response)
        }
        "conduit:deleteConversation" => {
            let request = proto::DeleteConversationRequest {
                conversation_id: arg_string(args, 0),
            };
            let response: proto::DeleteConversationResponse =
                unary("/conduit.v1.ConduitService/DeleteConversation", request)
                    .await
                    .map_err(|err| logged_error("deleteConversation", &err))?;
            message_to_json("conduit.v1.DeleteConversationResponse", &response)
        }
        "conduit:clearConversation" => {
            let request = proto::ClearConversationRequest {
                conversation_id: arg_string(args, 0),
                keep_starred: arg_bool(args, 1, false),
            };
            let response: proto::ClearConversationResponse =
                unary("/conduit.v1.ConduitService/ClearConversation", request)
                    .await
                    .map_err(|err| logged_error("clearConversation", &err))?;
            message_to_json("conduit.v1.ClearConversationResponse", &response)
        }
        "conduit:listFolders" => {
            let request = proto::ListFoldersRequest {
                account_id: arg_string(args, 0),
            };
            let response: proto::ListFoldersResponse =
                unary("/conduit.v1.ConduitService/ListFolders", request)
                    .await
                    .map_err(|err| logged_error("listFolders", &err))?;
            message_to_json("conduit.v1.ListFoldersResponse", &response)
        }
        "conduit:updateFolder" => {
            let folder_value = args.get(0).cloned().unwrap_or(Value::Null);
            let text_field = |key: &str| -> String {
                folder_value
                    .get(key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            let folder = proto::Folder {
                id: text_field("id"),
                provider: text_field("provider"),
                account_id: text_field("account_id"),
                remote_id: text_field("remote_id"),
                title: text_field("title"),
                position: folder_value
                    .get("position")
                    .and_then(Value::as_i64)
                    .unwrap_or(0) as i32,
                filter_json: {
                    let by_snake = text_field("filter_json");
                    if by_snake.is_empty() {
                        text_field("filterJson")
                    } else {
                        by_snake
                    }
                },
            };
            let request = proto::UpdateFolderRequest { folder: Some(folder) };
            let response: proto::UpdateFolderResponse =
                unary("/conduit.v1.ConduitService/UpdateFolder", request)
                    .await
                    .map_err(|err| logged_error("updateFolder", &err))?;
            message_to_json("conduit.v1.UpdateFolderResponse", &response)
        }
        "conduit:deleteFolder" => {
            let request = proto::DeleteFolderRequest {
                id: arg_string(args, 0),
            };
            let response: proto::DeleteFolderResponse =
                unary("/conduit.v1.ConduitService/DeleteFolder", request)
                    .await
                    .map_err(|err| logged_error("deleteFolder", &err))?;
            message_to_json("conduit.v1.DeleteFolderResponse", &response)
        }
        "conduit:deleteMessage" => {
            let request = proto::DeleteMessageRequest {
                message_id: arg_string(args, 0),
                for_everyone: arg_bool(args, 1, true),
                participant_id: String::new(),
            };
            let response: proto::DeleteMessageResponse =
                unary("/conduit.v1.ConduitService/DeleteMessage", request)
                    .await
                    .map_err(|err| logged_error("deleteMessage", &err))?;
            message_to_json("conduit.v1.DeleteMessageResponse", &response)
        }
        "conduit:pinMessage" => {
            let request = proto::PinMessageRequest {
                message_id: arg_string(args, 0),
                pinned: arg_bool(args, 1, true),
            };
            let response: proto::PinMessageResponse =
                unary("/conduit.v1.ConduitService/PinMessage", request)
                    .await
                    .map_err(|err| logged_error("pinMessage", &err))?;
            message_to_json("conduit.v1.PinMessageResponse", &response)
        }
        "conduit:getPinnedMessages" => {
            let request = proto::GetPinnedMessagesRequest {
                conversation_id: arg_string(args, 0),
            };
            match unary::<_, proto::GetPinnedMessagesResponse>(
                "/conduit.v1.ConduitService/GetPinnedMessages",
                request,
            )
            .await
            {
                Ok(response) => message_list_to_json("conduit.v1.ProtoMessage", &response.messages),
                Err(err) => fallback_empty_list("getPinnedMessages", &err),
            }
        }
        "conduit:searchMessages" => {
            let request = proto::SearchMessagesRequest {
                query: arg_string(args, 0),
                limit: arg_i32(args, 1, 0),
                conversation_id: arg_string(args, 2),
                provider: arg_string(args, 3),
                sender: arg_string(args, 4),
                since_unix: arg_i64(args, 5, 0),
                until_unix: arg_i64(args, 6, 0),
                has_media: arg_bool(args, 7, false),
            };
            match unary::<_, proto::SearchMessagesResponse>(
                "/conduit.v1.ConduitService/SearchMessages",
                request,
            )
            .await
            {
                Ok(response) => message_list_to_json("conduit.v1.ProtoMessage", &response.messages),
                Err(err) => fallback_empty_list("searchMessages", &err),
            }
        }
        "conduit:listAccounts" => {
            match unary::<_, proto::ListAccountsResponse>(
                "/conduit.v1.ConduitService/ListAccounts",
                proto::ListAccountsRequest {},
            )
            .await
            {
                Ok(response) => accounts_to_json(&response.accounts),
                Err(err) => fallback_empty_list("listAccounts", &err),
            }
        }
        "conduit:addAccount" => {
            let credentials = match args.get(3) {
                Some(Value::Object(_)) => Some(json_to_message::<proto::ProviderCredentials>(
                    "conduit.v1.ProviderCredentials",
                    &args[3],
                )?),
                _ => None,
            };
            let request = proto::AddAccountRequest {
                provider: provider_from_arg(args.get(0).unwrap_or(&Value::Null)),
                label: arg_string(args, 1),
                identifier: arg_string(args, 2),
                credentials,
            };
            let response: proto::AddAccountResponse =
                unary("/conduit.v1.ConduitService/AddAccount", request).await?;
            optional_message_to_json("conduit.v1.ProtoAccount", &response.account)
        }
        "conduit:removeAccount" => {
            let request = proto::RemoveAccountRequest {
                account_id: arg_string(args, 0),
            };
            let response: proto::RemoveAccountResponse =
                unary("/conduit.v1.ConduitService/RemoveAccount", request).await?;
            message_to_json("conduit.v1.RemoveAccountResponse", &response)
        }
        "conduit:connectAccount" => {
            let request = proto::ConnectAccountRequest {
                account_id: arg_string(args, 0),
            };
            let response: proto::ConnectAccountResponse =
                unary("/conduit.v1.ConduitService/ConnectAccount", request).await?;
            let mut value = message_to_json("conduit.v1.ConnectAccountResponse", &response)?;
            if let Some(avatar) = value.get_mut("account") {
                with_qr_data_url(avatar);
            }
            Ok(value)
        }
        "conduit:disconnectAccount" => {
            let request = proto::DisconnectAccountRequest {
                account_id: arg_string(args, 0),
            };
            let response: proto::DisconnectAccountResponse =
                unary("/conduit.v1.ConduitService/DisconnectAccount", request).await?;
            message_to_json("conduit.v1.DisconnectAccountResponse", &response)
        }
        "conduit:listPlugins" => {
            match unary::<_, proto::ListPluginsResponse>(
                "/conduit.v1.ConduitService/ListPlugins",
                proto::ListPluginsRequest {},
            )
            .await
            {
                Ok(response) => message_list_to_json("conduit.v1.ProtoPluginInfo", &response.plugins),
                Err(err) => fallback_empty_list("listPlugins", &err),
            }
        }
        "conduit:installPlugin" => {
            let request = proto::InstallPluginRequest {
                plugin_id: arg_string(args, 0),
                version: arg_string(args, 1),
            };
            let response: proto::InstallPluginResponse =
                unary("/conduit.v1.ConduitService/InstallPlugin", request).await?;
            message_to_json("conduit.v1.InstallPluginResponse", &response)
        }
        "conduit:uninstallPlugin" => {
            let request = proto::UninstallPluginRequest {
                plugin_id: arg_string(args, 0),
            };
            let response: proto::UninstallPluginResponse =
                unary("/conduit.v1.ConduitService/UninstallPlugin", request).await?;
            message_to_json("conduit.v1.UninstallPluginResponse", &response)
        }
        "conduit:updatePlugin" => {
            let request = proto::UpdatePluginRequest {
                plugin_id: arg_string(args, 0),
                all: arg_bool(args, 1, false),
            };
            let response: proto::UpdatePluginResponse =
                unary("/conduit.v1.ConduitService/UpdatePlugin", request).await?;
            message_to_json("conduit.v1.UpdatePluginResponse", &response)
        }
        "conduit:checkUpdates" => {
            let gui_version = match args.get(1) {
                Some(Value::String(version)) if !version.is_empty() => version.clone(),
                _ => app_version.to_string(),
            };
            let request = proto::CheckUpdatesRequest {
                force_refresh: arg_bool(args, 0, false),
                gui_version,
            };
            let response: proto::CheckUpdatesResponse =
                unary("/conduit.v1.ConduitService/CheckUpdates", request).await?;
            message_to_json("conduit.v1.CheckUpdatesResponse", &response)
        }
        "conduit:markPluginsSeen" => {
            let request = proto::MarkPluginsSeenRequest {
                plugin_ids: arg_string_list(args, 0),
            };
            let response: proto::MarkPluginsSeenResponse =
                unary("/conduit.v1.ConduitService/MarkPluginsSeen", request).await?;
            message_to_json("conduit.v1.MarkPluginsSeenResponse", &response)
        }
        "conduit:togglePlugin" => {
            let request = proto::TogglePluginRequest {
                plugin_id: arg_string(args, 0),
                enable: arg_bool(args, 1, false),
            };
            let response: proto::TogglePluginResponse =
                unary("/conduit.v1.ConduitService/TogglePlugin", request).await?;
            message_to_json("conduit.v1.TogglePluginResponse", &response)
        }
        "conduit:listContacts" => {
            match unary::<_, proto::ListContactsResponse>(
                "/conduit.v1.ConduitService/ListContacts",
                proto::ListContactsRequest {},
            )
            .await
            {
                Ok(response) => message_list_to_json("conduit.v1.ProtoContact", &response.contacts),
                Err(err) => fallback_empty_list("listContacts", &err),
            }
        }
        "conduit:getConversationDetails" => {
            let request = proto::GetConversationDetailsRequest {
                conversation_id: arg_string(args, 0),
                refresh: matches!(args.get(1), Some(Value::Bool(true))),
            };
            let response: proto::GetConversationDetailsResponse =
                unary("/conduit.v1.ConduitService/GetConversationDetails", request).await?;
            message_to_json("conduit.v1.GetConversationDetailsResponse", &response)
        }
        "conduit:syncContacts" => {
            let request = proto::SyncContactsRequest {
                provider: arg_string(args, 0),
                account_id: arg_string(args, 1),
            };
            let response: proto::SyncContactsResponse =
                unary("/conduit.v1.ConduitService/SyncContacts", request).await?;
            message_to_json("conduit.v1.SyncContactsResponse", &response)
        }
        "conduit:addGroupMember" => {
            let request = proto::AddGroupMemberRequest {
                conversation_id: arg_string(args, 0),
                contact_id: arg_string(args, 1),
                remote_id: arg_string(args, 2),
                display_name: arg_string(args, 3),
            };
            let response: proto::GetConversationDetailsResponse =
                unary("/conduit.v1.ConduitService/AddGroupMember", request).await?;
            message_to_json("conduit.v1.GetConversationDetailsResponse", &response)
        }
        "conduit:removeGroupMember" => {
            let request = proto::RemoveGroupMemberRequest {
                conversation_id: arg_string(args, 0),
                remote_id: arg_string(args, 1),
            };
            let response: proto::GetConversationDetailsResponse =
                unary("/conduit.v1.ConduitService/RemoveGroupMember", request).await?;
            message_to_json("conduit.v1.GetConversationDetailsResponse", &response)
        }
        "conduit:setGroupMemberRole" => {
            let request = proto::SetGroupMemberRoleRequest {
                conversation_id: arg_string(args, 0),
                remote_id: arg_string(args, 1),
                role: arg_string(args, 2),
            };
            let response: proto::GetConversationDetailsResponse =
                unary("/conduit.v1.ConduitService/SetGroupMemberRole", request).await?;
            message_to_json("conduit.v1.GetConversationDetailsResponse", &response)
        }
        "conduit:leaveGroup" => {
            let request = proto::LeaveGroupRequest {
                conversation_id: arg_string(args, 0),
            };
            let response: proto::GetConversationDetailsResponse =
                unary("/conduit.v1.ConduitService/LeaveGroup", request).await?;
            message_to_json("conduit.v1.GetConversationDetailsResponse", &response)
        }
        "conduit:searchDirectory" => {
            let request = proto::SearchDirectoryRequest {
                account_id: arg_string(args, 0),
                query: arg_string(args, 1),
                limit: arg_i32(args, 2, 0),
            };
            let response: proto::SearchDirectoryResponse =
                unary("/conduit.v1.ConduitService/SearchDirectory", request).await?;
            message_to_json("conduit.v1.SearchDirectoryResponse", &response)
        }
        "conduit:startChat" => {
            let request = proto::StartChatRequest {
                contact_id: arg_string(args, 0),
                channel_id: arg_string(args, 1),
            };
            let response: proto::StartChatResponse =
                unary("/conduit.v1.ConduitService/StartChat", request).await?;
            optional_message_to_json("conduit.v1.ProtoConversation", &response.conversation)
        }
        "conduit:renameContact" => {
            let request = proto::RenameContactRequest {
                contact_id: arg_string(args, 0),
                display_name: arg_string(args, 1),
            };
            let response: proto::RenameContactResponse =
                unary("/conduit.v1.ConduitService/RenameContact", request).await?;
            optional_message_to_json("conduit.v1.ProtoContact", &response.contact)
        }
        "conduit:getSettings" => {
            match unary::<_, proto::GetSettingsResponse>(
                "/conduit.v1.ConduitService/GetSettings",
                proto::GetSettingsRequest {},
            )
            .await
            {
                Ok(response) => match response.settings {
                    Some(settings) => message_to_json("conduit.v1.AppSettings", &settings),
                    None => Ok(json!({})),
                },
                Err(err) => fallback_object("getSettings", &err, json!({})),
            }
        }
        "conduit:updateSettings" => {
            let settings: proto::AppSettings = match args.get(0) {
                Some(Value::Object(_)) => {
                    json_to_message("conduit.v1.AppSettings", &args[0])?
                }
                _ => proto::AppSettings::default(),
            };
            let request = proto::UpdateSettingsRequest {
                settings: Some(settings),
            };
            let response: proto::UpdateSettingsResponse =
                unary("/conduit.v1.ConduitService/UpdateSettings", request)
                    .await
                    .map_err(|err| logged_error("updateSettings", &err))?;
            match response.settings {
                Some(settings) => message_to_json("conduit.v1.AppSettings", &settings),
                None => Ok(json!({})),
            }
        }
        "conduit:downloadAttachment" => {
            let request = proto::DownloadAttachmentRequest {
                attachment_id: arg_string(args, 0),
                wait: arg_bool(args, 1, false),
            };
            let response: proto::DownloadAttachmentResponse =
                unary("/conduit.v1.ConduitService/DownloadAttachment", request)
                    .await
                    .map_err(|err| logged_error("downloadAttachment", &err))?;
            optional_message_to_json("conduit.v1.ProtoAttachment", &response.attachment)
        }
        "conduit:sendScheduledMessage" => {
            let request = proto::SendMessageRequest {
                conversation_id: arg_string(args, 0),
                body: arg_string(args, 1),
                target_channel_id: String::new(),
                reply_to_message_id: arg_string(args, 2),
                attachments: Vec::new(),
                location: None,
                shared_contact: None,
                silent: arg_bool(args, 4, false),
                schedule_at_unix: args.get(3).and_then(Value::as_i64).unwrap_or(0),
            };
            let response: proto::SendMessageResponse =
                unary("/conduit.v1.ConduitService/SendMessage", request)
                    .await
                    .map_err(|err| logged_error("sendScheduledMessage", &err))?;
            optional_message_to_json("conduit.v1.ScheduledMessage", &response.scheduled)
        }
        "conduit:createGroup" => {
            let request = proto::CreateGroupRequest {
                account_id: arg_string(args, 0),
                title: arg_string(args, 1),
                description: arg_string(args, 2),
                participant_remote_ids: arg_string_list(args, 3),
            };
            let response: proto::CreateGroupResponse =
                unary("/conduit.v1.ConduitService/CreateGroup", request).await?;
            message_to_json("conduit.v1.CreateGroupResponse", &response)
        }
        "conduit:updateGroupInfo" => {
            let request = proto::UpdateGroupInfoRequest {
                conversation_id: arg_string(args, 0),
                title: arg_string(args, 1),
                description: arg_string(args, 2),
                set_title: arg_bool(args, 4, false),
                set_description: arg_bool(args, 5, false),
                avatar_path: arg_string(args, 3),
            };
            let response: proto::UpdateGroupInfoResponse =
                unary("/conduit.v1.ConduitService/UpdateGroupInfo", request).await?;
            message_to_json("conduit.v1.UpdateGroupInfoResponse", &response)
        }
        "conduit:manageInviteLink" => {
            let request = proto::ManageInviteLinkRequest {
                conversation_id: arg_string(args, 0),
                action: arg_string(args, 1),
                link: arg_string(args, 2),
                account_id: arg_string(args, 3),
            };
            let response: proto::ManageInviteLinkResponse =
                unary("/conduit.v1.ConduitService/ManageInviteLink", request).await?;
            message_to_json("conduit.v1.ManageInviteLinkResponse", &response)
        }
        "conduit:manageGroupMember" => {
            let request = proto::ManageGroupMemberRequest {
                conversation_id: arg_string(args, 0),
                remote_id: arg_string(args, 1),
                action: arg_string(args, 2),
                duration_seconds: arg_i32(args, 3, 0),
            };
            let response: proto::ManageGroupMemberResponse =
                unary("/conduit.v1.ConduitService/ManageGroupMember", request).await?;
            message_to_json("conduit.v1.ManageGroupMemberResponse", &response)
        }
        "conduit:listForumTopics" => {
            let request = proto::ListForumTopicsRequest {
                conversation_id: arg_string(args, 0),
                refresh: arg_bool(args, 1, false),
            };
            let response: proto::ListForumTopicsResponse =
                unary("/conduit.v1.ConduitService/ListForumTopics", request).await?;
            message_to_json("conduit.v1.ListForumTopicsResponse", &response)
        }
        "conduit:manageForumTopic" => {
            let request = proto::ManageForumTopicRequest {
                conversation_id: arg_string(args, 0),
                action: arg_string(args, 1),
                topic_id: arg_string(args, 2),
                title: arg_string(args, 3),
                icon_emoji: arg_string(args, 4),
                pinned: arg_bool(args, 5, false),
                hidden: arg_bool(args, 6, false),
            };
            let response: proto::ManageForumTopicResponse =
                unary("/conduit.v1.ConduitService/ManageForumTopic", request).await?;
            message_to_json("conduit.v1.ManageForumTopicResponse", &response)
        }
        "conduit:getPostComments" => {
            let request = proto::GetPostCommentsRequest {
                conversation_id: arg_string(args, 0),
                message_id: arg_string(args, 1),
                limit: arg_i32(args, 2, 0),
                offset: arg_i32(args, 3, 0),
            };
            let response: proto::GetPostCommentsResponse =
                unary("/conduit.v1.ConduitService/GetPostComments", request).await?;
            message_to_json("conduit.v1.GetPostCommentsResponse", &response)
        }
        "conduit:listBotCommands" => {
            let request = proto::ListBotCommandsRequest {
                conversation_id: arg_string(args, 0),
            };
            let response: proto::ListBotCommandsResponse =
                unary("/conduit.v1.ConduitService/ListBotCommands", request).await?;
            message_to_json("conduit.v1.ListBotCommandsResponse", &response)
        }
        "conduit:sendInteractiveMessage" => {
            let text_field = |v: &Value, key: &str| -> String {
                v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
            };
            let buttons = args
                .get(5)
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .map(|b| proto::InteractiveButton {
                            id: text_field(b, "id"),
                            text: text_field(b, "text"),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let sections = args
                .get(6)
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .map(|sec| proto::InteractiveSection {
                            title: text_field(sec, "title"),
                            rows: sec
                                .get("rows")
                                .and_then(Value::as_array)
                                .map(|rows| {
                                    rows.iter()
                                        .map(|r| proto::InteractiveRow {
                                            id: text_field(r, "id"),
                                            title: text_field(r, "title"),
                                            description: text_field(r, "description"),
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let request = proto::SendInteractiveMessageRequest {
                conversation_id: arg_string(args, 0),
                kind: arg_string(args, 1),
                body: arg_string(args, 2),
                title: arg_string(args, 3),
                footer: arg_string(args, 4),
                buttons,
                sections,
            };
            let response: proto::SendInteractiveMessageResponse =
                unary("/conduit.v1.ConduitService/SendInteractiveMessage", request).await?;
            message_to_json("conduit.v1.SendInteractiveMessageResponse", &response)
        }
        "conduit:listScheduledMessages" => {
            let request = proto::ListScheduledMessagesRequest {
                conversation_id: arg_string(args, 0),
            };
            let response: proto::ListScheduledMessagesResponse =
                unary("/conduit.v1.ConduitService/ListScheduledMessages", request).await?;
            message_to_json("conduit.v1.ListScheduledMessagesResponse", &response)
        }
        "conduit:cancelScheduledMessage" => {
            let request = proto::CancelScheduledMessageRequest {
                id: arg_string(args, 0),
            };
            let response: proto::CancelScheduledMessageResponse =
                unary("/conduit.v1.ConduitService/CancelScheduledMessage", request).await?;
            message_to_json("conduit.v1.CancelScheduledMessageResponse", &response)
        }
        "conduit:blockContact" => {
            let request = proto::BlockContactRequest {
                conversation_id: arg_string(args, 0),
                contact_id: arg_string(args, 1),
                blocked: arg_bool(args, 2, true),
            };
            let response: proto::BlockContactResponse =
                unary("/conduit.v1.ConduitService/BlockContact", request).await?;
            message_to_json("conduit.v1.BlockContactResponse", &response)
        }
        "conduit:updateOwnProfile" => {
            let request = proto::UpdateOwnProfileRequest {
                account_id: arg_string(args, 0),
                display_name: arg_string(args, 1),
                bio: arg_string(args, 2),
                avatar_path: arg_string(args, 3),
                set_display_name: arg_bool(args, 4, false),
                set_bio: arg_bool(args, 5, false),
                set_avatar: false,
            };
            let response: proto::UpdateOwnProfileResponse =
                unary("/conduit.v1.ConduitService/UpdateOwnProfile", request).await?;
            message_to_json("conduit.v1.UpdateOwnProfileResponse", &response)
        }
        "conduit:submitAuthStep" => {
            let request = proto::SubmitAuthStepRequest {
                account_id: arg_string(args, 0),
                step_id: arg_string(args, 1),
                value: arg_string(args, 2),
            };
            let response: proto::SubmitAuthStepResponse =
                unary("/conduit.v1.ConduitService/SubmitAuthStep", request).await?;
            message_to_json("conduit.v1.SubmitAuthStepResponse", &response)
        }
        "conduit:listStatuses" => {
            let request = proto::ListStatusesRequest {
                account_id: arg_string(args, 0),
            };
            let response: proto::ListStatusesResponse =
                unary("/conduit.v1.ConduitService/ListStatuses", request).await?;
            message_to_json("conduit.v1.ListStatusesResponse", &response)
        }
        "conduit:sendEventRsvp" => {
            let request = proto::SendEventRsvpRequest {
                conversation_id: arg_string(args, 0),
                message_id: arg_string(args, 1),
                response: arg_string(args, 2),
            };
            let response: proto::SendEventRsvpResponse =
                unary("/conduit.v1.ConduitService/SendEventRsvp", request).await?;
            message_to_json("conduit.v1.SendEventRsvpResponse", &response)
        }
        "conduit:listFavoriteStickers" => {
            let request = proto::ListFavoriteStickersRequest {
                query: arg_string(args, 0),
            };
            match unary::<_, proto::ListFavoriteStickersResponse>(
                "/conduit.v1.ConduitService/ListFavoriteStickers",
                request,
            )
            .await
            {
                Ok(response) => {
                    message_list_to_json("conduit.v1.FavoriteSticker", &response.stickers)
                }
                Err(err) => fallback_empty_list("listFavoriteStickers", &err),
            }
        }
        "conduit:saveFavoriteSticker" => {
            let request = proto::SaveFavoriteStickerRequest {
                source_path: arg_string(args, 0),
                name: arg_string(args, 1),
                tags: arg_string(args, 2),
                mime_type: arg_string(args, 3),
                is_animated: arg_bool(args, 4, false),
            };
            let response: proto::SaveFavoriteStickerResponse = unary(
                "/conduit.v1.ConduitService/SaveFavoriteSticker",
                request,
            )
            .await
            .map_err(|err| logged_error("saveFavoriteSticker", &err))?;
            optional_message_to_json("conduit.v1.FavoriteSticker", &response.sticker)
        }
        "conduit:deleteFavoriteSticker" => {
            let request = proto::DeleteFavoriteStickerRequest {
                id: arg_string(args, 0),
            };
            let response: proto::DeleteFavoriteStickerResponse = unary(
                "/conduit.v1.ConduitService/DeleteFavoriteSticker",
                request,
            )
            .await
            .map_err(|err| logged_error("deleteFavoriteSticker", &err))?;
            message_to_json("conduit.v1.DeleteFavoriteStickerResponse", &response)
        }
        "conduit:recordFavoriteStickerUse" => {
            let request = proto::RecordFavoriteStickerUseRequest {
                id: arg_string(args, 0),
            };
            let response: proto::RecordFavoriteStickerUseResponse = unary(
                "/conduit.v1.ConduitService/RecordFavoriteStickerUse",
                request,
            )
            .await
            .map_err(|err| logged_error("recordFavoriteStickerUse", &err))?;
            optional_message_to_json("conduit.v1.FavoriteSticker", &response.sticker)
        }
        other => Err(crate::dispatcher::unimplemented_message(other)),
    }
}

/// Despacha un canal gRPC del contrato (`conduit:*` con dueño `t4-io`).
pub fn dispatch(app: &AppHandle, channel: &str, args: &Value) -> Result<Value, String> {
    let app_version = app.package_info().version.to_string();
    let channel_owned = channel.to_string();
    let args = args.clone();
    let result = run_blocking(async move { call_channel(&channel_owned, &args, &app_version).await });
    if let Ok(ref value) = result {
        if channel_returns_attachments(channel) {
            grant_attachments_from_value(app, value);
        }
    }
    result
}

/// Helper bloqueante de `conduit:saveAttachmentAs` (T4c): corre el mismo canal
/// gRPC del contrato (`conduit:downloadAttachment`) desde el dispatcher.
pub fn download_attachment_blocking(attachment_id: &str, wait: bool) -> Result<Value, String> {
    let args = json!([attachment_id, wait]);
    run_blocking(async move {
        call_channel("conduit:downloadAttachment", &args, "").await
    })
}

/// `rpcClient.getSettings()` de `gui/save-attachment.js:22`: a diferencia del
/// canal `conduit:getSettings` (que cae a `{}`), acá el error se propaga para
/// que `saveAttachmentAs` responda `{ error }` como el shell Electron.
pub fn get_settings_blocking() -> Result<Value, String> {
    run_blocking(async {
        match unary::<_, proto::GetSettingsResponse>(
            "/conduit.v1.ConduitService/GetSettings",
            proto::GetSettingsRequest {},
        )
        .await
        {
            Ok(response) => match response.settings {
                Some(settings) => message_to_json("conduit.v1.AppSettings", &settings),
                None => Ok(json!({})),
            },
            Err(err) => Err(logged_error("getSettings", &err)),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_endpoint_matches_the_js_client_address() {
        assert_eq!(default_endpoint(), "http://127.0.0.1:50051");
        assert_eq!(endpoint_for("127.0.0.1", 50051), "http://127.0.0.1:50051");
        assert_eq!(endpoint_for("localhost", 6000), "http://localhost:6000");
        assert_eq!(endpoint_for("::1", 50051), "http://[::1]:50051");
        assert_eq!(endpoint_for("[::1]", 50051), "http://[::1]:50051");
    }

    #[test]
    fn grpc_status_messages_keep_the_grpc_js_format() {
        assert_eq!(
            grpc_status_message(Code::Unavailable, "connect ECONNREFUSED 127.0.0.1:50051"),
            "14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051"
        );
        assert_eq!(
            grpc_status_message(Code::NotFound, "conversation not found"),
            "5 NOT_FOUND: conversation not found"
        );
        assert_eq!(grpc_status_message(Code::Cancelled, ""), "1 CANCELLED: ");
        assert_eq!(grpc_code_number(Code::Unauthenticated), 16);
        assert_eq!(grpc_code_name(Code::Unavailable), "UNAVAILABLE");
        assert_eq!(grpc_code_name(Code::InvalidArgument), "INVALID_ARGUMENT");
    }

    #[test]
    fn get_status_errors_keep_the_exact_js_messages() {
        assert_eq!(RPC_NOT_INITIALIZED_MESSAGE, "RPC client not initialized");
        assert_eq!(
            get_status_not_initialized(),
            json!({"error": "Cliente RPC no inicializado", "healthy": false})
        );
        assert_eq!(
            get_status_failure("14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051"),
            json!({
                "error": "14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051",
                "healthy": false,
            })
        );
    }

    #[test]
    fn event_envelope_maps_to_the_proto_loader_json_shape() {
        let envelope = proto::EventEnvelope {
            r#type: "channel.status".to_string(),
            timestamp_unix: 1_730_000_000,
            payload: Some(proto::event_envelope::Payload::ChannelStatusUpdate(
                "telegram:connected".to_string(),
            )),
        };
        assert_eq!(
            envelope_to_json(&envelope).unwrap(),
            json!({
                "type": "channel.status",
                "timestamp_unix": "1730000000",
                "channel_status_update": "telegram:connected",
            })
        );
    }

    #[test]
    fn event_message_status_update_keeps_defaults_and_string_64bit_fields() {
        let envelope = proto::EventEnvelope {
            r#type: "message.status".to_string(),
            timestamp_unix: 0,
            payload: Some(proto::event_envelope::Payload::MessageStatusUpdated(
                proto::MessageStatusEvent {
                    message_id: "m1".to_string(),
                    conversation_id: "c1".to_string(),
                    status: "delivered".to_string(),
                    remote_message_id: String::new(),
                    error: String::new(),
                },
            )),
        };
        let value = envelope_to_json(&envelope).unwrap();
        assert_eq!(
            value["message_status_updated"],
            json!({
                "message_id": "m1",
                "conversation_id": "c1",
                "status": "delivered",
                "remote_message_id": "",
                "error": "",
            })
        );
        assert_eq!(value["timestamp_unix"], json!("0"));
        assert!(
            value.get("message_received").is_none(),
            "unset oneof members must be absent: {}",
            value
        );
        assert!(value.get("message_sent").is_none());
    }

    #[test]
    fn event_payload_maps_enums_as_names_and_nested_messages() {
        let envelope = proto::EventEnvelope {
            r#type: "contact.updated".to_string(),
            timestamp_unix: 42,
            payload: Some(proto::event_envelope::Payload::ContactUpdated(
                proto::ContactUpdatedEvent {
                    contact: Some(proto::ProtoContact {
                        id: "ct1".to_string(),
                        display_name: "Ana".to_string(),
                        channels: vec![proto::ProtoChannel {
                            id: "ch1".to_string(),
                            provider: proto::Provider::Telegram as i32,
                            ..Default::default()
                        }],
                        ..Default::default()
                    }),
                },
            )),
        };
        let value = envelope_to_json(&envelope).unwrap();
        let contact = &value["contact_updated"]["contact"];
        assert_eq!(contact["display_name"], json!("Ana"));
        assert_eq!(
            contact["channels"][0]["provider"],
            json!("PROVIDER_TELEGRAM")
        );
        assert_eq!(contact["channels"][0]["is_preferred"], json!(false));
        assert_eq!(contact["channels"][0]["account_id"], json!(""));
        assert_eq!(contact["name_locked"], json!(false));
        assert_eq!(contact["email"], json!(""));
    }

    #[test]
    fn reconnect_schedule_is_bounded_and_never_zero() {
        assert_eq!(RECONNECT_DELAYS_MS, [500, 1000, 2000, 4000, 5000]);
        assert_eq!(reconnect_delay_ms(0), 500);
        assert_eq!(reconnect_delay_ms(1), 1000);
        assert_eq!(reconnect_delay_ms(2), 2000);
        assert_eq!(reconnect_delay_ms(3), 4000);
        assert_eq!(reconnect_delay_ms(4), 5000);
        assert_eq!(reconnect_delay_ms(5), 5000);
        assert_eq!(reconnect_delay_ms(usize::MAX), 5000);
        assert!(RECONNECT_DELAYS_MS.iter().all(|ms| *ms > 0));

        let mut schedule = ReconnectSchedule::new();
        assert_eq!(schedule.next_delay(), Duration::from_millis(500));
        assert_eq!(schedule.next_delay(), Duration::from_millis(1000));
        assert_eq!(schedule.next_delay(), Duration::from_millis(2000));
        assert_eq!(schedule.next_delay(), Duration::from_millis(4000));
        assert_eq!(schedule.next_delay(), Duration::from_millis(5000));
        assert_eq!(schedule.next_delay(), Duration::from_millis(5000));
        schedule.reset();
        assert_eq!(schedule.next_delay(), Duration::from_millis(500));
    }

    #[test]
    fn cancelled_streams_do_not_reconnect() {
        assert!(!should_reconnect(Code::Cancelled));
        assert!(should_reconnect(Code::Unavailable));
        assert!(should_reconnect(Code::Unknown));
        assert!(should_reconnect(Code::DeadlineExceeded));
    }

    #[test]
    fn list_conversations_and_messages_args_match_the_js_defaults() {
        assert_eq!(list_conversations_args(&json!([])), (50, 0));
        assert_eq!(list_conversations_args(&json!([null, null])), (50, 0));
        assert_eq!(list_conversations_args(&json!([10, 5])), (10, 5));
        assert_eq!(list_conversations_args(&json!(["20", "30"])), (20, 30));
        assert_eq!(
            get_messages_args(&json!(["c1"])),
            ("c1".to_string(), 50, String::new())
        );
        assert_eq!(
            get_messages_args(&json!(["c1", 25, "m9"])),
            ("c1".to_string(), 25, "m9".to_string())
        );
        assert_eq!(
            get_messages_args(&json!([null, null, null])),
            (String::new(), 50, String::new())
        );
    }

    #[test]
    fn outgoing_attachments_use_the_same_field_fallbacks_as_the_js_client() {
        let attachments = outgoing_attachments_from_json(&json!([
            {"path": "/a.png", "name": "a.png", "mime": "image/png", "size": 12},
            {"file_path": "/b.pdf", "file_name": "b.pdf", "mime_type": "application/pdf", "file_size": "42"},
            {"size": 0, "file_size": 99},
            {"file_path": "/c.bin"},
        ]));
        assert_eq!(attachments.len(), 4);
        assert_eq!(attachments[0].file_path, "/a.png");
        assert_eq!(attachments[0].file_name, "a.png");
        assert_eq!(attachments[0].mime_type, "image/png");
        assert_eq!(attachments[0].file_size, 12);
        assert_eq!(attachments[1].file_path, "/b.pdf");
        assert_eq!(attachments[1].file_name, "b.pdf");
        assert_eq!(attachments[1].file_size, 42);
        assert_eq!(attachments[2].file_size, 0);
        assert_eq!(attachments[3].file_path, "/c.bin");
        assert_eq!(attachments[3].file_name, "");
        assert_eq!(attachments[3].mime_type, "");
        assert_eq!(attachments[3].file_size, 0);
        assert!(outgoing_attachments_from_json(&json!(null)).is_empty());
        assert!(outgoing_attachments_from_json(&json!([])).is_empty());
    }

    #[test]
    fn provider_arg_accepts_enum_names_and_numbers() {
        assert_eq!(provider_from_arg(&json!("PROVIDER_TELEGRAM")), 2);
        assert_eq!(provider_from_arg(&json!("PROVIDER_WHATSAPP")), 1);
        assert_eq!(provider_from_arg(&json!("PROVIDER_DISCORD")), 3);
        assert_eq!(provider_from_arg(&json!("PROVIDER_SLACK")), 4);
        assert_eq!(provider_from_arg(&json!("PROVIDER_GMAIL")), 5);
        assert_eq!(provider_from_arg(&json!("PROVIDER_UNSPECIFIED")), 0);
        assert_eq!(provider_from_arg(&json!(3)), 3);
        assert_eq!(provider_from_arg(&json!("2")), 2);
        assert_eq!(provider_from_arg(&json!("telegram")), 2);
        assert_eq!(provider_from_arg(&json!("no-existe")), 0);
        assert_eq!(provider_from_arg(&json!(null)), 0);
    }

    #[test]
    fn settings_json_round_trips_through_the_descriptor_pool() {
        let json_settings = json!({
            "language": "es",
            "theme": "dark",
            "notifications_enabled": true,
            "message_font_size": 16,
            "spellcheck_language": "es-ES",
            "unknown_extra_field": "ignorado",
        });
        let settings: proto::AppSettings =
            json_to_message("conduit.v1.AppSettings", &json_settings).unwrap();
        assert_eq!(settings.language, "es");
        assert!(settings.notifications_enabled);
        assert_eq!(settings.message_font_size, 16);
        assert_eq!(settings.spellcheck_language, "es-ES");
        let out = message_to_json("conduit.v1.AppSettings", &settings).unwrap();
        assert_eq!(out["language"], json!("es"));
        assert_eq!(out["notifications_enabled"], json!(true));
        assert_eq!(out["auto_download_media"], json!(false));
        assert_eq!(out["download_directory"], json!(""));
    }

    #[test]
    fn credentials_json_maps_the_values_map() {
        let credentials: proto::ProviderCredentials = json_to_message(
            "conduit.v1.ProviderCredentials",
            &json!({"values": {"api_id": "123", "api_hash": "abc"}}),
        )
        .unwrap();
        assert_eq!(
            credentials.values.get("api_id").map(String::as_str),
            Some("123")
        );
        assert_eq!(
            credentials.values.get("api_hash").map(String::as_str),
            Some("abc")
        );
        assert_eq!(credentials.api_id, "");
    }

    #[test]
    fn responses_serialize_like_proto_loader() {
        let message = proto::ProtoMessage {
            id: "m1".to_string(),
            sent_at_unix: 99,
            ..Default::default()
        };
        let value = message_to_json("conduit.v1.ProtoMessage", &message).unwrap();
        assert_eq!(value["id"], json!("m1"));
        assert_eq!(value["sent_at_unix"], json!("99"));
        assert_eq!(value["attachments"], json!([]));
        assert_eq!(value["reactions"], json!([]));
        assert_eq!(value["is_pinned"], json!(false));
        assert_eq!(value["body"], json!(""));
    }

    #[test]
    fn unknown_message_names_are_reported() {
        let err =
            message_to_json("conduit.v1.NoExiste", &proto::ProtoMessage::default()).unwrap_err();
        assert!(err.contains("NoExiste"), "err={}", err);
    }

    #[test]
    fn qr_data_url_is_an_svg_data_url() {
        let url = qr_data_url("otpauth://totp/Conduit?secret=ABC").expect("qr");
        assert!(url.starts_with("data:image/svg+xml;base64,"), "url={}", url);
        let payload = url.trim_start_matches("data:image/svg+xml;base64,");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload)
            .unwrap();
        let svg = String::from_utf8(decoded).unwrap();
        assert!(svg.contains("<svg"), "svg={}", svg);
    }

    #[test]
    fn account_qr_data_url_is_added_only_when_missing() {
        let mut account = json!({"id": "a1", "qr_code": "2@abc"});
        with_qr_data_url(&mut account);
        assert!(account["qr_data_url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
        // Mismo criterio que `gui/main.js:386`: se regenera si `qr_code` no es ya
        // un data URL, aunque el objeto traiga un `qr_data_url` previo.
        let mut regenerated = json!({
            "id": "a2",
            "qr_code": "2@abc",
            "qr_data_url": "data:image/png;base64,AAA",
        });
        with_qr_data_url(&mut regenerated);
        assert!(regenerated["qr_data_url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
        // `qr_code` que ya es data URL: no se toca (main.js:386).
        let mut data_url = json!({
            "id": "a3",
            "qr_code": "data:image/png;base64,AAA",
        });
        with_qr_data_url(&mut data_url);
        assert!(data_url.get("qr_data_url").is_none());
        let mut none = json!({"id": "a4", "qr_code": ""});
        with_qr_data_url(&mut none);
        assert!(none.get("qr_data_url").is_none());
    }

    #[test]
    fn grant_attachment_paths_in_value_grants_regular_files_and_skips_missing_or_symlinks() {
        let dir = crate::test_support::TempDir::new("conduit-grpc-grant-");
        let real_file = dir.path().join("song.flac");
        std::fs::write(&real_file, b"fLaC1234").unwrap();
        let nested_file = dir.path().join("nested.png");
        std::fs::write(&nested_file, b"png").unwrap();
        let missing = dir.path().join("missing.flac");

        let grants = crate::local_media::MediaGrantState::default();
        let payload = json!({
            "message_received": {
                "message": {
                    "attachments": [
                        { "local_path": real_file.to_string_lossy() },
                        { "local_path": missing.to_string_lossy() },
                        { "local_path": "" }
                    ]
                }
            },
            "messages": [
                {
                    "attachments": [
                        { "local_path": nested_file.to_string_lossy() }
                    ]
                }
            ]
        });

        #[cfg(unix)]
        let link = {
            let link_path = dir.path().join("link.flac");
            std::os::unix::fs::symlink(&real_file, &link_path).unwrap();
            grant_attachment_paths_in_value(
                &grants,
                &json!({ "local_path": link_path.to_string_lossy() }),
            );
            link_path
        };

        grant_attachment_paths_in_value(&grants, &payload);
        let snap = grants.snapshot();
        assert!(snap.allows(&std::fs::canonicalize(&real_file).unwrap()));
        assert!(snap.allows(&std::fs::canonicalize(&nested_file).unwrap()));
        assert!(!snap.allows(&missing));
        #[cfg(unix)]
        assert!(!snap.allows(&link));
    }
}
