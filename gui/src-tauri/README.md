# Shell Tauri v2 de Conduit (`gui/src-tauri/`)

Esqueleto del shell de escritorio en Tauri v2 (tarea **T2** de
`odd/tasks/migracion-tauri.md`). **Electron sigue siendo el shell por defecto**:
este directorio convive con `gui/main.js`, `gui/preload.js`, `gui/start.sh` y los
scripts `build:*`, que no se tocan.

## Qué hace hoy (T2)

- Abre una ventana (`main`) con el tamaño de `gui/main.js` (1200×800, mínimo
  900×600) y carga el renderer actual **sin copiarlo ni modificarlo**
  (`build.frontendDist = "../src"` → `gui/src/index.html`).
- Reexpone `window.conduitAPI` con la misma forma que `gui/preload.js` (61
  métodos, 60 canales IPC).
- Expone **un solo comando Rust genérico**:

  ```rust
  #[tauri::command]
  fn conduit(window: WebviewWindow, channel: String, args: serde_json::Value)
      -> Result<serde_json::Value, String>
  ```

  El shim JS lo invoca como `invoke('conduit', { channel, args })`, donde `args`
  es un array JSON posicional rellenado con `null` hasta la aridad declarada del
  método (JSON no tiene `undefined`).
- El dispatcher (`src/dispatcher.rs`) está indexado por nombre de canal y lee el
  mapa versionado `shim/channels.json`:
  - `t2-window` (`window:minimize`, `window:maximize`, `window:close`): único
    caso implementado en T2, equivalente a `gui/main.js:623-634`
    (`maximize` alterna maximizar/restaurar).
  - `t3-daemon` (ciclo de vida del daemon) y `t4-io` (gRPC, fs, diálogo,
    updater) más cualquier canal desconocido: `Err("unimplemented_channel: <channel>")`.
  - Ningún canal inventa comportamiento en T2.

## Qué agrega T2b (smoke de micrófono en WebKitGTK)

- **Permiso de micrófono en Rust.** La ventana registra
  `WebviewWindowBuilder::on_permission_request` y decide con funciones puras
  (`src/permissions.rs`): `media_permission_allowed(origin)` acepta solo el
  origen propio de la app (`tauri://localhost`, `http://tauri.localhost`,
  `https://tauri.localhost`) y `permission_response_for(origin, kind)` concede
  únicamente `PermissionKind::Microphone`; todo lo demás (cámara, geolocalización,
  display capture, otros orígenes) se deniega. En Linux se activa
  `WebKitSettings::enable_media_stream` vía `with_webview` (`webkit2gtk`).
- **Protocolo `local-media://`.** Se registra con
  `Builder::register_uri_scheme_protocol("local-media", ...)` y replica el mismo
  esquema que Electron (`gui/main.js:856-865`): `local-media://<encodeURIComponent(path)>`
  → decode percent-encoding → path absoluto. `src/local_media.rs` rechaza
  esquema incorrecto, percent-encoding inválido, UTF-8 inválido, paths relativos,
  `..` (traversal) y bytes NUL; cualquier rechazo o archivo inexistente responde
  `404 FILE_NOT_FOUND`.
- **Harness de smoke.** `gui/src/smoke-tauri.html` corre solo al cargar: prueba
  `MediaRecorder.isTypeSupported` con la misma lista y orden que
  `gui/src/app.js` (`getSupportedAudioMimeType`), pide
  `navigator.mediaDevices.getUserMedia({ audio: true })`, graba ~2 s, detiene y
  llama al comando Rust `smoke_report` con
  `{ ok, chosenMime, supportedMimes, bytes, error }`. Rust escribe ese JSON en
  `CONDUIT_SMOKE_OUT` (default `/tmp/conduit-smoke.json`) y cierra la app. El
  harness nunca guarda ni envía los bytes de audio: solo suma `chunk.size`.

## Qué agrega T2c (endurecer T2b)

- **Allowlist de `local-media://` (R1-001).** `src/local_media.rs` ya no sirve
  cualquier path absoluto: `MediaPolicy` (`path_within_media_policy`, función pura
  testeable) permite solo:
  - el árbol del directorio de media del daemon
    (`$HOME/.local/share/conduit/media`, `core/cmd/conduitd/main.go:40,137` y
    `gui/main.js:855`), y
  - subdirectorios de staging dentro del directorio temporal del sistema con
    prefijo `conduit-paste-` (`gui/main.js:663`) o `conduit-voice-`
    (`gui/main.js:678`), no el directorio temporal entero.

  `resolve_media_path` rechaza además symlinks (de archivo o de directorio, y
  por lo tanto escapes fuera de la allowlist), archivos no regulares (FIFO,
  dispositivos, directorios) y archivos por encima de la cota de tamaño.
  Cualquier rechazo responde `404 FILE_NOT_FOUND`.
- **Escritura del reporte smoke sin seguir symlinks (R1-002).** `smoke.rs`
  escribe con `OpenOptions::create_new` (`O_CREAT|O_EXCL`): si el path ya existe
  —incluido un symlink— falla con `smoke_report_write_failed: <path>: ...` y no
  toca el destino. El procedimiento manual ya borraba
  `/tmp/conduit-smoke.json` antes de correr; si se cambia `CONDUIT_SMOKE_OUT` a
  un path existente, el harness falla en lugar de truncarlo.
- **Permiso de micrófono y iframes de terceros (R1-003).** Verificado en
  `tauri 2.13.1` / `wry 0.58.2`: `WebviewBuilder::on_permission_request` entrega
  `(Webview<R>, PermissionKind)` y `Webview::url()` es la URL top-level; wry
  solo pasa `PermissionKind` al handler
  (`with_permission_handler(Fn(PermissionKind) -> PermissionResponse)`) y
  `WebKitUserMediaPermissionRequest` no expone frame ni origen. **No hay señal
  por frame**, así que el handler no puede distinguir un iframe de terceros.
  Mitigación implementada (defensa en profundidad, sin tocar el renderer):
  `src/permissions.rs` expone `SUBFRAME_MEDIA_GUARD_SCRIPT`
  (`shim/subframe-media-guard.js`) y `main.rs` lo inyecta con
  `initialization_script_for_all_frames`; en cualquier frame donde
  `window.top !== window` reemplaza `navigator.mediaDevices.getUserMedia`,
  `getDisplayMedia` y los `getUserMedia` legacy por un rechazo
  `NotAllowedError`. En el frame principal no hace nada. El gap residual está en
  «Límites conocidos».
- **Tests del round-trip HTTP (R3-001).** `local_media.rs` construye
  `tauri::http::Request` reales: URI → 200 con `Content-Type`/`Content-Length`
  exactos, 404 para archivo inexistente, path fuera de la allowlist, traversal,
  esquema incorrecto, NUL y percent-encoding inválido, más directorio, symlink
  (archivo y directorio) y cota de tamaño. `smoke.rs` testea la escritura nueva,
  el fallo con destino existente y el no-seguir-symlink.
- **Forma de URL aceptada por `http::Uri`.** `local_media_url_to_path` acepta
  también `local-media://localhost/<path>` (además de
  `local-media://<encodeURIComponent(path)>`): `http::Uri` exige authority no
  vacía y rechaza `%2F` en ella, así que la forma que emite el renderer no puede
  construirse como `Request` (ver «Límites conocidos»).
- **Harness de smoke (R3-002).** `gui/src/smoke-tauri.html` cae al
  `recorder.mimeType` real cuando ningún candidato de `isTypeSupported` es
  soportado, y llama `clearTimeout` del timer de 2 s cuando `onerror` dispara
  (sin rechazar dos veces).
- **Cota de tamaño y lectura acotada (R4-001).** `MAX_MEDIA_BYTES = 64 MiB`: un
  archivo más grande responde 404 y la lectura usa `Read::take(max_bytes + 1)`,
  así que nunca se leen más de `max_bytes + 1` bytes aunque el archivo crezca
  entre `metadata` y `read`. No hay `Range`/streaming.

## Archivos

| Ruta | Qué es |
| --- | --- |
| `Cargo.toml` / `build.rs` | Crate `conduit-shell` (binario) con `tauri`, `tauri-build` v2 y `webkit2gtk` (Linux, `enable-media-stream`). |
| `src/main.rs` | Arranque: registra `conduit` y `smoke_report`, el protocolo `local-media://`, el handler de permisos y construye la ventana `main` con el initialization script del shim (o `smoke-tauri.html` en modo smoke). |
| `src/dispatcher.rs` | Tabla de ruteo por canal (dueños `t2-window` / `t3-daemon` / `t4-io`) y script de inicialización. |
| `src/permissions.rs` | Política pura de permisos de webview (`media_permission_allowed`, `origin_from_url`, `permission_response_for`) y tests. |
| `src/local_media.rs` | Mapping puro URL→path de `local-media://` (forma del renderer y `localhost`), allowlist de directorios (`MediaPolicy`), rechazo de symlinks/no-regulares/cota y respuesta del protocolo. |
| `src/smoke.rs` | Detección de modo smoke, path de salida (`CONDUIT_SMOKE_OUT`) y escritura del reporte JSON. |
| `../src/smoke-tauri.html` | Harness de smoke que prueba MIME, `getUserMedia`, graba ~2 s y llama `smoke_report`. |
| `shim/channels.json` | **Fuente única versionada** del mapa método→canal→aridad→dueño. La consumen el shim JS y el dispatcher Rust (`include_str!`). |
| `shim/subframe-media-guard.js` | Guardia inyectada en todos los frames (T2c, R1-003): rechaza captura de micrófono/pantalla en subframes. |
| `shim/conduit-shim.js` | Shim de `window.conduitAPI`; cargable en Node (`require`) y autoinstalable en la webview. |
| `tauri.conf.json` | Config v2: ventana `main` con `create: false` (la crea Rust para poder inyectar el initialization script), `withGlobalTauri: true`, `frontendDist: "../src"`, `dragDropEnabled: false`. |
| `capabilities/default.json` | Permisos de la ventana `main`: `core:default` (eventos del núcleo). |
| `icons/icon.png` | Icono placeholder de 128×128 (tauri-codegen exige `icons/icon.png`; el branding final es T5). |
| `shell.nix` | Entorno de desarrollo (cargo, rustc, pkg-config, webkit2gtk-4_1, gtk3, libsoup_3, librsvg, glib, openssl y plugins GStreamer bad/ugly/libav para `MediaRecorder`). |

`build.frontendDist = "../src"` hace que `tauri-build` embeba `gui/src` en el
binario durante la compilación (`gui/src-tauri/target/`, ignorado por git); el
renderer no se copia ni se modifica en el repo.

`tauri.conf.json` no admite `initializationScript` (`additionalProperties: false`),
por eso la ventana se declara con `"create": false` y `src/main.rs` la construye con
`WebviewWindowBuilder::from_config(...).initialization_script(...)`. El script
inyecta `globalThis.__CONDUIT_SHIM_CHANNELS__ = <channels.json>` y luego
`conduit-shim.js`, que instala `window.conduitAPI` antes de que corra
`gui/src/app.js`.

## Eventos

`onEvent`, `onAppUpdateEvent` y `onOpenConversation` mantienen la forma de
`preload.js`: reciben `callback(payload)` y devuelven una función de
desuscripción **síncrona**, aunque internamente usen
`window.__TAURI__.event.listen` (promesa). El payload que llega al callback es
`event.payload` (sin el envoltorio de Tauri).

## Toolchain (NixOS)

`cargo`/`rustc` no están en el PATH del sistema; se usan a través de `nix-shell`:

> Nota de nixpkgs: en los canales recientes `webkit2gtk-4_1` se renombró a
> `webkitgtk_4_1` (misma ABI 4.1 contra gtk3). `shell.nix` acepta los dos nombres.

```sh
nix-shell gui/src-tauri/shell.nix --run 'cargo --version'

# Chequeo de tipos (necesita red para bajar crates de crates.io la primera vez)
nix-shell gui/src-tauri/shell.nix --run 'cargo check --manifest-path gui/src-tauri/Cargo.toml'

# Tests unitarios de Rust (tabla de ruteo del dispatcher)
nix-shell gui/src-tauri/shell.nix --run 'cargo test --manifest-path gui/src-tauri/Cargo.toml'

# Ejecutar la ventana (necesita sesión gráfica)
nix-shell gui/src-tauri/shell.nix --run 'cargo run --manifest-path gui/src-tauri/Cargo.toml'
```

## Smoke test de micrófono (procedimiento manual)

El smoke test **abre una ventana real en WebKitGTK**, pide permiso de micrófono,
graba ~2 s y se cierra solo al escribir el resultado. No persiste audio.
`shell.nix` incluye los plugins GStreamer (`gst-plugins-bad`, `gst-plugins-ugly`,
`gst-libav`) que WebKitGTK necesita para `MediaRecorder`; sin
`gst-plugins-bad` (`uritranscodebin`) el constructor falla con
`NotSupportedError: The MediaRecorder is unsupported on this platform`.

1. Comprobar que hay sesión gráfica y micrófono (en Hyprland/Wayland alcanza con
   `WAYLAND_DISPLAY` o `DISPLAY`; opcional `wpctl status` para ver el micro):

   ```sh
   echo "WAYLAND_DISPLAY=$WAYLAND_DISPLAY DISPLAY=$DISPLAY"
   ```

2. Correr el smoke con timeout (la primera compilación puede tardar; el binario
   ya compilado abre la ventana en segundos). `--smoke` y `CONDUIT_SMOKE=1` son
   equivalentes:

   ```sh
   # desde la raíz del repo
   rm -f /tmp/conduit-smoke.json
   timeout 120 nix-shell gui/src-tauri/shell.nix --run \
     'cargo run --manifest-path gui/src-tauri/Cargo.toml -- --smoke'

   # alternativa por entorno
   timeout 120 nix-shell gui/src-tauri/shell.nix --run \
     'CONDUIT_SMOKE=1 cargo run --manifest-path gui/src-tauri/Cargo.toml'

   # path de salida alternativo
   timeout 120 nix-shell gui/src-tauri/shell.nix --run \
     'CONDUIT_SMOKE_OUT=/tmp/mi-smoke.json cargo run --manifest-path gui/src-tauri/Cargo.toml -- --smoke'
   ```

3. Leer el resultado (y cerrar/verificar que la ventana se cerró):

   ```sh
   cat /tmp/conduit-smoke.json
   ```

   El JSON tiene `{ "ok": bool, "chosenMime": string, "supportedMimes": [...],
   "bytes": number, "error": string|null }`. `ok: true` y `bytes > 0` significan
   que el webview abrió, `getUserMedia({audio:true})` fue concedido,
   `MediaRecorder` grabó con el MIME elegido y el reporte llegó a Rust. Si
   `ok: false`, `error` trae el nombre/mensaje exacto (por ejemplo
   `NotAllowedError: Permission denied`, `MediaRecorder_unavailable`,
   `empty_recording` o un error de GStreamer/portal).

4. Si la ventana queda colgada (sin JSON tras el timeout), el smoke falló:
   registrar la salida exacta de stderr/stdout y cerrar la ventana a mano. El
   modo normal (sin `--smoke` ni `CONDUIT_SMOKE=1`) sigue cargando
   `gui/src/index.html` sin cambios.

## Tests

El contrato JS se verifica sin tocar Rust:

```sh
cd gui && node test/tauri-shim-contract.test.js
```

También corre al final de `cd gui && npm test`. El contrato del harness de smoke
se verifica con `node test/tauri-smoke-contract.test.js` (incluido en
`cd gui && npm test`): evalúa el script inline de `smoke-tauri.html` en un
contexto `vm` y comprueba la lista de MIME idéntica al renderer,
`getUserMedia({audio:true})`, la grabación de ~2 s, el payload exacto de
`smoke_report`, el fallback al `recorder.mimeType` cuando ningún candidato es
soportado, el `clearTimeout` ante `onerror` y los caminos de error.

La guardia de subframes (T2c, R1-003) se verifica con
`node test/tauri-subframe-guard.test.js` (también en `cd gui && npm test`):
evalúa `shim/subframe-media-guard.js` en `vm` y comprueba que el frame
principal conserva `getUserMedia` intacto, que en un subframe
`getUserMedia`/`getDisplayMedia`/legacy se rechazan con `NotAllowedError`, y que
`main.rs` la inyecta con `initialization_script_for_all_frames`.

El test del shim comprueba, a través del módulo `shim/conduit-shim.js`:

- todo `window.conduitAPI.<m>` usado en `gui/src/app.js` existe en el shim;
- cada método del shim mapea a un canal presente en `gui/preload.js` (o está
  declarado en `nonIpcMethods` con justificación);
- cada método de `preload.js` está en el mapa con su misma aridad;
- todo canal de `preload.js` está cubierto por el shim o en `excludedChannels`
  con motivo (hoy `excludedChannels` está vacío: los 60 canales están cubiertos);
- cada canal declara dueño válido (`t2-window` / `t3-daemon` / `t4-io`);
- el despacho real: `invoke('conduit', { channel, args })`, relleno de `null`,
  eventos y desuscripción, `getPathForFile` y el script de inicialización en un
  contexto de navegador (`vm`).

## Exclusiones y métodos no-IPC

- `nonIpcMethods.getPathForFile`: en Electron es
  `require('electron').webUtils.getPathForFile(file)` (sin canal IPC en
  `preload.js`). En el shim lanza
  `Error("unimplemented_method: getPathForFile ...")`; lo porta T4 (alcance fs).
  `gui/src/app.js:2196` ya lo envuelve en `try/catch`, así que degrada a `file.path`.
- `excludedChannels`: vacío. Si en el futuro un canal de `preload.js` no tiene
  equivalente Tauri, se lista ahí con `{ "channel": "...", "reason": "..." }`.

## Límites conocidos de T2 (gaps para T2b/T3/T4/T5)

- Todos los canales `conduit:*` responden `unimplemented_channel: <channel>`, así
  que la app arranca pero no lista conversaciones ni conecta con el daemon hasta
  T3/T4.
- `conduit:pickFiles`, `conduit:saveTempAttachment`, `conduit:saveVoiceNote`,
  `conduit:saveAttachmentAs`, `conduit:openPath`, `conduit:openExternal`,
  `conduit:fetchLinkPreview`, `conduit:getAppInfo` y las actualizaciones
  (`checkAppUpdate`/`downloadAppUpdate`/`installAppUpdate`) son T4.
- `conduit:getDaemonInfo`, `conduit:restartDaemon`, `conduit:restartApp` son T3
  (sidecar).
- El IPC JSON de Tauri no transporta binarios: `ArrayBuffer`/`Buffer` pasados a
  `saveTempAttachment`/`saveVoiceNote` se pierden (Tauri v2 requiere cuerpo raw
  para eso). Lo resuelve T4.
- `conduit:flashFrame` no tiene equivalente directo (ver L4 del plan); el shim
  conserva el método y responde `unimplemented_channel`.
- `local-media://` responde archivos completos sin `Range`/streaming: el cuerpo
  completo se lee en memoria con cota de `MAX_MEDIA_BYTES` (64 MiB) y lo que
  exceda la cota responde 404. Sin `Range` no hay seeking en audio/video largos
  (se valida en T5).
- `local-media://` solo sirve desde `$HOME/.local/share/conduit/media` y los
  staging `conduit-paste-*`/`conduit-voice-*` del directorio temporal. Los
  adjuntos elegidos por el usuario con `conduit:pickFiles` (paths arbitrarios)
  quedan fuera de la allowlist y responden 404 hasta que T4 los copie a un
  directorio permitido o amplíe la política con consentimiento explícito.
- **Gap de URL de `local-media://` (T4):** `http::Uri` (el parser que usa wry
  para construir el `Request`) exige authority no vacía y rechaza `%2F` en ella,
  así que `local-media://<encodeURIComponent(absPath)>` —la forma que emite
  `gui/src/app.js:5742-5745,5778`— no puede parsearse como `Request` y el
  protocolo no puede servirla en Tauri aunque `local_media_url_to_path` la
  entienda. El handler ya acepta `local-media://localhost/<path>` (forma
  válida para `http::Uri`); T4 debe cambiar la URL que emite el renderer (o
  reescribirla en el shell) y verificar mayúsculas/normalización de host.
- **Gap residual de R1-003:** el handler `on_permission_request` sigue
  decidiendo solo por la URL top-level (`webview.url()`), porque la API no
  expone el frame. La guardia JS por frame es defensa en profundidad (rechaza
  `getUserMedia`/`getDisplayMedia` en subframes antes de que corra el script de
  la página), pero no es un chequeo de frame en el handler de permisos: un
  subframe que ejecute captura sin pasar por esas APIs (o un motor que no
  inyecte el script en todos los frames) no queda cubierto por ella. Además,
  WebKit aplica su Permissions Policy por defecto: los iframes de terceros del
  renderer (`allow="autoplay; encrypted-media; picture-in-picture; fullscreen"`,
  `gui/src/app.js:6573`) no incluyen `microphone`, así que el motor ya bloquea
  la captura en ellos. Se validará en el smoke/T5 con un iframe real.
- `MediaRecorder`/`getUserMedia`: permiso en Rust y `enable-media-stream` están
  implementados en T2b; el MIME real y la disponibilidad de códecs dependen de
  WebKitGTK/GStreamer en la máquina (se validan con el smoke y se empaquetan en
  T5).
- `dragDropEnabled: false` reproduce el drag&drop HTML5 de Electron; el pegado de
  archivos y el drop se validan en T2b.
- `bundle.active: false`: el empaquetado (flake, `binaries.nix`, release) es T5.
