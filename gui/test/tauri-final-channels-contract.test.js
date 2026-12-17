// Contrato de los canales no-gRPC restantes (T4c): `saveAttachmentAs`,
// `saveVoiceNote`, `openPath`, `openExternal`, `fetchLinkPreview`,
// `showNotification`, `flashFrame` y el helper `getPathForFile`.
//
// El comportamiento de Rust lo pinnean los tests `#[cfg(test)]` (cargo test);
// acá se verifica el contrato que sostiene Node: que ningún método de
// `window.conduitAPI` quede sin ruta en el dispatcher, que cada canal tenga su
// handler, los strings exactos de `gui/main.js` presentes en los ports, las
// dependencias declaradas, el cableado de plugins en `main.rs` y el límite
// documentado de `getPathForFile`.
const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const TAURI_DIR = path.join(GUI_DIR, 'src-tauri');
const RUST_DIR = path.join(TAURI_DIR, 'src');
const SHIM_PATH = path.join(TAURI_DIR, 'shim', 'conduit-shim.js');
const CHANNELS_PATH = path.join(TAURI_DIR, 'shim', 'channels.json');

const MODULES = ['opener.rs', 'notifications.rs', 'link_preview.rs', 'save_attachment.rs'];

function run() {
  console.log('--- TEST CONTRATO CANALES FINALES TAURI (T4c) ---');
  const { check, finish } = createChecker();

  const files = {
    mainJs: path.join(GUI_DIR, 'main.js'),
    saveAttachmentJs: path.join(GUI_DIR, 'save-attachment.js'),
    appJs: path.join(GUI_DIR, 'src', 'app.js'),
    readme: path.join(TAURI_DIR, 'README.md'),
    cargoToml: path.join(TAURI_DIR, 'Cargo.toml'),
    dispatcherRs: path.join(RUST_DIR, 'dispatcher.rs'),
    grpcRs: path.join(RUST_DIR, 'grpc.rs'),
    ioRs: path.join(RUST_DIR, 'io.rs'),
    mainRs: path.join(RUST_DIR, 'main.rs'),
    saveAttachmentRs: path.join(RUST_DIR, 'save_attachment.rs'),
    shimJs: SHIM_PATH,
  };
  for (const name of MODULES) files[name] = path.join(RUST_DIR, name);

  const missing = Object.entries(files)
    .filter(([, file]) => !fs.existsSync(file))
    .map(([name]) => name);
  check('existen los módulos Rust y los JS de referencia de T4c', missing.length === 0, missing.join(','));
  if (missing.length > 0) {
    finish();
    return;
  }

  const source = {};
  for (const [name, file] of Object.entries(files)) {
    source[name] = fs.readFileSync(file, 'utf8');
  }
  for (const module of MODULES) {
    source[module.replace(/\.rs$/, '')] = source[module];
  }
  const channels = JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8'));

  // 1. Ningún método de window.conduitAPI (60 canales) cae a
  //    `unimplemented_channel`: cada canal del mapa tiene ruta y handler.
  const routeArms = new Map();
  for (const match of source.dispatcherRs.matchAll(/"([a-zA-Z0-9:_]+)"\s*=>\s*Action::(\w+)/g)) {
    routeArms.set(match[1], match[2]);
  }
  const methodChannels = Object.values(channels.methods || {}).map((entry) => entry.channel);
  check('el contrato declara los 57 canales de método (57 métodos + 3 eventos + getPathForFile = 61)', methodChannels.length === 57, `canales=${methodChannels.length}`);
  const unrouted = methodChannels.filter((channel) => {
    const action = routeArms.get(channel);
    return !action || action === 'Unimplemented';
  });
  check(
    'todo canal de método tiene ruta propia en dispatcher.rs (ninguno cae a unimplemented_channel)',
    unrouted.length === 0,
    unrouted.join(',')
  );

  const t4cHandlers = {
    'conduit:openPath': ['IoOpenPath', 'opener::handle_open_path'],
    'conduit:openExternal': ['IoOpenExternal', 'opener::handle_open_external'],
    'conduit:fetchLinkPreview': ['IoFetchLinkPreview', 'link_preview::handle_fetch_link_preview'],
    'conduit:saveAttachmentAs': ['IoSaveAttachmentAs', 'save_attachment::handle_save_attachment_as'],
    'conduit:saveVoiceNote': ['IoSaveVoiceNote', 'io::handle_save_voice_note'],
    'conduit:showNotification': ['IoShowNotification', 'notifications::handle_show_notification'],
    'conduit:flashFrame': ['IoFlashFrame', 'notifications::handle_flash_frame'],
  };
  const badWiring = Object.entries(t4cHandlers).filter(([channel, [action, handler]]) => {
    if (routeArms.get(channel) !== action) return true;
    const dispatchArm = new RegExp(`Action::${action}\\s*=>\\s*${handler.replace(/::/g, '::')}\\(`);
    return !dispatchArm.test(source.dispatcherRs);
  });
  check(
    'cada canal de T4c rutea a su acción y su handler (un solo dispatch)',
    badWiring.length === 0,
    badWiring.map(([channel]) => channel).join(',')
  );
  check(
    'dispatcher.rs conserva el fallback unimplemented_channel para canales desconocidos',
    source.dispatcherRs.includes('Action::Unimplemented => Err(unimplemented_message(channel))')
  );

  // 2. Dependencias declaradas.
  const requiredDeps = ['tauri-plugin-opener', 'tauri-plugin-notification', 'reqwest', 'url', 'regex'];
  const missingDeps = requiredDeps.filter((dep) => !new RegExp(`^${dep} = `, 'm').test(source.cargoToml));
  check('Cargo.toml declara opener/notification/reqwest/url/regex', missingDeps.length === 0, missingDeps.join(','));
  check(
    'reqwest usa native-tls (openssl ya está en shell.nix) sin default-features',
    /^reqwest = \{[^\n]*default-features = false[^\n]*native-tls/m.test(source.cargoToml),
    'falta native-tls/default-features=false en reqwest'
  );

  // 3. main.rs registra los plugins y el estado del cache de previews, y limpia
  //    la atención de ventana al recuperar foco (equivalente a flashFrame(false)).
  check(
    'main.rs registra tauri-plugin-opener y tauri-plugin-notification',
    /\.plugin\(tauri_plugin_opener::init\(\)\)/.test(source.mainRs) &&
      /\.plugin\(tauri_plugin_notification::init\(\)\)/.test(source.mainRs)
  );
  check(
    'main.rs administra el cache de link previews (LinkPreviewState)',
    /app\.manage\(link_preview::LinkPreviewState::default\(\)\)/.test(source.mainRs) &&
      /pub struct LinkPreviewState/.test(source.link_preview)
  );
  check(
    'main.rs cancela la atención de ventana al recuperar foco',
    /WindowEvent::Focused\(true\)/.test(source.mainRs) && /request_user_attention\(None\)/.test(source.mainRs)
  );

  // 4. saveAttachmentAs: flujo de save-attachment.js sobre gRPC + diálogo + copia.
  check(
    'save_attachment.rs conserva el mensaje exacto "No se pudo descargar el archivo"',
    source.saveAttachmentJs.includes('No se pudo descargar el archivo') &&
      source.saveAttachmentRs.includes('No se pudo descargar el archivo')
  );
  check(
    'save_attachment.rs implementa el canal con descarga gRPC, getSettings, diálogo y copia',
    /pub fn handle_save_attachment_as/.test(source.saveAttachmentRs) &&
      /download_attachment_blocking/.test(source.saveAttachmentRs) &&
      /get_settings_blocking/.test(source.saveAttachmentRs) &&
      /blocking_save_file\(\)/.test(source.saveAttachmentRs) &&
      /copy_saved_file/.test(source.saveAttachmentRs)
  );
  check(
    'save_attachment.rs conserva las tres formas de respuesta {canceled:true}/{canceled:false,path}/{error}',
    ['canceled', 'path', 'error'].every((key) => source.saveAttachmentRs.includes(`"${key}"`))
  );
  check(
    'grpc.rs expone helpers bloqueantes de descarga y settings para saveAttachmentAs',
    /pub fn download_attachment_blocking/.test(source.grpcRs) &&
      /pub fn get_settings_blocking/.test(source.grpcRs)
  );

  // 5. saveVoiceNote: staging conduit-voice-* y ffmpeg con los mismos argumentos.
  check(
    'main.js y io.rs comparten el prefijo de staging conduit-voice-',
    source.mainJs.includes("'conduit-voice-'") && source.ioRs.includes('"conduit-voice-"')
  );
  check(
    'io.rs conserva los nombres voice-raw-*.webm / voice-note-*.ogg y el MIME Ogg Opus',
    source.mainJs.includes('voice-raw-') &&
      source.mainJs.includes('voice-note-') &&
      source.ioRs.includes('voice-raw-') &&
      source.ioRs.includes('voice-note-') &&
      source.mainJs.includes('audio/ogg; codecs=opus') &&
      source.ioRs.includes('"audio/ogg; codecs=opus"')
  );
  check(
    'io.rs porta los dos intentos de ffmpeg (copy y libopus 64k)',
    source.mainJs.includes("'-c:a', 'copy'") &&
      source.mainJs.includes("'-c:a', 'libopus'") &&
      source.ioRs.includes('"copy"') &&
      source.ioRs.includes('"libopus"') &&
      source.ioRs.includes('"64k"') &&
      /Command::new\("ffmpeg"\)/.test(source.ioRs)
  );
  check(
    'io.rs conserva el fallback audio/webm y el payload {path,name,mimeType,size}',
    source.ioRs.includes('"audio/webm"') &&
      /"path"/.test(source.ioRs) &&
      /"name"/.test(source.ioRs) &&
      /"mimeType"/.test(source.ioRs) &&
      /"size"/.test(source.ioRs)
  );

  // 6. openPath / openExternal: plugin-opener con la allowlist de main.js.
  check(
    'opener.rs usa tauri-plugin-opener para URLs y paths',
    /use tauri_plugin_opener::OpenerExt;/.test(source.opener) &&
      /open_url\(/.test(source.opener) &&
      /open_path\(/.test(source.opener)
  );
  check(
    'opener.rs conserva la allowlist http/https/mailto de main.js',
    source.mainJs.includes("startsWith('http://')") &&
      source.mainJs.includes("startsWith('mailto:')") &&
      source.mainJs.includes('/^https?:\\/\\//i') &&
      source.opener.includes('"http://"') &&
      source.opener.includes('"https://"') &&
      source.opener.includes('"mailto:"')
  );

  // 7. fetchLinkPreview: mismos límites y errores que main.js.
  check(
    'link_preview.rs conserva el User-Agent exacto de main.js',
    source.mainJs.includes('ConduitOmniChat/1.0 (+link-preview)') &&
      source.link_preview.includes('"ConduitOmniChat/1.0 (+link-preview)"')
  );
  check(
    'link_preview.rs conserva timeout 4000, slice 131072 y tope de cache 200',
    source.mainJs.includes('AbortSignal.timeout(4000)') &&
      source.mainJs.includes('131072') &&
      source.mainJs.includes('linkPreviewCache.size >= 200') &&
      /FETCH_TIMEOUT_MS: u64 = 4000/.test(source.link_preview) &&
      /MAX_HTML_CHARS: usize = 131_072/.test(source.link_preview) &&
      /MAX_CACHE_ENTRIES: usize = 200/.test(source.link_preview)
  );
  check(
    'link_preview.rs conserva los recortes 160/240/80 y la lista de hosts privados',
    source.mainJs.includes('title.slice(0, 160)') &&
      source.mainJs.includes('description.slice(0, 240)') &&
      source.mainJs.includes('siteName.slice(0, 80)') &&
      /MAX_TITLE_CHARS: usize = 160/.test(source.link_preview) &&
      /MAX_DESCRIPTION_CHARS: usize = 240/.test(source.link_preview) &&
      /MAX_SITE_NAME_CHARS: usize = 80/.test(source.link_preview) &&
      source.link_preview.includes('is_private_or_local_host') &&
      source.link_preview.includes('text/html') &&
      source.link_preview.includes('application/xhtml+xml')
  );

  // 8. showNotification / flashFrame.
  check(
    'notifications.rs usa tauri-plugin-notification con el título OmniChat',
    /tauri_plugin_notification::/.test(source.notifications) &&
      /NotificationExt/.test(source.notifications) &&
      source.mainJs.includes("'OmniChat'") &&
      source.notifications.includes('"OmniChat"') &&
      /\.notification\(\)/.test(source.notifications)
  );
  check(
    'flashFrame usa request_user_attention (sin equivalente directo de flashFrame)',
    /request_user_attention\(flash_request/.test(source.notifications) &&
      source.notifications.includes('UserAttentionType::Informational')
  );

  // 9. getPathForFile: límite documentado y renderer intacto.
  const shim = require(SHIM_PATH);
  const transport = {
    calls: [],
    invoke(command, payload) {
      transport.calls.push([command, payload]);
      return Promise.resolve(null);
    },
    listen() {
      return Promise.resolve(() => {});
    },
  };
  const api = shim.createConduitAPI(transport);
  let pathResult = null;
  let pathError = null;
  try {
    pathResult = api.getPathForFile({ name: 'foto.png' });
  } catch (err) {
    pathError = err;
  }
  check(
    'getPathForFile devuelve "" sin lanzar y sin despachar IPC (límite de Tauri)',
    !pathError && pathResult === '' && transport.calls.length === 0,
    pathError ? pathError.message : JSON.stringify(pathResult)
  );
  check(
    'channels.json documenta que getPathForFile no tiene canal IPC',
    !!channels.nonIpcMethods &&
      !!channels.nonIpcMethods.getPathForFile &&
      channels.nonIpcMethods.getPathForFile.arity === 1 &&
      /l.mite|limit/i.test(String(channels.nonIpcMethods.getPathForFile.reason || ''))
  );
  check(
    'el renderer conserva el fallback a saveTempAttachment cuando no hay path',
    /function resolveFilePath\(file\)/.test(source.appJs) &&
      /addFileWithoutPath\(file\)/.test(source.appJs) &&
      source.appJs.includes('file.path || \'\'')
  );

  // 10. Documentación de los límites de T4c en el README del shell.
  check(
    'README documenta T4c, request_user_attention, getPathForFile y ffmpeg',
    source.readme.includes('T4c') &&
      source.readme.includes('request_user_attention') &&
      source.readme.includes('getPathForFile') &&
      source.readme.includes('ffmpeg')
  );
  check(
    'README documenta el gap del click de notificación (conduit:openConversation)',
    source.readme.includes('conduit:openConversation')
  );

  finish();
}

run();
