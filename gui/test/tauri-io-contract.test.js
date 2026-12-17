// Contrato de los canales de I/O del shell Tauri (T4, parte shell-side):
// `updater-guard.js` y la lógica pura de `save-attachment.js` están portados,
// `conduit:pickFiles` y `conduit:saveTempAttachment` están cableados por el
// dispatcher único, y el shim manda binarios por el IPC JSON como envoltorio
// base64. T4b suma los canales gRPC (`Action::Grpc` → `src/grpc.rs`) y deja
// sólo los canales no-gRPC para T4c.
//
// El comportamiento de Rust lo pinnean los tests `#[cfg(test)]` (cargo test);
// acá se verifica el contrato que sostiene Node: strings exactos de main.js /
// updater-guard.js / save-attachment.js presentes en el port, formas de
// respuesta, ruteo y el envoltorio binario del shim.
const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const RUST_DIR = path.join(GUI_DIR, 'src-tauri', 'src');
const SHIM_PATH = path.join(GUI_DIR, 'src-tauri', 'shim', 'conduit-shim.js');
const CHANNELS_PATH = path.join(GUI_DIR, 'src-tauri', 'shim', 'channels.json');

function makeTransport() {
  const calls = [];
  return {
    calls,
    invoke(command, payload) {
      calls.push([command, payload]);
      return Promise.resolve(null);
    },
    listen() {
      return Promise.resolve(() => {});
    },
  };
}

async function run() {
  console.log('--- TEST CONTRATO I/O SHELL TAURI (T4) ---');
  const { check, finish } = createChecker();

  const files = {
    main: path.join(GUI_DIR, 'main.js'),
    updaterGuardJs: path.join(GUI_DIR, 'updater-guard.js'),
    saveAttachmentJs: path.join(GUI_DIR, 'save-attachment.js'),
    updaterRs: path.join(RUST_DIR, 'updater.rs'),
    ioRs: path.join(RUST_DIR, 'io.rs'),
    saveAttachmentRs: path.join(RUST_DIR, 'save_attachment.rs'),
    localMediaRs: path.join(RUST_DIR, 'local_media.rs'),
    dispatcherRs: path.join(RUST_DIR, 'dispatcher.rs'),
    mainRs: path.join(RUST_DIR, 'main.rs'),
  };
  const missing = Object.entries(files)
    .filter(([, file]) => !fs.existsSync(file))
    .map(([name]) => name);
  check('existen los módulos Rust y los JS de referencia', missing.length === 0, missing.join(','));
  if (missing.length > 0) {
    finish();
    return;
  }

  const source = {};
  for (const [name, file] of Object.entries(files)) {
    source[name] = fs.readFileSync(file, 'utf8');
  }
  const channels = JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8'));
  // Canales `t4-io` no-gRPC que quedan para T4c.
  const PENDING_T4C = [
    'conduit:saveAttachmentAs',
    'conduit:saveVoiceNote',
    'conduit:openPath',
    'conduit:openExternal',
    'conduit:fetchLinkPreview',
    'conduit:showNotification',
    'conduit:flashFrame',
  ];

  // 1. updater-guard.js → updater.rs: mismos modos de empaquetado y mensajes.
  const packagingModes = [
    'dev',
    'win32-portable',
    'win32-nsis',
    'darwin',
    'archive',
    'nix-appimage',
    'appimage-readonly',
    'appimage',
    'unknown',
  ];
  const missingModes = packagingModes.filter(
    (mode) => !source.updaterGuardJs.includes(`'${mode}'`) || !source.updaterRs.includes(`"${mode}"`)
  );
  check('updater.rs conserva todos los packagingMode de updater-guard.js', missingModes.length === 0, missingModes.join(','));
  check(
    'updater.rs conserva la variable APPIMAGE y PORTABLE_EXECUTABLE_DIR',
    source.updaterGuardJs.includes('APPIMAGE') &&
      source.updaterRs.includes('APPIMAGE') &&
      source.updaterGuardJs.includes('PORTABLE_EXECUTABLE_DIR') &&
      source.updaterRs.includes('PORTABLE_EXECUTABLE_DIR')
  );
  check(
    'updater.rs conserva los mensajes exactos de main.js del updater',
    source.main.includes('No downloaded update ready to install') &&
      source.updaterRs.includes('No downloaded update ready to install'),
    'falta No downloaded update ready to install'
  );

  // 2. save-attachment.js → save_attachment.rs: mensaje exacto y helpers.
  check(
    'save_attachment.rs conserva el mensaje exacto "No se pudo descargar el archivo"',
    source.saveAttachmentJs.includes('No se pudo descargar el archivo') &&
      source.saveAttachmentRs.includes('No se pudo descargar el archivo')
  );
  check(
    'save_attachment.rs conserva expand_home y default_save_path con los mismos flags ~',
    source.saveAttachmentRs.includes('pub fn expand_home') &&
      source.saveAttachmentRs.includes('pub fn default_save_path') &&
      source.saveAttachmentJs.includes("dir === '~'") &&
      source.saveAttachmentJs.includes("'~/'")
  );
  check(
    'save_attachment.rs conserva las claves canceled/path/error de las respuestas',
    ['canceled', 'path', 'error'].every(
      (key) => source.saveAttachmentRs.includes(`"${key}"`) && source.saveAttachmentJs.includes(key)
    )
  );

  // 3. pickFiles / saveTempAttachment: strings exactos y cableado shell-side.
  check(
    'io.rs conserva el título "Attach files" del diálogo de pickFiles',
    source.main.includes("'Attach files'") && source.ioRs.includes('"Attach files"')
  );
  check(
    'io.rs conserva el prefijo de staging conduit-paste- de main.js',
    source.main.includes("'conduit-paste-'") &&
      source.ioRs.includes('"conduit-paste-"') &&
      source.localMediaRs.includes('"conduit-paste-"')
  );
  check(
    'io.rs conserva el nombre por defecto pasted-file de main.js',
    source.main.includes("'pasted-file'") && source.ioRs.includes('"pasted-file"')
  );
  check(
    'io.rs conserva la forma { path, name, size } del payload de pickFiles',
    /json!\(\{[\s\S]{0,120}"path"[\s\S]{0,120}"name"[\s\S]{0,120}"size"/.test(source.ioRs)
  );
  check(
    'io.rs registra los paths elegidos como grants de local-media',
    /state\.grant\(/.test(source.ioRs) && /MediaGrantState/.test(source.ioRs)
  );
  check(
    'main.rs registra MediaGrantState y el plugin de diálogo',
    /manage\(local_media::MediaGrantState::default\(\)\)/.test(source.mainRs) &&
      /plugin\(tauri_plugin_dialog::init\(\)\)/.test(source.mainRs)
  );
  check(
    'main.rs pasa los grants al handler de local-media://',
    /try_state::<local_media::MediaGrantState>/.test(source.mainRs) &&
      /local_media::handle_request_with_grants/.test(source.mainRs)
  );

  // 4. Los canales implementados en T4 se rutean por el dispatcher único.
  const expectedRoutes = {
    'conduit:pickFiles': 'IoPickFiles',
    'conduit:saveTempAttachment': 'IoSaveTempAttachment',
    'conduit:getAppInfo': 'IoGetAppInfo',
    'conduit:checkAppUpdate': 'IoCheckAppUpdate',
    'conduit:downloadAppUpdate': 'IoDownloadAppUpdate',
    'conduit:installAppUpdate': 'IoInstallAppUpdate',
  };
  const badRoutes = Object.entries(expectedRoutes).filter(([channel, action]) => {
    const pattern = new RegExp(`"${channel}"\\s*=>\\s*Action::${action}\\b`);
    return !pattern.test(source.dispatcherRs) || channels.owners[channel] !== 't4-io';
  });
  check(
    'dispatcher.rs rutea los canales t4-io implementados a Action::Io*',
    badRoutes.length === 0,
    badRoutes.map(([channel]) => channel).join(',')
  );

  // T4b: los canales gRPC propios se rutean a `Action::Grpc` (los canales de
  // evento de `channels.json` no son métodos del contrato).
  const grpcChannels = Object.entries(channels.owners)
    .filter(([channel, owner]) => owner === 't4-io' && channels.methods && Object.values(channels.methods).some((entry) => entry.channel === channel))
    .map(([channel]) => channel)
    .filter((channel) => !(channel in expectedRoutes) && !PENDING_T4C.includes(channel));
  const badGrpcRoutes = grpcChannels.filter((channel) => {
    const pattern = new RegExp(`"${channel}"\\s*=>\\s*Action::Grpc\\b`);
    return !pattern.test(source.dispatcherRs);
  });
  check(
    'dispatcher.rs rutea los canales gRPC del cliente a Action::Grpc (T4b)',
    badGrpcRoutes.length === 0,
    badGrpcRoutes.join(',')
  );
  check(
    'el port gRPC cubre los 38 canales gRPC del contrato',
    grpcChannels.length === 38,
    `canales=${grpcChannels.length}`
  );

  // T4c: los canales no-gRPC siguen sin ruta propia (responden
  // `unimplemented_channel`).
  const leakedRoutes = PENDING_T4C.filter((channel) =>
    new RegExp(`"${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*=>\\s*Action::(?!Unimplemented)`).test(
      source.dispatcherRs
    )
  );
  check(
    'los canales t4-io sin port todavía no tienen ruta propia (T4c)',
    leakedRoutes.length === 0,
    leakedRoutes.join(',')
  );

  // 5. Envoltorio binario del shim: ArrayBuffer/vistas → { __conduit_binary__: base64 }.
  const shim = require(SHIM_PATH);
  check(
    'el shim exporta encodeBinaryValue para el envoltorio binario',
    typeof shim.encodeBinaryValue === 'function'
  );
  if (typeof shim.encodeBinaryValue === 'function') {
    const buffer = new Uint8Array([104, 105, 0, 255]).buffer;
    const expected = Buffer.from([104, 105, 0, 255]).toString('base64');
    const encodedBuffer = shim.encodeBinaryValue(buffer);
    check(
      'encodeBinaryValue envuelve un ArrayBuffer como base64 estándar',
      encodedBuffer && encodedBuffer.__conduit_binary__ === expected,
      JSON.stringify(encodedBuffer)
    );
    const encodedView = shim.encodeBinaryValue(new Uint8Array([104, 105, 0, 255]));
    check(
      'encodeBinaryValue acepta vistas tipadas (Uint8Array)',
      encodedView && encodedView.__conduit_binary__ === expected,
      JSON.stringify(encodedView)
    );
    const encodedSlice = shim.encodeBinaryValue(new Uint8Array([1, 2, 3, 4]).subarray(1, 3));
    check(
      'encodeBinaryValue respeta byteOffset/byteLength de la vista',
      encodedSlice && encodedSlice.__conduit_binary__ === Buffer.from([2, 3]).toString('base64'),
      JSON.stringify(encodedSlice)
    );
    check(
      'encodeBinaryValue no toca strings, objetos ni null',
      shim.encodeBinaryValue('texto') === null &&
        shim.encodeBinaryValue({ a: 1 }) === null &&
        shim.encodeBinaryValue(null) === null &&
        shim.encodeBinaryValue(undefined) === null
    );

    const transport = makeTransport();
    const api = shim.createConduitAPI(transport);
    api.saveTempAttachment(buffer, 'note.txt');
    const call = transport.calls[transport.calls.length - 1];
    check(
      'saveTempAttachment despacha el buffer envuelto y el nombre por el canal conduit:saveTempAttachment',
      call[0] === 'conduit' &&
        call[1].channel === 'conduit:saveTempAttachment' &&
        call[1].args[0].__conduit_binary__ === expected &&
        call[1].args[1] === 'note.txt',
      JSON.stringify(call)
    );
    api.saveVoiceNote(new Uint8Array([1, 2]), 'audio/webm');
    const voiceCall = transport.calls[transport.calls.length - 1];
    check(
      'saveVoiceNote también manda el binario envuelto',
      voiceCall[1].channel === 'conduit:saveVoiceNote' &&
        voiceCall[1].args[0].__conduit_binary__ === Buffer.from([1, 2]).toString('base64') &&
        voiceCall[1].args[1] === 'audio/webm',
      JSON.stringify(voiceCall)
    );
  }

  // 6. La clave del envoltorio coincide entre shim y Rust.
  check(
    'io.rs decodifica la misma clave de envoltorio que manda el shim',
    source.ioRs.includes('pub const BINARY_ENVELOPE_KEY: &str = "__conduit_binary__"')
  );
  const shimSource = fs.readFileSync(SHIM_PATH, 'utf8');
  check(
    'conduit-shim.js usa __conduit_binary__ como clave del envoltorio',
    shimSource.includes('__conduit_binary__')
  );

  finish();
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
