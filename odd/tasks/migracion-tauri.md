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
El renderer sigue llamando `window.conduitAPI.<método>(...)`: 127 call sites, y hoy `gui/src/` no importa Electron en ningún lado. El contrato real de `gui/preload.js` son 61 métodos sobre 60 canales IPC (el conteo previo de 117 salió de un grep de `ipcMain`/`ipcRenderer` que cuenta ambos lados y repeticiones; corregido en L5). El shell Tauri reexpone el mismo objeto con un dispatcher genérico, en lugar de un comando Rust por canal.

## Tasks

- T1 | S1, S2 | gentle-ai-explore (read-only) | hecho 2026-12-16 | Auditoría de paridad de webview + inventario del contrato `window.conduitAPI`. Veredicto y matriz en L4; spot check del padre confirmado en `gui/src/app.js:5028`, `gui/main.js:115-119`, `gui/src/app.js:5776`.
- T2 | S1, S3, S4 | gentle-ai-worker | hecho 2026-12-16 · commit `f07beb5` | Toolchain Rust/Tauri vía `nix shell` + scaffold `gui/src-tauri/` que abre ventana, carga `gui/src/index.html` y expone `window.conduitAPI` con dispatcher genérico, sin tocar Electron. Review nativa `review-c457e1f9fe3f705c` aprobada; evidencia en L5.
- T2b | S2, S5 | gentle-ai-worker | hecho 2026-12-16 · commit `9b6b46d` · review `review-911a77575446d3e7` aprobada | Smoke test de captura en WebKitGTK/NixOS antes de retirar Electron: permiso de micrófono desde Rust (`enable-media-stream` + `on_permission_request`), handler de `local-media://` y harness que abre la ventana Tauri, graba con `MediaRecorder` y escribe el resultado (MIME elegido, tamaño del blob) a un archivo. Evidencia en L7.
- T3 | S1, S5 | gentle-ai-worker | pendiente | Port del ciclo de vida del daemon: `daemon-manager.js` (222 líneas) → sidecar Rust, con los mismos timeouts, reintentos y mensajes.
- T4 | S1, S5 | gentle-ai-worker | pendiente | Port de `conduit-client.js` (496), `save-attachment.js` (40) y `updater-guard.js` (73) a plugins Tauri (http/fs/dialog/updater). Incluye verificar que `local-media://` no rompa paths con mayúsculas (WebKit/GUri puede normalizar el host a minúsculas).
- T5 | S1, S4 | gentle-ai-worker | pendiente | Empaquetado y retiro de Electron: flake + `binaries.nix` + release de GH Actions a Tauri, y borrado del shell Electron al cerrar la paridad.

## Log

- L1 — 2026-12-16 — Pedido del usuario, textual: «podemos migrar todo el desarrollo de electron a tauri la aplicacion de escritorio»
- L2 — 2026-12-16 — Decisión del usuario, textual: «Arrancar la migración ya» sobre la opción «Spike rápido + escritura del plan + primer slice (shell Tauri conviviendo con Electron) en una misma tanda.»
- L3 — 2026-12-16 — Exploración previa (read-only): `gui/` = shell Node (main.js 938, preload.js 93, conduit-client.js 496, daemon-manager.js 222, updater-guard.js 73, save-attachment.js 40) + renderer `src/app.js` 6.786 líneas sin imports de electron; 117 canales IPC; 127 call sites `window.conduitAPI`; 52 ocurrencias de APIs webview-sensibles en `gui/src`; 33 tests node en `npm test`. `cargo`/`rustc` no están en PATH; `nix` 2.35.6 sí. Rama `feat/migracion-tauri` creada desde `main`.
- L4 — 2026-12-16 — T1 (explore, read-only), veredicto: la migración sigue y no hay bloqueantes. WebKitGTK: `getUserMedia`/`MediaRecorder` exige `enable-media-stream` y responder el permiso desde Rust (no hay plugin Tauri oficial, ~100-150 LOC propios; Tauri issue 12547); WebM recién en WebKitGTK 2.48 con GStreamer ≥1.24.9 y el renderer ya prueba `isTypeSupported` con fallback `audio/ogg;codecs=opus` (`app.js:5028-5042`). Códecs H.264/AAC/mp4 dependen de GStreamer (`gst-libav` + good/bad/ugly) y se resuelven en el empaquetado (T5). Notificaciones, diálogo, fs, opener y clipboard los cubren plugins oficiales de Tauri; `flashFrame` no tiene equivalente directo. `local-media://` (`app.js:5776`) pasa a asset protocol; 2 `window.open` (`app.js:1769,1788`) a `plugin-opener`; drag&drop requiere `onDragDropEvent` o `dragDropEnabled:false` (~50-80 LOC); frameless no aplica (`main.js:103` `frame: true`); `localStorage` tiene una sola clave (`conduit_active_conversation_id`). Incertidumbres a validar en T2b: MIME real de `MediaRecorder` en el WebKitGTK de NixOS, pegado de archivos por `paste` y `dragDropEnabled:false` en los tres motores.
- L5 — 2026-12-16 — T2 hecho y commiteado: `f07beb5` (1.322 líneas autoradas, `Cargo.lock` excluido; supera la heurística de ~400 por el mapa de canales de 309 líneas, el test de contrato de 307, el shim de 202 y el README de 142 → límite de slice registrado; delivery strategy `ask-on-risk`, se aplica solo al publicar). Checks observados: `cd gui && npm test` 34/34 ALL_CHECKS_PASSED; `nix-shell gui/src-tauri/shell.nix --run 'cargo check --manifest-path gui/src-tauri/Cargo.toml'` exit 0; `cargo test` 4/4 ok (2m12s). RDD: assess tier medio/nativo alto (`process_boundary` en `gui/src-tauri/src/main.rs`), `reviewDue: high_risk`; revisión nativa `review-c457e1f9fe3f705c` aprobada y acknowledgeada (autoridad quemada; la entrega sigue la política ordinaria del repo). Hallazgos no bloqueantes R2-1, R2-2, R3-001 y R3-002 quedan como trabajo posterior: R2-2 corregido acá (60 canales/61 métodos, no 117). `cargo run`/ventana abierta NO se exercitó en esta tanda.
- L6 — 2026-12-16 — Decisión del usuario, textual: «T2b — probar el webview de verdad» sobre «Hook de permisos de micrófono en Rust (enable-media-stream + on_permission_request), handler de local-media:// y un harness mínimo para abrir la ventana Tauri y grabar con MediaRecorder en tu WebKitGTK; vos cerrás el smoke test y yo registro el veredicto.»
- L7 — 2026-12-16 — T2b hecho: `permissions.rs` (política pura: sólo `PermissionKind::Microphone` y sólo para el origen propio `tauri://localhost`/`http(s)://tauri.localhost`), `local_media.rs` (mapeo URL→path con rechazo de percent-encoding inválido, UTF-8 inválido, path no absoluto y traversal), `smoke.rs` (modo smoke, path de salida, escritor del reporte), `gui/src/smoke-tauri.html` (harness que no persiste audio: sólo suma `chunk.size`) y `smoke_report` como comando Rust. Primer intento real: `GStreamer element uritranscodebin not found` → `MediaRecorder is unsupported on this platform`; se agregaron los plugins de GStreamer al `shell.nix` y el rerun observó `/tmp/conduit-smoke.json` = `{"ok":true,"chosenMime":"audio/webm;codecs=opus","bytes":46898,"supportedMimes":["audio/webm;codecs=opus","audio/webm","audio/ogg;codecs=opus","audio/ogg"]}`. Checks del padre: `npm test` 35/35 ALL_CHECKS_PASSED (31s); `cargo test` 18/18 ok (3s). Sin cambios en el shim (S5 intacto).
- L8 — 2026-12-16 — RDD sobre `9b6b46d`: assess medio/nativo alto (`process_boundary` en `gui/src-tauri/src/main.rs`), `reviewDue: high_risk`; revisión nativa `review-911a77575446d3e7` aprobada y acknowledgeada. Hallazgos no bloqueantes como trabajo posterior: R1-001 (`local-media://` sirve cualquier path absoluto sin allowlist de directorios, verificación de archivo regular ni cota de tamaño), R1-002 (el default de `CONDUIT_SMOKE_OUT` en `/tmp` sigue symlinks al escribir), R1-003 (el permiso de micrófono se decide por `webview.url()` del top-level, así que un iframe de terceros —el renderer embebe YouTube/TikTok/Instagram— heredaría el permiso), R3-001 (`handle_request`/`local_media_response` sin unit tests del round-trip HTTP), R3-002 (MIME vacío si ningún candidato es soportado y timer de `smoke-tauri.html` sin clear), R4-001 (sin `Range`/streaming: `std::fs::read` completo por request).
