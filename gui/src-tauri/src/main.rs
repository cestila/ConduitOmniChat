#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod dispatcher;

use serde_json::Value;
use tauri::{WebviewWindow, WebviewWindowBuilder};

/// Comando genérico único del contrato `window.conduitAPI`: todos los canales
/// entran por acá con su nombre y sus argumentos posicionales.
#[tauri::command]
fn conduit(window: WebviewWindow, channel: String, args: Value) -> Result<Value, String> {
    dispatcher::dispatch(&window, &channel, &args)
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![conduit])
        .setup(|app| {
            // La ventana se declara en tauri.conf.json con `create: false` para
            // poder construirla acá con el shim de window.conduitAPI inyectado
            // como initialization script (Tauri v2 no lo admite en config).
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .ok_or("tauri.conf.json must declare the \"main\" window")?;

            WebviewWindowBuilder::from_config(app.handle(), &config)?
                .initialization_script(dispatcher::initialization_script())
                .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Conduit Tauri shell");
}
