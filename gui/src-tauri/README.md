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
    updater) más cualquier canal desconocido: `Err("unimplemented_channel: <channel>")`
    en T2. **T3 ya implementa los tres canales `t3-daemon`** (ver más abajo);
    `t4-io` sigue sin implementar.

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

## Qué agrega T3 (sidecar del daemon en Rust)

`src/daemon.rs` porta `gui/daemon-manager.js` (222 líneas) conservando timeouts,
resolución del binario, transiciones de estado, formas de respuesta y los
mensajes visibles para el usuario.

- **Constantes idénticas a `daemon-manager.js`:** puerto `50051`, host
  `127.0.0.1`, probe del puerto `300 ms` (`isPortOpen`), espera de readiness
  `10_000 ms` con intervalo `150 ms` (`start`), espera de cierre del puerto
  `3_000 ms` con intervalo `100 ms` (`restart`), `SIGKILL` tras `3_000 ms` de
  `SIGTERM` (`stop`). Están en `DaemonConfig::default()` y las pinnean los tests
  (`poll_attempts` da 67 probes para 10000/150 y 30 para 3000/100).
- **Resolución del binario (`findBinary`)**, mismo orden:
  1. `binary_path` explícito si existe (`fs.existsSync`, no exige archivo
     regular).
  2. `CONDUITD_PATH` si existe (idem).
  3. Candidatos, nombre por nombre (`conduitd.exe` y `conduitd` en Windows;
     `conduitd` en el resto) y exigiendo archivo regular (`statSync().isFile()`):
     `<exe_dir>/../bin/<name>`, `<exe_dir>/bin/<name>`, y si hay resources dir
     `<resource_dir>/bin/<name>`, `<resource_dir>/<name>`.

  En Tauri `exe_dir` es `std::env::current_exe().parent()` (el `__dirname` de
  `gui/`) y `resource_dir` es `app.path().resource_dir()` (el
  `process.resourcesPath` de Electron). La cola de candidatos es la misma que
  usaba `extraResources: ../bin/conduitd → bin/conduitd` en Electron.
- **Arranque (`start`):** si el puerto ya está abierto y el daemon es ajeno no
  spawnea nada y devuelve `{ spawned: false, port, external: true }`
  (`is_owned = false`). Si no, lanza el binario con `cwd = dirname(bin)`, entorno
  heredado y `stdio = [null, pipe, pipe]`; los lectores de stdout/stderr emiten
  `[conduitd] <texto>` y `[conduitd:err] <texto>`. Espera a que el puerto abra y
  devuelve `{ spawned: true, port, pid }`; si vence el timeout detiene el hijo y
  falla con `Tiempo de espera agotado: conduitd no abrió el puerto <port> en 10s.`
  Sin binario falla con `No se encontró el binario conduitd en las rutas predeterminadas.`
  Si el manager **ya es dueño** de un hijo vivo, `start` no lo pisa ni spawnea
  un segundo hijo: espera el puerto de ese hijo y devuelve
  `{ spawned: true, port, pid }` con el pid existente (T3b, R3-003; ver más abajo).
- **Parada (`stop`):** sin daemon propio devuelve
  `{ stopped: false, reason: "not_owned_or_running" }`; si es dueño manda
  `SIGTERM` y, si no muere en `stop_kill_timeout`, limpia el estado observable y
  manda `SIGKILL` (`{ stopped: true }`). Se conserva la rareza del JS: el handler
  de salida lee `isOwned`/`stopping` en el momento de la salida, así que un hijo
  que muere después del timeout vuelve a registrar el aviso de salida
  inesperada (`on_child_exit` lo pinnea).
- **Reinicio (`restart`):** `stop` → espera a que el puerto cierre → `start`.
  `daemon-manager.js` **no** tiene auto-restart con backoff ante un crash: el
  único reintento es este `restart()` más el schedule de probes del puerto, así
  que no se inventó ningún backoff. Un crash solo registra
  `[DaemonManager] conduitd finalizó inesperadamente con código <code>, señal <signal>`
  y avisa al renderer.
  Un `stop()` durante la espera de cierre del puerto cancela el reinicio
  pendiente (`{ stopped: true }` en `stop`/`restart`, sin spawnear nada, R4-001).

## Qué agrega T3b (estabilidad de los tests del daemon)

- **Fin del flake de puertos (R3-001).** Los tests ya no usan `free_port()`
  (`bind("127.0.0.1:0")` → soltar el listener → reusar el puerto): el kernel
  podía repartir el mismo puerto a dos tests en paralelo, y el probe de
  readiness de uno veía el listener del otro (`external: true` en vez de spawn,
  o un `stop()` sin puerto que cerrar). `TestPort::reserve()` entrega un puerto
  único por test dentro del proceso, en un rango propio (`20_000..28_000`, fuera
  del rango efímero del kernel), con un offset por pid para que dos
  `cargo test` en paralelo tampoco choquen. El guard mantiene un listener vivo y
  el puerto reservado hasta `release()` (handoff) y hasta su `Drop`.
- **Fin de la carrera `ETXTBSY` (segunda causa, encontrada al correr la suite 8
  veces).** Los tests ya no escriben scripts ejecutables en discos temporales:
  escribir un archivo mientras otro test hace `fork()` dejaba el descriptor de
  escritura abierto en el hijo y el `exec` fallaba con
  `Text file busy (os error 26)`. El "binario falso" es ahora `/bin/sh -c
  <script>` vía `binary_path` + `spawn_args` (`fake_command`), sin archivos
  ejecutables creados en tiempo de test.
- **Handoff determinista del puerto.** Las hebras que simulan al daemon que abre
  el puerto ya no esperan un `sleep(200ms)` fijo: `wait_until_spawned()` espera
  a que `start()` haya spawneado al hijo (o, en `restart`, a un pid nuevo) y
  recién entonces hace `bind`. Así el probe inicial de `start()` nunca puede ver
  el puerto abierto por un problema de timing.
- **`#[cfg(unix)]` en los tests que spawnean (R3-002).** `fake_command`,
  `wait_until_spawned`, `wait_until_dead` y los tests que dependen de
  `/bin/sh`/señales POSIX (`start_spawns_*`, `start_times_out_*`,
  `unexpected_child_exit_*`, `stop_escalates_to_sigkill_*`,
  `restart_stops_the_port_*`, `log_reader_keeps_forwarding_*` y los dos de T3b)
  quedan fuera de la compilación en Windows, donde el crate no tiene esos
  binarios ni `SIGTERM`/`SIGKILL`; los tests de lógica pura y los de puerto
  externo corren en todas las plataformas.
- **R3-003 — `start` no pisa un hijo propio.** `claim_start()` devuelve
  `StartClaim::Owned { pid }` si el manager ya es dueño de un hijo vivo (en vez
  de limpiar `lifecycle` a `IDLE` y reportar `external: true`, que dejaba al hijo
  huérfano y hacía que `stop()` respondiera `not_owned_or_running`). Test:
  `start_keeps_an_already_owned_child_instead_of_overwriting_it`.
- **R3-004 — `start`/`restart` no bloquean `stop()` durante sus esperas.**
  `op_lock` ahora solo cubre la fase de decisión/spawn (`claim_start`) y la
  limpieza del timeout; la espera de readiness (`finish_start` →
  `wait_for_ready`) y la espera de cierre del puerto en `restart` corren sin el
  lock. Un `stop()` durante la espera mata al hijo y responde `{ stopped: true }`
  en milisegundos en vez de quedar encolado hasta 10 s y responder
  `not_owned_or_running`. `wait_for_ready` además abandona apenas el hijo deja de
  ser nuestro (stop concurrente o crash) en lugar de agotar el timeout. Test:
  `stop_during_the_start_readiness_wait_is_not_blocked_and_kills_the_child`.
- **Ciclo de vida en el shell (`main.rs`):** el `DaemonManager` se registra como
  estado gestionado (`DaemonState`) en `setup` y `start()` corre en un hilo (no
  bloquea la ventana); con `--smoke`/`CONDUIT_SMOKE=1` no se arranca el daemon.
  En `RunEvent::Exit` se llama `stop()`. La salida inesperada emite el evento
  `conduit:daemon-exit` con `{ code, signal }` a la webview, el mismo nombre que
  usaba `gui/main.js` (igual que en Electron, `preload.js` no expone un
  `onDaemonExit`, así que hoy no tiene suscriptor).
- **Canales `t3-daemon` por el dispatcher genérico** (sin segundo dispatcher):
  - `conduit:getDaemonInfo` → `Action::DaemonInfo`: `{ isOwned, pid, port, host, isRunning }`
    (`isRunning` = probe del puerto); sin estado registrado,
    `{ isOwned: false, isRunning: false, port: 50051 }`.
  - `conduit:restartDaemon` → `Action::DaemonRestart`: `{ success: true, ...resultado }`
    o `{ success: false, error }`.
  - `conduit:restartApp` → `Action::DaemonRestartApp`: detiene el daemon,
    responde `{ success: true }` y relanza el proceso con `AppHandle::restart()`.
  - `t4-io` (incluido `conduit:getStatus`, que es gRPC) sigue respondiendo
    `unimplemented_channel: <channel>`.

## Archivos

| Ruta | Qué es |
| --- | --- |
| `Cargo.toml` / `build.rs` | Crate `conduit-shell` (binario) con `tauri`, `tauri-build` v2 y `webkit2gtk` (Linux, `enable-media-stream`). |
| `src/main.rs` | Arranque: registra `conduit` (en el pool de bloqueo) y `smoke_report`, el protocolo `local-media://`, el handler de permisos, construye la ventana `main` con el initialization script del shim (o `smoke-tauri.html` en modo smoke), arranca el daemon en un hilo y lo detiene en `RunEvent::Exit`. |
| `src/dispatcher.rs` | Tabla de ruteo por canal (dueños `t2-window` / `t3-daemon` / `t4-io`) y script de inicialización. |
| `src/daemon.rs` | Sidecar `conduitd` (T3): resolución del binario, schedule de probes, máquina de estados, mensajes exactos, `DaemonManager` (spawn/log/monitor/stop) y handlers de los canales `t3-daemon`. |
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

El contrato del sidecar (T3) se verifica en dos capas:

- `node test/tauri-daemon-contract.test.js` (también en `cd gui && npm test`):
  que `src/daemon.rs` existe, que los mensajes exactos de `daemon-manager.js`
  están en el port, que se conservan los timeouts/`CONDUITD_PATH`, que los tres
  canales `t3-daemon` se rutean a `Action::DaemonInfo`/`DaemonRestart`/
  `DaemonRestartApp` en el mismo `dispatch`, que ningún `t4-io` tiene ruta propia
  y que `main.rs` registra `DaemonState` y detiene el daemon en `RunEvent::Exit`.
- `cargo test` (24 tests en `daemon::tests`, 15 en `local_media::tests`, 6 en
  `permissions::tests`, 5 en `smoke::tests` y 5 en `dispatcher::tests` = 55):
  defaults, mensajes exactos, candidatos/resolución del binario, schedule de
  probes, máquina de estados, formas JSON de los canales y comportamiento con un
  **binario falso** (`/bin/sh -c <script>`, nunca el `conduitd` real): puerto
  externo, spawn+stop con `SIGTERM`, timeout con el mensaje exacto, salida
  inesperada con callback, escalada a `SIGKILL`, `restart`, hijo propio que no
  se pisa (R3-003) y `stop()` durante la espera de readiness (R3-004). Los tests
  con binario falso están bajo `#[cfg(unix)]`; los de lógica pura no.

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

- Todos los canales `conduit:*` de `t4-io` responden
  `unimplemented_channel: <channel>`, así que la app lista el estado del daemon
  (T3) pero todavía no lista conversaciones ni conecta por gRPC hasta T4.
- `conduit:pickFiles`, `conduit:saveTempAttachment`, `conduit:saveVoiceNote`,
  `conduit:saveAttachmentAs`, `conduit:openPath`, `conduit:openExternal`,
  `conduit:fetchLinkPreview`, `conduit:getAppInfo` y las actualizaciones
  (`checkAppUpdate`/`downloadAppUpdate`/`installAppUpdate`) son T4.
- `conduit:getDaemonInfo`, `conduit:restartDaemon` y `conduit:restartApp` son T3
  y ya están implementados (sidecar en `src/daemon.rs`). `conduit:getStatus` es
  T4 (respuesta gRPC), no T3.
- **T3 — errores de spawn:** si el binario existe pero no se puede ejecutar
  (`EACCES`/`ENOEXEC`), Node emite `proc.on('error')` y `start()` termina en el
  mensaje de timeout tras esperar los 10 s; el port registra
  `[DaemonManager] Error al ejecutar conduitd: <err>` y devuelve el mismo mensaje
  de timeout sin esperar (no hay hijo que esperar).
- **T3 — Windows sin `SIGTERM`:** en Unix `stop()` manda `SIGTERM` y escala a
  `SIGKILL`; en Windows no hay señal equivalente y se usa `Child::kill()`
  (terminación directa) con la misma espera.
- **T3b — `stop()` sigue reteniendo `op_lock` durante su propia espera** (hasta
  `stop_kill_timeout`, 3 s): un `start()`/`restart()` concurrente espera ese
  tiempo antes de su fase de decisión. Las esperas largas de `start` (readiness,
  hasta 10 s) y `restart` (cierre del puerto, hasta 3 s) ya corren sin el lock
  (R3-004).
- **T3b — `start()`/`restart()` concurrentes:** al soltar `op_lock` durante la
  espera de readiness, dos `start()` pueden intercalarse; el segundo ve el hijo
  ya propio (`claim_start`) y espera el mismo puerto en vez de spawnear otro. Dos
  `restart()` concurrentes pueden intercalar su stop/start (en
  `daemon-manager.js` también, porque son async y no tienen exclusión).
- **T3 — hijo sin cosechar en el caso patológico:** si `stop()` vence el timeout
  (estado observable ya limpio, `SIGKILL` enviado) y se llama `restart()` en la
  misma ventana de ~25 ms antes de que el hilo monitor coseche al hijo, el hijo
  anterior puede quedar sin `wait()` hasta que termine el proceso del shell.
- **T3 — `conduit:restartApp` responde antes de relanzar:** en Electron
  `app.relaunch()` + `app.exit(0)` ocurría antes de resolver el invoke (el
  renderer solía ver el rechazo); acá se responde `{ success: true }` y 50 ms
  después se llama `AppHandle::restart()`. La reconexión gRPC tras
  `restartDaemon` (`connectGrpc()` en `main.js:247`) es parte de T4.
- **T3 — `conduit:daemon-exit`:** el shell emite el evento con `{ code, signal }`
  igual que Electron, pero `preload.js` nunca expuso un método para escucharlo;
  sigue sin consumidor en el renderer.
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
