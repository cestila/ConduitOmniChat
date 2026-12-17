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
    en T2. **T3 implementa los tres canales `t3-daemon`** y **T4 empieza a
    implementar `t4-io`** (ver más abajo).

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
  Cualquier rechazo responde `404 FILE_NOT_FOUND`. T4 agrega los grants por
  archivo de `conduit:pickFiles` (ver «Qué agrega T4, gap (b)»).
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
  construirse como `Request`. **T4 lo cerró** reescribiendo la URL en el shell
  (`shim/local-media-url.js`, ver «Qué agrega T4»).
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
  - `t4-io` (incluido `conduit:getStatus`, que es gRPC): T4 ya implementa los
    canales de shell sin gRPC (`pickFiles`, `saveTempAttachment`, `getAppInfo`,
    `checkAppUpdate`, `downloadAppUpdate`, `installAppUpdate`); los canales gRPC
    siguen respondiendo `unimplemented_channel: <channel>` (ver «Qué agrega T4»).

## Qué agrega T4 (I/O del shell y cierre de gaps de `local-media://`)

Primera parte del port de `gui/conduit-client.js` (496), `gui/save-attachment.js`
(40) y `gui/updater-guard.js` (73): todo lo que **no** depende del cliente gRPC
queda portado y cableado por el mismo dispatcher único; el port de gRPC queda
como trabajo posterior (ver «Límites conocidos»).

- **Gap (a) — `local-media://` que emite el renderer.** `gui/src/app.js`
  (`2165,5742-5745,5778`) emite `local-media://<encodeURIComponent(absPath)>`,
  que `http::Uri` rechaza (exige authority no vacía y no acepta `%2F` en ella),
  así que ese request nunca llegaba al handler. Sin tocar el renderer, se inyecta
  `shim/local-media-url.js` en el initialization script (entre el mapa de canales
  y `conduit-shim.js`, lo concatena `dispatcher::initialization_script`):
  reescribe la URL a `local-media://localhost/<path percent-encoded>`, la forma
  que `local_media_url_to_path` ya acepta. El rewrite percent-encodea por
  segmento (incluidos `!'()*`, que `encodeURIComponent` deja crudos, para que la
  URL siga siendo inerte dentro de atributos HTML y strings JS) y se instala en
  todas las superficies donde el renderer asigna URLs: `innerHTML` de `Element` y
  `ShadowRoot` (cubre `src="…"` y los `onclick="openMediaLightbox('local-media://…')"`),
  setters `src` de `HTMLImageElement`/`HTMLMediaElement`/`HTMLSourceElement`,
  `poster` de `HTMLVideoElement`, `setAttribute` de atributos URL e
  `insertAdjacentHTML`. Es idempotente y deja intactas las URLs ajenas, la forma
  `localhost` ya válida y los percent-encodings inválidos.
  **Mayúsculas:** el path se conserva tal cual (solo el host es `localhost`
  minúscula); `local_media.rs` lo pinnea con un `Request` real
  (`localhost_url_parses_as_http_uri_and_preserves_uppercase_path_case`) y con
  `renderer_percent_encoded_form_is_not_an_http_uri`, que documenta el rechazo de
  la forma vieja en `http::Uri`.
- **Gap (b) — adjuntos de `conduit:pickFiles`.** Los paths elegidos con el
  diálogo nativo son arbitrarios y quedaban fuera de la allowlist (404). Ahora
  `conduit:pickFiles` (`src/io.rs`, plugin `tauri-plugin-dialog`) abre el diálogo
  con el mismo título que `gui/main.js` (`Attach files`), devuelve
  `[{ path, name, size }]` (mismas claves, `size` 0 si `stat` falla) y registra
  cada path en `local_media::MediaGrantState` (estado gestionado por Tauri,
  `Mutex<MediaGrants>`): son grants **por archivo**, con consentimiento explícito
  vía diálogo, guardados canónicos y rechazando symlinks/no-regulares. El handler
  del protocolo (`handle_request_with_grants`, cableado en `main.rs` vía
  `try_state::<MediaGrantState>()`) sirve la allowlist por defecto **más** los
  grants de la sesión; un hermano del archivo elegido sigue respondiendo 404.
- **`conduit:saveTempAttachment` y transporte binario.** El IPC JSON de Tauri no
  transporta `ArrayBuffer`: `conduit-shim.js` envuelve `ArrayBuffer`/vistas
  tipadas como `{ "__conduit_binary__": "<base64>" }` (respeta `byteOffset` y
  `byteLength`) y `src/io.rs` lo decodifica con la misma clave. El canal escribe
  el buffer en un staging `conduit-paste-*` (ya permitido por `local_media`,
  nombre saneado con `safe_file_name`, que rechaza `..`/`.`/separadores) y
  devuelve el path o `""` en error, como `gui/main.js:660-673`. El path devuelto
  se sirve por `local-media://localhost/<path>`.
- **`updater-guard.js` → `src/updater.rs`.** Port de `detectPackagingMode`
  (`dev`, `win32-portable`, `win32-nsis`, `darwin`, `archive`, `nix-appimage`,
  `appimage-readonly`, `appimage`, `unknown`) con los mismos chequeos
  (`PORTABLE_EXECUTABLE_DIR`, `APPIMAGE` trimmed, prefijo `/nix/store`,
  `isPathWritable` vía `access(W_OK)` en Unix sobre el archivo y su directorio
  padre), `platform_name` (`windows`→`win32`, `macos`→`darwin`) y
  `getAppInfo()` con la forma `{ version, platform, packagingMode,
  selfUpdateSupported }`. `isPackaged` es `!cfg!(debug_assertions)` (el binario
  release es el empaquetado; el empaquetado real es T5). Canales:
  - `conduit:getAppInfo` → `app_info_for`.
  - `conduit:checkAppUpdate` → `{ supported: false, updateAvailable: false,
    packagingMode }` cuando el empaquetado no soporta self-update (misma forma que
    `gui/main.js:476-484`).
  - `conduit:downloadAppUpdate` → `{ supported: false, started: false }`.
  - `conduit:installAppUpdate` → `{ supported: false, installed: false }`.
  - Cuando el empaquetado sí soporta self-update, `check`/`download` responden la
    misma forma con `error: "self-update backend is not available in this build"`
    e `install` responde `error: "No downloaded update ready to install"` (el
    string exacto de `gui/main.js`); el backend firmado de Tauri es trabajo de T5.
- **Lógica pura de `save-attachment.js` → `src/save_attachment.rs`.**
  `expand_home` (`""`, `"~"`, `"~/…"`), `default_save_path` (`defaultPath` del
  diálogo, con `file_name` o el basename de `local_path`), `DOWNLOAD_FAILED_MESSAGE`
  (`No se pudo descargar el archivo`) y las formas exactas de respuesta
  (`{ canceled: true }`, `{ canceled: false, path }`, `{ error }`). El canal
  `conduit:saveAttachmentAs` todavía no está cableado: depende de
  `downloadAttachment` y `getSettings` (gRPC).
- **Rutas nuevas del dispatcher (un solo `dispatch`):** `conduit:pickFiles`
  (`IoPickFiles`), `conduit:saveTempAttachment` (`IoSaveTempAttachment`),
  `conduit:getAppInfo` (`IoGetAppInfo`), `conduit:checkAppUpdate`
  (`IoCheckAppUpdate`), `conduit:downloadAppUpdate` (`IoDownloadAppUpdate`) y
  `conduit:installAppUpdate` (`IoInstallAppUpdate`). El resto de `t4-io` sigue
  respondiendo `unimplemented_channel: <channel>` en T4 (los canales gRPC los
  cubre T4b, ver abajo; los no-gRPC quedan para T4c).
- **Conteo de tests del README corregido** (55/24 → 56/25 y, con T4, 77 tests;
  ver «Tests»).

## Qué agrega T4b (cliente gRPC y stream de eventos)

Port de `gui/conduit-client.js` (496 líneas) a `src/grpc.rs`:

- **Contrato del repo.** `build.rs` compila `sdk/proto/conduit.proto` con
  `tonic-build` (solo mensajes: `.build_client(false).build_server(false)`) y
  emite un `FileDescriptorSet` (`conduit_descriptor.bin`). El cliente se arma con
  `tonic::client::Grpc<Channel>` genérico y los paths
  `/conduit.v1.ConduitService/<Rpc>` (los 38 unary + `StreamEvents`). Se generó
  solo mensajes porque el `connect` asociado que genera tonic-build para los
  clientes choca con el RPC `PluginService.Connect`.
- **Misma forma JSON que proto-loader.** Las respuestas se serializan con
  `prost-reflect` sobre el descriptor set usando `use_proto_field_name(true)`
  (`keepCase`), `stringify_64_bit_integers(true)` (`longs: String`), enums por
  nombre (`PROVIDER_TELEGRAM`, `enums: String`) y `skip_default_fields(false)`
  (`defaults: true`): escalares con su default, repetidos como `[]`, mapas como
  `{}`. Igual que `conduit-client.js`, se desenvuelve `response.message`
  (`sendMessage`/`editMessage`), `response.attachment` (`downloadAttachment`),
  `response.account`/`accounts` (`addAccount`/`listAccounts`), `response.plugins`,
  `response.contacts`, `response.conversations`, `response.messages`,
  `response.conversation` (`startChat`), `response.contact` (`renameContact`) y
  `response.settings` (`getSettings`/`updateSettings`).
- **Dirección y args.** Endpoint `http://127.0.0.1:50051` (`endpoint_for`),
  mismos defaults que el cliente JS (`limit = 50`, `offset = 0`,
  `beforeMessageId = ''`, `pinned = true`) y los mismos fallbacks de adjuntos
  (`path`/`file_path`, `name`/`file_name`, `mime`/`mime_type`,
  `size`/`file_size`). `addAccount` acepta el nombre de enum del manifiesto
  (`PROVIDER_TELEGRAM`), el nombre corto o el número.
- **Errores exactos.** Se conservan `Cliente RPC no inicializado` (respuesta de
  `conduit:getStatus`), `RPC client not initialized` (canales de plugins) y
  `gRPC Stream notice:` (warning del stream). Los errores gRPC se formatean como
  grpc-js: `<code> <CODE_NAME>: <detalle>` (p. ej.
  `14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051`), con la cadena de
  causas del transporte incluida. Cada canal conserva su relleno de `main.js`:
  `[]` en listas, `{}` en `getSettings`, `{ success: false }` en
  `markConversationRead` y propagación del error en los canales que lo
  re-lanzaban.
- **QR de las cuentas.** `listAccounts` y `connectAccount` agregan `qr_data_url`
  cuando la cuenta trae `qr_code` y no es ya un `data:image` (mismo criterio que
  `gui/main.js:386`); se genera con el crate `qrcode` como
  `data:image/svg+xml;base64,...` (Electron usaba `qrcode` npm → PNG).
- **Stream de eventos.** `StreamEvents({ event_types: [] })` se reenvía como
  evento Tauri `conduit:event` (`EventEnvelope` con la forma JSON de arriba), que
  es el que `shim/conduit-shim.js` expone como `onEvent` y consume
  `gui/src/app.js:4308`.
- **Reconexión.** `conduit:restartDaemon` reinicia el stream sólo si el reinicio
  fue exitoso (equivalente a `connectGrpc()` de `gui/main.js:247`);
  `conduit:daemon-exit` también lo reabre. Si la conexión o el stream fallan, se
  reintenta con `ReconnectSchedule` (`[500, 1000, 2000, 4000, 5000]` ms, tope 5 s,
  `reset()` al conectar): nunca hay delay 0 ni busy loop, y `CANCELLED` no
  reconecta (como `conduit-client.js:456`). `RunEvent::Exit` corta el stream y
  sus reintentos.
- **Rutas nuevas del dispatcher:** los 38 canales gRPC del contrato
  (`conduit:getStatus` … `conduit:downloadAttachment`) rutean a `Action::Grpc` y
  se despachan por el mismo `dispatch` a `grpc::dispatch`. Los canales no-gRPC
  (`saveAttachmentAs`, `saveVoiceNote`, `openPath`, `openExternal`,
  `fetchLinkPreview`, `showNotification`, `flashFrame`) siguen respondiendo
  `unimplemented_channel: <channel>` hasta T4c.

## Archivos

| Ruta | Qué es |
| --- | --- |
| `Cargo.toml` / `build.rs` | Crate `conduit-shell` (binario) con `tauri`, `tauri-build` v2, `tauri-plugin-dialog` v2 (diálogo de `pickFiles`), `base64` (envoltorio binario), `libc` (Unix, `access(W_OK)` del updater), `webkit2gtk` (Linux, `enable-media-stream`), y el cliente gRPC de T4b: `tonic`/`prost`/`prost-reflect` (con `serde`), `tokio` (runtime propio, backoff del stream) y `qrcode` (SVG de `qr_data_url`). `build.rs` genera mensajes y descriptor set desde `../../sdk/proto/conduit.proto`. |
| `src/main.rs` | Arranque: registra el plugin de diálogo, `conduit` (en el pool de bloqueo) y `smoke_report`, el protocolo `local-media://` (con los grants de `MediaGrantState`), el handler de permisos, construye la ventana `main` con el initialization script del shim (o `smoke-tauri.html` en modo smoke), arranca el daemon en un hilo y, al terminar ese arranque, abre el stream gRPC (`EventStreamState`); reabre el stream en `conduit:daemon-exit` y lo corta en `RunEvent::Exit`. |
| `src/dispatcher.rs` | Tabla de ruteo por canal (dueños `t2-window` / `t3-daemon` / `t4-io`), `Action::Grpc` para los canales gRPC (T4b) y script de inicialización (mapa de canales → reescritura de `local-media://` → shim). |
| `src/grpc.rs` | T4b: cliente gRPC (`tonic`), mapeo JSON tipo proto-loader (`prost-reflect`), errores con formato grpc-js, args por defecto, `qr_data_url`, stream `conduit:event` con `ReconnectSchedule` y `grpc::dispatch` de los 38 canales gRPC. |
| `src/daemon.rs` | Sidecar `conduitd` (T3): resolución del binario, schedule de probes, máquina de estados, mensajes exactos, `DaemonManager` (spawn/log/monitor/stop) y handlers de los canales `t3-daemon`. |
| `src/io.rs` | T4: `conduit:pickFiles` (diálogo nativo + grants de `local-media`), `conduit:saveTempAttachment` (staging `conduit-paste-*`), decodificación del envoltorio binario base64 y payload `{ path, name, size }`. |
| `src/updater.rs` | T4: port de `updater-guard.js` (`detect_packaging_mode`, `is_path_writable`, `platform_name`), `app_info` y las respuestas de `getAppInfo`/`checkAppUpdate`/`downloadAppUpdate`/`installAppUpdate`. |
| `src/save_attachment.rs` | T4: lógica pura de `save-attachment.js` (`expand_home`, `default_save_path`, respuestas `canceled`/`path`/`error` y el mensaje `No se pudo descargar el archivo`). |
| `src/permissions.rs` | Política pura de permisos de webview (`media_permission_allowed`, `origin_from_url`, `permission_response_for`) y tests. |
| `src/local_media.rs` | Mapping puro URL→path de `local-media://` (forma del renderer y `localhost`), allowlist de directorios (`MediaPolicy`), grants por archivo de `pickFiles` (`MediaGrants`/`MediaGrantState`), rechazo de symlinks/no-regulares/cota y respuesta del protocolo. |
| `src/smoke.rs` | Detección de modo smoke, path de salida (`CONDUIT_SMOKE_OUT`) y escritura del reporte JSON. |
| `../src/smoke-tauri.html` | Harness de smoke que prueba MIME, `getUserMedia`, graba ~2 s y llama `smoke_report`. |
| `shim/channels.json` | **Fuente única versionada** del mapa método→canal→aridad→dueño. La consumen el shim JS y el dispatcher Rust (`include_str!`). |
| `shim/local-media-url.js` | T4: reescritura shell-side de `local-media://<percent-encoded>` → `local-media://localhost/<path>` sobre `innerHTML`, `src`/`poster`, `setAttribute` e `insertAdjacentHTML`. |
| `shim/subframe-media-guard.js` | Guardia inyectada en todos los frames (T2c, R1-003): rechaza captura de micrófono/pantalla en subframes. |
| `shim/conduit-shim.js` | Shim de `window.conduitAPI`; cargable en Node (`require`) y autoinstalable en la webview. Envuelve binarios (`ArrayBuffer`/vistas) como `{ __conduit_binary__: base64 }`. |
| `tauri.conf.json` | Config v2: ventana `main` con `create: false` (la crea Rust para poder inyectar el initialization script), `withGlobalTauri: true`, `frontendDist: "../src"`, `dragDropEnabled: false`. |
| `capabilities/default.json` | Permisos de la ventana `main`: `core:default` (eventos del núcleo). |
| `icons/icon.png` | Icono placeholder de 128×128 (tauri-codegen exige `icons/icon.png`; el branding final es T5). |
| `shell.nix` | Entorno de desarrollo (cargo, rustc, pkg-config, protobuf/protoc para `build.rs`, webkit2gtk-4_1, gtk3, libsoup_3, librsvg, glib, openssl y plugins GStreamer bad/ugly/libav para `MediaRecorder`). |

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

Desde T4b, `conduit:event` lo emite el shell (`src/grpc.rs`, `EVENT_NAME`) con el
`EventEnvelope` del stream `StreamEvents` del daemon; `conduit:daemon-exit`
sigue emitiéndose desde `src/main.rs` (sin consumidor en el renderer, igual que
en Electron).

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
  `DaemonRestartApp` en el mismo `dispatch`, que ningún canal `t4-io` rutea a una
  acción que no sea `Action::Io*` o `Unimplemented` y que `main.rs` registra
  `DaemonState` y detiene el daemon en `RunEvent::Exit`.
- `cargo test` (**95 tests**: 25 en `daemon::tests`, 19 en `local_media::tests`,
  17 en `grpc::tests`, 8 en `dispatcher::tests`, 7 en `updater::tests`, 6 en
  `permissions::tests`, 5 en `smoke::tests`, 5 en `io::tests` y 3 en
  `save_attachment::tests`):
  defaults, mensajes exactos, candidatos/resolución del binario, schedule de
  probes, máquina de estados, formas JSON de los canales y comportamiento con un
  **binario falso** (`/bin/sh -c <script>`, nunca el `conduitd` real): puerto
  externo, spawn+stop con `SIGTERM`, timeout con el mensaje exacto, salida
  inesperada con callback, escalada a `SIGKILL`, `restart`, hijo propio que no
  se pisa (R3-003) y `stop()` durante la espera de readiness (R3-004). Los tests
  con binario falso están bajo `#[cfg(unix)]`; los de lógica pura no. T4 suma:
  forma `localhost` + mayúsculas + rechazo de la forma del renderer en
  `http::Uri`, grants de `pickFiles` (servido/404 de hermanos/rechazo de
  symlinks y directorios), envoltorio binario, staging `conduit-paste-*` servido
  por `local-media://`, tabla completa de `detect_packaging_mode`,
  `is_path_writable` con `chmod 0444`, formas exactas de
  `getAppInfo`/`checkAppUpdate`/`downloadAppUpdate`/`installAppUpdate`,
  `expand_home`/`default_save_path`/respuestas de `save-attachment.js` y el orden
  del initialization script. T4b suma: endpoint por defecto y con IPv6, formato
  de los errores grpc-js y los mensajes exactos (`Cliente RPC no inicializado`,
  `RPC client not initialized`), forma JSON del `EventEnvelope` (int64 como
  string, enums por nombre, defaults, oneofs no fijados ausentes), schedule de
  reconexión (secuencia, tope, reset) y `CANCELLED` sin reconexión, defaults de
  args, fallbacks de adjuntos, `Provider` por nombre/número, round-trip
  JSON→prost de `AppSettings`/`ProviderCredentials`, `qr_data_url` SVG y el
  ruteo `Action::Grpc` de los 38 canales gRPC. Ningún test de `grpc.rs` abre
  conexiones ni habla con un daemon real.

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

El contrato de T4 tiene dos tests JS nuevos (también al final de
`cd gui && npm test`):

- `node test/tauri-local-media-url.test.js`: evalúa `shim/local-media-url.js`
  (módulo y contexto de navegador) y comprueba la reescritura a
  `local-media://localhost/<path>`, que las mayúsculas del path sobreviven, el
  percent-encoding de `% ! ' ( )` y espacios, la idempotencia, que las URLs
  ajenas y los percent-encodings inválidos quedan intactos, el parche de
  `innerHTML`/`src`/`poster`/`setAttribute`/`insertAdjacentHTML` y que
  `dispatcher.rs` inyecta el script antes del shim.
- `node test/tauri-io-contract.test.js`: comprueba que `updater.rs` conserva
  todos los `packagingMode`, `APPIMAGE`/`PORTABLE_EXECUTABLE_DIR` y el mensaje
  `No downloaded update ready to install`; que `save_attachment.rs` conserva
  `No se pudo descargar el archivo`, `expand_home`/`default_save_path` y las
  claves `canceled`/`path`/`error`; que `io.rs` conserva `Attach files`,
  `conduit-paste-`, `pasted-file` y la forma `{ path, name, size }`; que
  `main.rs` registra `MediaGrantState` y el plugin de diálogo y pasa los grants
  al handler de `local-media://`; que el dispatcher rutea los seis canales
  implementados y deja los pendientes en `Unimplemented`; y que el shim envuelve
  `ArrayBuffer`/vistas como `{ __conduit_binary__: base64 }` con la misma clave
  que `io.rs`. T4b actualiza la sección de canales: los 38 canales gRPC rutean a
  `Action::Grpc` y sólo los siete canales no-gRPC de T4c quedan en
  `Unimplemented`.

El contrato de T4b suma `node test/tauri-grpc-contract.test.js` (también al final
de `cd gui && npm test`, con script propio `test:tauri-grpc`): comprueba que
`build.rs` compila el mismo `sdk/proto/conduit.proto`, que los 39 RPC de
`gui/conduit-client.js` existen en el `service ConduitService` y tienen su path
en `grpc.rs`, que los mensajes exactos de `main.js` y los rellenos por canal
están en el port, que las respuestas se desenvuelven como el cliente JS, que
`StreamEvents` emite `conduit:event` (el evento que ya escucha el shim), que
`restartDaemon`/`daemon-exit` reabren el stream con backoff acotado y que los
canales de T4c siguen sin ruta.

## Exclusiones y métodos no-IPC

- `nonIpcMethods.getPathForFile`: en Electron es
  `require('electron').webUtils.getPathForFile(file)` (sin canal IPC en
  `preload.js`). En el shim lanza
  `Error("unimplemented_method: getPathForFile ...")`; queda pendiente para T4b
  (lectura de archivos por path en Tauri).
  `gui/src/app.js:2196` ya lo envuelve en `try/catch`, así que degrada a `file.path`.
  Queda para T4c (no es un canal gRPC).
- `excludedChannels`: vacío. Si en el futuro un canal de `preload.js` no tiene
  equivalente Tauri, se lista ahí con `{ "channel": "...", "reason": "..." }`.

## Límites conocidos (gaps para T4c/T5)

- **Cliente gRPC portado en T4b.** Los 38 canales gRPC y el stream
  `conduit:event` están implementados en `src/grpc.rs`; el slice no se exercitó
  contra un `conduitd` real (los tests son de lógica pura, como en T3/T4).
- **Forma JSON: mensajes ausentes vs `null`.** proto-loader con `defaults: true`
  emitía `null` para campos de mensaje no fijados (p. ej. `poll`, `location`);
  `prost-reflect` los omite (ausentes). Los consumidores del renderer chequean
  truthiness (`if (msg.poll)`), así que el comportamiento es equivalente, pero
  `Object.keys`/`JSON.stringify` pueden diferir. Los miembros de `oneof` no
  fijados quedan ausentes en ambos (proto-loader los saltea en el loop de
  defaults) y el campo virtual `payload` de `oneofs: true` no se emite.
- **`conduit:togglePlugin`:** el cliente JS mandaba `{ plugin_id, enabled }` y el
  proto espera `enable` (proto-loader descartaba `enabled`); el port manda
  `enable`, que es lo que lee el daemon.
- **`conduit:updateSettings`:** ya no aplica el corrector ortográfico nativo de
  Electron (`session.setSpellCheckerLanguages`); en Tauri/WebKit el spellcheck
  es del motor y no hay API equivalente.
- **`qr_data_url` en SVG:** data URL `data:image/svg+xml;base64,...` en vez del
  PNG que generaba `qrcode` npm; el renderer lo usa en un `<img src>` y mantiene
  el fallback a `<pre>` con `qr_code`.
- **`conduit:daemon-exit`:** el shell reabre el stream al recibirlo, pero el
  evento sigue sin consumidor en el renderer (`preload.js` nunca lo expuso).
- **Canales de plugins sin portar (T4c):** `conduit:openPath`,
  `conduit:openExternal` (opener), `conduit:fetchLinkPreview` (http + caché LRU
  de 200 + bloqueo de hosts privados), `conduit:showNotification`
  (notificación + click → `conduit:openConversation`), `conduit:flashFrame`
  (sin equivalente directo, ver L4), `conduit:saveVoiceNote` (transcodificación
  con `ffmpeg`; el envoltorio binario del shim ya está listo) y
  `getPathForFile` (que no es canal).
- **`conduit:saveAttachmentAs`:** la lógica pura está portada en
  `src/save_attachment.rs` y su dependencia gRPC (`downloadAttachment`,
  `getSettings`) ya existe en T4b, pero el cableado del canal queda para T4c.
- **Self-update real:** los canales del updater devuelven las formas de
  Electron; con un empaquetado que soporte self-update (`win32-nsis`, `darwin`,
  `appimage`) responden error porque el backend firmado de Tauri (plugin updater
  + endpoints + firma) es parte de T5. En dev/NixOS `selfUpdateSupported` es
  `false`, igual que en Electron.
- **`isPackaged` en Tauri:** se aproxima con `!cfg!(debug_assertions)`; un
  `cargo build --release` sin empaquetar se reporta como empaquetado. El
  empaquetado real es T5.
- **Adjuntos elegidos por el usuario (`pickFiles`):** se autorizan por sesión
  (grant por archivo en `MediaGrantState`), no se copian ni persisten entre
  reinicios; si el archivo se mueve o borra, responde 404. Los grants no se
  revocan (viven lo que vive el proceso).
- **`conduit:saveTempAttachment`:** escribe en `conduit-paste-*` sin limpieza
  posterior (igual que Electron, que tampoco borraba esos directorios).
- **Renderer (`gui/src/app.js`) sin cambios:** sigue emitiendo
  `local-media://<percent-encoded>`; la reescritura es shell-side
  (`shim/local-media-url.js`). Un follow-up posible es que el renderer emita
  directamente `local-media://localhost/<path>`; hoy no hace falta.
- **Cobertura del rewrite de `local-media://`:** parchea `innerHTML`, setters
  `src`/`poster`, `setAttribute` e `insertAdjacentHTML`. Una URL armada en CSS
  (`url(local-media://…)`) o en `fetch()` no pasa por esas superficies; el
  renderer no las usa hoy (todas las emisiones son atributos `src` en
  `innerHTML`).
- **Pegado de archivos por `clipboard`/drag&drop:** el pegado sin path usa
  `saveTempAttachment` (ya soportado vía envoltorio binario); `getPathForFile`
  sigue lanzando `unimplemented_method: getPathForFile` y el renderer degrada a
  `file.path` (que en Tauri no existe), así que el drop de archivos con path
  queda pendiente del port de diálogo/fs de Tauri (T4c).
- `conduit:getDaemonInfo`, `conduit:restartDaemon` y `conduit:restartApp` son T3
  y están implementados (sidecar en `src/daemon.rs`). `conduit:getStatus` es
  T4b (respuesta gRPC) y está implementado en `src/grpc.rs`.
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
- **`conduit:restartApp` responde antes de relanzar:** en Electron
  `app.relaunch()` + `app.exit(0)` ocurría antes de resolver el invoke (el
  renderer solía ver el rechazo); acá se responde `{ success: true }` y 50 ms
  después se llama `AppHandle::restart()`. La reconexión gRPC tras
  `restartDaemon` (`connectGrpc()` en `main.js:247`) quedó resuelta en T4b
  (`grpc::start_event_stream`).
- **T3 — `conduit:daemon-exit`:** el shell emite el evento con `{ code, signal }`
  igual que Electron, pero `preload.js` nunca expuso un método para escucharlo;
  sigue sin consumidor en el renderer.
- **Transporte binario:** resuelto en T4 con el envoltorio
  `{ __conduit_binary__: <base64> }` del shim + `io::decode_binary_value`
  (`saveTempAttachment`). `saveVoiceNote` todavía no está implementado como
  canal.
- `local-media://` responde archivos completos sin `Range`/streaming: el cuerpo
  completo se lee en memoria con cota de `MAX_MEDIA_BYTES` (64 MiB) y lo que
  exceda la cota responde 404. Sin `Range` no hay seeking en audio/video largos
  (se valida en T5).
- `local-media://` sirve desde `$HOME/.local/share/conduit/media`, los staging
  `conduit-paste-*`/`conduit-voice-*` del directorio temporal y los grants por
  archivo de `conduit:pickFiles` (T4). Cualquier otro path sigue respondiendo
  404.
- **Gap de URL de `local-media://`: cerrado en T4** (ver «Qué agrega T4»). El
  handler acepta `local-media://localhost/<path>` (forma válida para
  `http::Uri`) y el shim reescribe la forma que emite el renderer; las
  mayúsculas del path se preservan (tests en `local_media.rs`).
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
