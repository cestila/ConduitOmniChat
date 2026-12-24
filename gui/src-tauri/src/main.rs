#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod dispatcher;
mod grpc;
mod io;
mod link_preview;
mod local_media;
mod local_media_server;
mod notifications;
mod opener;
mod parity;
mod permissions;
mod save_attachment;
mod smoke;
mod tray;
mod updater;

#[cfg(test)]
mod test_support;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Comando genérico único del contrato `window.conduitAPI`: todos los canales
/// entran por acá con su nombre y sus argumentos posicionales. Corre en el pool
/// de bloqueo porque los canales `t3-daemon` esperan al puerto del daemon y los
/// `t4-io` gRPC bloquean al hilo esperando la respuesta (`grpc::run_blocking`).
#[tauri::command]
async fn conduit(window: WebviewWindow, channel: String, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || dispatcher::dispatch(&window, &channel, &args))
        .await
        .map_err(|err| err.to_string())?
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

/// Reporte del harness de paridad (T5c): escribe solo metadata al
/// `CONDUIT_PARITY_OUT` (default `/tmp/conduit-parity.json`) y cierra la app.
#[tauri::command]
fn parity_report(app: AppHandle, report: Value) -> Result<(), String> {
    if !parity::parity_mode() {
        return Err("parity_mode_disabled".to_string());
    }
    parity::write_report(&report)?;
    app.exit(0);
    Ok(())
}

fn main() {
    // Fase 3: aplica hardware_acceleration/minimize_to_tray persistidos antes de
    // crear el webview (WebKitGTK lee el env al construirlo).
    tray::apply_startup_env();
    let start_minimized = tray::startup_start_minimized();
    let args: Vec<String> = std::env::args().collect();
    let smoke_mode = smoke::is_smoke_requested(
        args.clone(),
        std::env::var("CONDUIT_SMOKE").ok().as_deref(),
    );
    smoke::set_smoke_mode(smoke_mode);
    // `--smoke` manda si se piden los dos: smoke no arranca el daemon.
    let parity_mode = !smoke_mode
        && parity::is_parity_requested(
            args,
            std::env::var("CONDUIT_PARITY").ok().as_deref(),
        );
    parity::set_parity_mode(parity_mode);

    tauri::Builder::default()
        // Diálogo nativo para `conduit:pickFiles`/`conduit:saveAttachmentAs` (T4/T4c),
        // opener para `openPath`/`openExternal` y notificaciones nativas (T4c).
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        // T5: backend firmado del updater (pubkey/endpoints en tauri.conf.json;
        // la clave privada de firma sólo existe en el entorno de CI).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("local-media", |ctx, request| {
            // Allowlist por defecto + paths autorizados por el usuario en
            // `conduit:pickFiles` (T4, gap (b)).
            let grants = ctx
                .app_handle()
                .try_state::<local_media::MediaGrantState>()
                .map(|state| state.snapshot())
                .unwrap_or_default();
            local_media::handle_request_with_grants(&request, grants)
        })
        .invoke_handler(tauri::generate_handler![conduit, smoke_report, parity_report])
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

            if parity_mode {
                config.url = WebviewUrl::App("parity-smoke.html".into());
            } else if smoke_mode {
                config.url = WebviewUrl::App("smoke-tauri.html".into());
            }

            app.manage(local_media::MediaGrantState::default());
            let media_server = local_media_server::start(
                app.state::<local_media::MediaGrantState>().inner().clone(),
            );
            let init_script = dispatcher::initialization_script_with_media_base(
                media_server.as_ref().map(|server| server.base_url()),
            );

            let window = WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_permission_request(|webview, kind| {
                    let origin = webview
                        .url()
                        .map(|url| permissions::origin_from_url(&url))
                        .unwrap_or_default();
                    permissions::permission_response_for(&origin, kind)
                })
                .initialization_script(init_script)
                // R1-003: el handler de permisos no distingue frames (solo ve la
                // URL top-level); esta guardia se inyecta en todos los frames y
                // rechaza la captura fuera del frame principal.
                .initialization_script_for_all_frames(permissions::SUBFRAME_MEDIA_GUARD_SCRIPT)
                .build()?;

            // Fase 3: bandeja del sistema y arranque minimizado.
            let _ = tray::setup(app.handle());
            if start_minimized {
                let _ = window.hide();
            }

            // Mismo `mainWindow.on('focus', () => flashFrame(false))` de
            // `gui/main.js:129-133`: al recuperar foco se cancela la atención.
            // Con `minimize_to_tray` activo, cerrar oculta la ventana a la bandeja.
            let focus_window = window.clone();
            let hide_window = window.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::Focused(true) => {
                    let _ = focus_window.request_user_attention(None);
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if tray::minimize_to_tray_enabled() {
                        api.prevent_close();
                        let _ = hide_window.hide();
                    }
                }
                _ => {}
            });

            // Ciclo de vida del daemon (T3): mismo arranque que `gui/main.js:870-891`.
            let handle = app.handle().clone();
            let exit_handle = handle.clone();
            let manager = std::sync::Arc::new(daemon::DaemonManager::with_on_exit(
                daemon::DaemonConfig::for_app(&handle),
                Some(std::sync::Arc::new(move |outcome| {
                    if outcome.notifies_renderer() {
                        // Mismo evento que `mainWindow.webContents.send('conduit:daemon-exit', ...)`.
                        let payload = serde_json::json!({
                            "code": outcome.code,
                            "signal": outcome.signal,
                        });
                        let _ = exit_handle.emit("conduit:daemon-exit", payload);
                        // T4b: el daemon se cayó, se reabre el stream de eventos
                        // con el backoff del cliente gRPC.
                        grpc::handle_daemon_exit(&exit_handle);
                    }
                })),
            ));
            app.manage(daemon::DaemonState(manager.clone()));
            app.manage(grpc::EventStreamState::default());
            // T4c: cache de `conduit:fetchLinkPreview` y mapa id→conversación
            // para el click de `conduit:showNotification`.
            app.manage(link_preview::LinkPreviewState::default());
            app.manage(notifications::NotificationTargets::default());
            app.manage(updater::UpdaterState::default());
            notifications::register_notification_actions(app.handle());
            if !smoke_mode {
                // Mismo chequeo en segundo plano a los 5 s que `gui/main.js:892-903`.
                // En parity-smoke se omite para no hacer llamadas de red durante la
                // verificación; el daemon y el stream gRPC arrancan igual que siempre.
                if !parity_mode {
                    updater::schedule_background_check(app.handle().clone());
                }

                let stream_handle = app.handle().clone();
                std::thread::spawn(move || {
                    match manager.start() {
                        Ok(result) => {
                            if let Some(pid) = result.get("pid").and_then(Value::as_u64) {
                                println!("{}", daemon::startup_spawned_log(pid as u32));
                            } else {
                                let port = result
                                    .get("port")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(daemon::DEFAULT_PORT as u64)
                                    as u16;
                                println!("{}", daemon::startup_external_log(port));
                            }
                        }
                        Err(err) => eprintln!("{}", daemon::startup_error_log(&err)),
                    }
                    // Mismo orden que `gui/main.js:888-889`: recién cuando el
                    // arranque del daemon terminó se abre el stream gRPC.
                    grpc::start_event_stream(&stream_handle);
                });
            }

            // WebKitGTK exige `enable-media-stream` para que getUserMedia
            // funcione; el permiso en sí lo decide on_permission_request.
            #[cfg(target_os = "linux")]
            window.with_webview(|webview| {
                use webkit2gtk::{SecurityManagerExt, SettingsExt, WebContextExt, WebViewExt};
                if let Some(settings) = webview.inner().settings() {
                    settings.set_enable_media_stream(true);
                }
                if let Some(context) = webview.inner().context() {
                    if let Some(security_manager) = context.security_manager() {
                        security_manager.register_uri_scheme_as_cors_enabled("local-media");
                    }
                }
            })?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Conduit Tauri shell")
        .run(|app_handle, event| {
            // Equivalente a `before-quit`/`window-all-closed` de `gui/main.js`:
            // si el shell es dueño del daemon, lo detiene al salir.
            if let RunEvent::Exit = event {
                // T4b: corta el stream de eventos y sus reintentos.
                grpc::stop_event_stream(app_handle);
                if let Some(state) = app_handle.try_state::<daemon::DaemonState>() {
                    state.0.stop();
                }
            }
        });
}
