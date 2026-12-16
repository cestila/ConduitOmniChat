# OmniChat — Migración de la app de escritorio de Electron a Tauri

Objetivo: reemplazar el shell de escritorio Electron (`gui/*.js`, ~1.850 líneas) por un shell Tauri v2, conservando el renderer `gui/src/app.js` y su contrato `window.conduitAPI`, sin tocar `core/`, `sdk/`, el daemon `conduitd` ni los plugins Go.
Branch: `feat/migracion-tauri`. Delivery strategy: `ask-on-risk`. Test runners: `cd gui && npm test` (33 archivos node) y, cuando exista el crate, `cargo check`/`cargo test` en `gui/src-tauri` (toolchain Rust vía `nix shell`; hoy no está en PATH).

## Specs

**S1 — Migrar todo el desarrollo de la app de escritorio de Electron a Tauri**
> "podemos migrar todo el desarrollo de electron a tauri la aplicacion de escritorio"

La app de escritorio (`gui/`) pasa a construirse con Tauri en lugar de Electron (`electron ^33.2.1`, `electron-builder`, `electron-updater`). El backend Go (`core/`, `sdk/`, `conduitd`, plugins) no se modifica.

**S2 — Spike rápido de paridad de webview antes de comprometer la migración**
> "Spike rápido + escritura del plan + primer slice (shell Tauri conviviendo con Electron) en una misma tanda."

Spike acotado: qué APIs de webview usa hoy el renderer (grabación `MediaRecorder`, reproducción de audio/video y códecs, notificaciones, portapapeles, diálogos y descargas de archivo, enlaces externos, `window.open`), y qué le falta a WebKitGTK / WKWebView / WebView2 para cada una. Cada capacidad se clasifica soportada / requiere polyfill / bloqueante, con la ruta donde el renderer la usa como evidencia. Sin veredicto, el slice siguiente se detiene.

**S3 — Plan escrito en este documento antes de tocar código**
> "escritura del plan"

Este archivo (`odd/tasks/migracion-tauri.md`) es el plan: specs, tareas por slice y orden de ejecución.

**S4 — El shell Tauri convive con Electron hasta la paridad**
> "shell Tauri conviviendo con Electron"

El shell Tauri se agrega en `gui/src-tauri/` sin romper el arranque Electron actual, `npm test`, `start.sh` ni los scripts `build:*`. Electron sigue siendo el shell por defecto hasta que el port tenga paridad verificada.

**S5 — El contrato del renderer se preserva (supuesto, no pedido explícitamente)**
El renderer sigue llamando `window.conduitAPI.<método>(...)`: 127 call sites, 117 canales IPC, y hoy `gui/src/` no importa Electron en ningún lado. El shell Tauri reexpone el mismo objeto con un dispatcher genérico, en lugar de un comando Rust por canal.

## Tasks

- T1 | S1, S2 | gentle-ai-explore (read-only) | hecho 2026-12-16 | Auditoría de paridad de webview + inventario del contrato `window.conduitAPI`. Veredicto y matriz en L4; spot check del padre confirmado en `gui/src/app.js:5028`, `gui/main.js:115-119`, `gui/src/app.js:5776`.
- T2 | S1, S3, S4 | gentle-ai-worker | pendiente | Toolchain Rust/Tauri vía `nix shell` + scaffold `gui/src-tauri/` que abre ventana, carga `gui/src/index.html` y expone `window.conduitAPI` con dispatcher genérico, sin tocar Electron.
- T2b | S2, S5 | gentle-ai-worker | pendiente | Smoke test de captura en WebKitGTK/NixOS antes de retirar Electron: permiso de micrófono desde Rust (`enable-media-stream` + `on_permission_request`) y `MediaRecorder` con el MIME que elija `isTypeSupported`.
- T3 | S1, S5 | gentle-ai-worker | pendiente | Port del ciclo de vida del daemon: `daemon-manager.js` (222 líneas) → sidecar Rust, con los mismos timeouts, reintentos y mensajes.
- T4 | S1, S5 | gentle-ai-worker | pendiente | Port de `conduit-client.js` (496), `save-attachment.js` (40) y `updater-guard.js` (73) a plugins Tauri (http/fs/dialog/updater).
- T5 | S1, S4 | gentle-ai-worker | pendiente | Empaquetado y retiro de Electron: flake + `binaries.nix` + release de GH Actions a Tauri, y borrado del shell Electron al cerrar la paridad.

## Log

- L1 — 2026-12-16 — Pedido del usuario, textual: «podemos migrar todo el desarrollo de electron a tauri la aplicacion de escritorio»
- L2 — 2026-12-16 — Decisión del usuario, textual: «Arrancar la migración ya» sobre la opción «Spike rápido + escritura del plan + primer slice (shell Tauri conviviendo con Electron) en una misma tanda.»
- L3 — 2026-12-16 — Exploración previa (read-only): `gui/` = shell Node (main.js 938, preload.js 93, conduit-client.js 496, daemon-manager.js 222, updater-guard.js 73, save-attachment.js 40) + renderer `src/app.js` 6.786 líneas sin imports de electron; 117 canales IPC; 127 call sites `window.conduitAPI`; 52 ocurrencias de APIs webview-sensibles en `gui/src`; 33 tests node en `npm test`. `cargo`/`rustc` no están en PATH; `nix` 2.35.6 sí. Rama `feat/migracion-tauri` creada desde `main`.
- L4 — 2026-12-16 — T1 (explore, read-only), veredicto: la migración sigue y no hay bloqueantes. WebKitGTK: `getUserMedia`/`MediaRecorder` exige `enable-media-stream` y responder el permiso desde Rust (no hay plugin Tauri oficial, ~100-150 LOC propios; Tauri issue 12547); WebM recién en WebKitGTK 2.48 con GStreamer ≥1.24.9 y el renderer ya prueba `isTypeSupported` con fallback `audio/ogg;codecs=opus` (`app.js:5028-5042`). Códecs H.264/AAC/mp4 dependen de GStreamer (`gst-libav` + good/bad/ugly) y se resuelven en el empaquetado (T5). Notificaciones, diálogo, fs, opener y clipboard los cubren plugins oficiales de Tauri; `flashFrame` no tiene equivalente directo. `local-media://` (`app.js:5776`) pasa a asset protocol; 2 `window.open` (`app.js:1769,1788`) a `plugin-opener`; drag&drop requiere `onDragDropEvent` o `dragDropEnabled:false` (~50-80 LOC); frameless no aplica (`main.js:103` `frame: true`); `localStorage` tiene una sola clave (`conduit_active_conversation_id`). Incertidumbres a validar en T2b: MIME real de `MediaRecorder` en el WebKitGTK de NixOS, pegado de archivos por `paste` y `dragDropEnabled:false` en los tres motores.
