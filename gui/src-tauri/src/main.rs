#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod dispatcher;
mod local_media;
mod permissions;
mod smoke;

use serde_json::Value;
use tauri::{AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Comando genérico único del contrato `window.conduitAPI`: todos los canales
/// entran por acá con su nombre y sus argumentos posicionales.
#[tauri::command]
fn conduit(window: WebviewWindow, channel: String, args: Value) -> Result<Value, String> {
    dispatcher::dispatch(&window, &channel, &args)
}

/// Reporte del harness de smoke (T2b): escribe solo metadata a
/// `CONDUIT_SMOKE_OUT` (default `/tmp/conduit-smoke.json`) y cierra la app.
#[tauri::command]
fn smoke_report(
    app: AppHandle,
    ok: bool,
    chosen_mime: String,
    supported_mimes: Vec<String>,
    bytes: u64,
    error: Option<String>,
) -> Result<(), String> {
    if !smoke::smoke_mode() {
        return Err("smoke_mode_disabled".to_string());
    }
    let report = serde_json::json!({
        "ok": ok,
        "chosenMime": chosen_mime,
        "supportedMimes": supported_mimes,
        "bytes": bytes,
        "error": error,
    });
    smoke::write_report(&report)?;
    app.exit(0);
    Ok(())
}

fn main() {
    let smoke_mode = smoke::is_smoke_requested(
        std::env::args().collect(),
        std::env::var("CONDUIT_SMOKE").ok().as_deref(),
    );
    smoke::set_smoke_mode(smoke_mode);

    tauri::Builder::default()
        .register_uri_scheme_protocol("local-media", |_ctx, request| {
            local_media::handle_request(&request)
        })
        .invoke_handler(tauri::generate_handler![conduit, smoke_report])
        .setup(move |app| {
            // La ventana se declara en tauri.conf.json con `create: false` para
            // poder construirla acá con el shim de window.conduitAPI inyectado
            // como initialization script (Tauri v2 no lo admite en config).
            let mut config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .ok_or("tauri.conf.json must declare the \"main\" window")?;

            if smoke_mode {
                config.url = WebviewUrl::App("smoke-tauri.html".into());
            }

            let window = WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_permission_request(|webview, kind| {
                    let origin = webview
                        .url()
                        .map(|url| permissions::origin_from_url(&url))
                        .unwrap_or_default();
                    permissions::permission_response_for(&origin, kind)
                })
                .initialization_script(dispatcher::initialization_script())
                // R1-003: el handler de permisos no distingue frames (solo ve la
                // URL top-level); esta guardia se inyecta en todos los frames y
                // rechaza la captura fuera del frame principal.
                .initialization_script_for_all_frames(permissions::SUBFRAME_MEDIA_GUARD_SCRIPT)
                .build()?;

            // WebKitGTK exige `enable-media-stream` para que getUserMedia
            // funcione; el permiso en sí lo decide on_permission_request.
            #[cfg(target_os = "linux")]
            window.with_webview(|webview| {
                use webkit2gtk::{SettingsExt, WebViewExt};
                if let Some(settings) = webview.inner().settings() {
                    settings.set_enable_media_stream(true);
                }
            })?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Conduit Tauri shell");
}
