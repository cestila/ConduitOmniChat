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

## Archivos

| Ruta | Qué es |
| --- | --- |
| `Cargo.toml` / `build.rs` | Crate `conduit-shell` (binario) con `tauri` y `tauri-build` v2. |
| `src/main.rs` | Arranque: registra el comando `conduit` y construye la ventana `main` con el initialization script del shim. |
| `src/dispatcher.rs` | Tabla de ruteo por canal (dueños `t2-window` / `t3-daemon` / `t4-io`) y script de inicialización. |
| `shim/channels.json` | **Fuente única versionada** del mapa método→canal→aridad→dueño. La consumen el shim JS y el dispatcher Rust (`include_str!`). |
| `shim/conduit-shim.js` | Shim de `window.conduitAPI`; cargable en Node (`require`) y autoinstalable en la webview. |
| `tauri.conf.json` | Config v2: ventana `main` con `create: false` (la crea Rust para poder inyectar el initialization script), `withGlobalTauri: true`, `frontendDist: "../src"`, `dragDropEnabled: false`. |
| `capabilities/default.json` | Permisos de la ventana `main`: `core:default` (eventos del núcleo). |
| `icons/icon.png` | Icono placeholder de 128×128 (tauri-codegen exige `icons/icon.png`; el branding final es T5). |
| `shell.nix` | Entorno de desarrollo (cargo, rustc, pkg-config, webkit2gtk-4_1, gtk3, libsoup_3, librsvg, glib, openssl). |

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

## Tests

El contrato JS se verifica sin tocar Rust:

```sh
cd gui && node test/tauri-shim-contract.test.js
```

También corre al final de `cd gui && npm test`. El test comprueba, a través del
módulo `shim/conduit-shim.js`:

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
- `local-media://` (`gui/src/app.js:5776`) queda sin handler hasta T4 (asset
  protocol).
- `MediaRecorder`/`getUserMedia` (permiso en Rust + `enable-media-stream`) y la
  validación de MIME en WebKitGTK son T2b.
- `dragDropEnabled: false` reproduce el drag&drop HTML5 de Electron; el pegado de
  archivos y el drop se validan en T2b.
- `bundle.active: false`: el empaquetado (flake, `binaries.nix`, release) es T5.
