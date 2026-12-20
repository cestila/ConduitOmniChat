// Contrato del port gRPC del shell Tauri (T4b): `gui/conduit-client.js` (496
// líneas) pasa a `gui/src-tauri/src/grpc.rs` usando el mismo
// `sdk/proto/conduit.proto`, el dispatcher único (`Action::Grpc`) y el evento
// Tauri `conduit:event` que ya escucha `shim/conduit-shim.js`.
//
// El comportamiento de Rust lo pinnean los tests `#[cfg(test)]` de `grpc.rs`
// (cargo test: endpoint, formato de errores grpc-js, forma JSON tipo
// proto-loader, schedule de reconexión, args por defecto); acá se verifica el
// contrato que sostiene Node: strings exactos de `gui/main.js` y
// `gui/conduit-client.js` (retirados en T5b, pineados acá) presentes en el
// port, cobertura de todos los RPC, cableado del stream/reconexión y rutas del
// dispatcher.
const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const RUST_DIR = path.join(GUI_DIR, 'src-tauri', 'src');
const SHIM_PATH = path.join(GUI_DIR, 'src-tauri', 'shim', 'conduit-shim.js');
const CHANNELS_PATH = path.join(GUI_DIR, 'src-tauri', 'shim', 'channels.json');

// RPC que el cliente Electron (`gui/conduit-client.js`, retirado en T5b) usaba:
// 38 unary + `StreamEvents`. Lista congelada para pinnear la cobertura del port
// sin depender del JS borrado (el service ConduitService del proto tiene 43 RPC;
// el cliente nunca llamó a MergeContacts, SplitChannel, SetContactIdentity ni
// FindContactsByIdentity, retirados en el rediseño de identidad).
const RPC_NAMES = [
  'AddAccount', 'AddGroupMember', 'CheckUpdates', 'ClickButton', 'ConnectAccount',
  'DeleteMessage', 'DisconnectAccount', 'DownloadAttachment', 'EditMessage',
  'GetConversationDetails', 'GetMessages', 'GetPinnedMessages', 'GetSettings',
  'GetStatus', 'InstallPlugin', 'LeaveGroup', 'ListAccounts', 'ListContacts',
  'ListConversations', 'ListPlugins', 'MarkConversationRead', 'MarkPluginsSeen',
  'PinMessage', 'RemoveAccount', 'RemoveGroupMember', 'RenameContact',
  'SearchDirectory', 'SearchMessages', 'SendMessage', 'SendReaction', 'SendVote',
  'SetGroupMemberRole', 'StartChat', 'StreamEvents', 'SyncContacts', 'TogglePlugin',
  'UninstallPlugin', 'UpdatePlugin', 'UpdateSettings',
];

function run() {
  console.log('--- TEST CONTRATO CLIENTE gRPC TAURI (T4b) ---');
  const { check, finish } = createChecker();

  const files = {
    app: path.join(GUI_DIR, 'src', 'app.js'),
    grpcRs: path.join(RUST_DIR, 'grpc.rs'),
    dispatcherRs: path.join(RUST_DIR, 'dispatcher.rs'),
    mainRs: path.join(RUST_DIR, 'main.rs'),
    buildRs: path.join(GUI_DIR, 'src-tauri', 'build.rs'),
    cargoToml: path.join(GUI_DIR, 'src-tauri', 'Cargo.toml'),
    proto: path.join(GUI_DIR, '..', 'sdk', 'proto', 'conduit.proto'),
  };
  const missing = Object.entries(files)
    .filter(([, file]) => !fs.existsSync(file))
    .map(([name]) => name);
  check('existen los módulos Rust y el proto de referencia', missing.length === 0, missing.join(','));
  if (missing.length > 0) {
    finish();
    return;
  }

  const source = {};
  for (const [name, file] of Object.entries(files)) {
    source[name] = fs.readFileSync(file, 'utf8');
  }
  const channels = JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8'));

  // 1. El contrato es el proto del repo y el codegen corre en build.rs.
  check(
    'build.rs compila el mismo sdk/proto/conduit.proto que cargaba conduit-client.js',
    source.buildRs.includes('../../sdk/proto/conduit.proto') &&
      source.buildRs.includes('tonic_build') &&
      source.buildRs.includes('conduit_descriptor.bin')
  );
  check(
    'grpc.rs incluye el proto generado y el descriptor set',
    source.grpcRs.includes('tonic::include_proto!("conduit.v1")') &&
      source.grpcRs.includes('include_file_descriptor_set!("conduit_descriptor")')
  );
  check(
    'Cargo.toml declara tonic/prost/prost-reflect/tokio/qrcode',
    ['tonic', 'prost', 'prost-reflect', 'tokio', 'qrcode'].every((dep) =>
      new RegExp(`^${dep} = `, 'm').test(source.cargoToml)
    )
  );

  // 2. Todos los RPC del contrato congelado tienen su path gRPC en grpc.rs.
  const uniqueRpcs = [...new Set(RPC_NAMES)].sort();
  check(
    'conduit-client.js usa 39 RPC (38 unary + StreamEvents)',
    uniqueRpcs.length === 39,
    `rpcs=${uniqueRpcs.length}`
  );
  const missingRpcs = uniqueRpcs.filter(
    (rpc) => rpc === 'StreamEvents' ? !source.grpcRs.includes('/conduit.v1.ConduitService/StreamEvents') : !source.grpcRs.includes(`/conduit.v1.ConduitService/${rpc}"`)
  );
  check(
    'grpc.rs llama a los 39 RPC del cliente gRPC',
    missingRpcs.length === 0,
    missingRpcs.join(',')
  );
  const serviceBlock = source.proto.slice(
    source.proto.indexOf('service ConduitService'),
    source.proto.indexOf('service PluginService')
  );
  const protoRpcs = new Set([...serviceBlock.matchAll(/rpc ([A-Za-z]+)\(/g)].map((m) => m[1]));
  const missingInProto = uniqueRpcs.filter((rpc) => !protoRpcs.has(rpc));
  check(
    'los 39 RPC portados existen en el service ConduitService de sdk/proto/conduit.proto',
    missingInProto.length === 0,
    missingInProto.join(',')
  );

  // 3. Mensajes de error exactos de main.js/conduit-client.js (retirados en T5b).
  check(
    'se conserva el mensaje "Cliente RPC no inicializado" de getStatus',
    source.grpcRs.includes('pub const GET_STATUS_NOT_INITIALIZED_MESSAGE: &str = "Cliente RPC no inicializado"')
  );
  check(
    'se conserva el mensaje "RPC client not initialized" de los canales de plugins',
    source.grpcRs.includes('pub const RPC_NOT_INITIALIZED_MESSAGE: &str = "RPC client not initialized"')
  );
  check(
    'se conserva la respuesta { error, healthy: false } de getStatus',
    /pub fn get_status_failure\(message: &str\) -> Value \{\s*json!\(\{ "error": message, "healthy": false \}\)/.test(source.grpcRs)
  );
  check(
    'los errores gRPC se formatean como grpc-js ("<code> <CODE_NAME>: <detalle>")',
    source.grpcRs.includes('format!(\n        "{} {}: {}"') ||
      /format!\(\s*"\{\} \{\}: \{\}"/.test(source.grpcRs)
  );
  check(
    'se conserva el prefijo de warning del stream ("gRPC Stream notice:")',
    source.grpcRs.includes('pub const STREAM_NOTICE_PREFIX: &str = "gRPC Stream notice:"')
  );

  // 4. Rellenos por canal equivalentes a los catch de main.js.
  check(
    'markConversationRead devuelve { success: false } en error',
    /"conduit:markConversationRead"[\s\S]{0,900}json!\(\{ "success": false \}\)/.test(source.grpcRs)
  );
  check(
    'getSettings devuelve {} en error',
    /"conduit:getSettings"[\s\S]{0,700}json!\(\{\}\)/.test(source.grpcRs)
  );
  const emptyListFallbacks = ['listConversations', 'getMessages', 'getPinnedMessages', 'searchMessages', 'listAccounts', 'listPlugins', 'listContacts'];
  const missingFallbacks = emptyListFallbacks.filter(
    (channel) => !new RegExp(`fallback_empty_list\\("${channel}", &err\\)`).test(source.grpcRs)
  );
  check(
    'los canales de listas caen a [] en error como main.js',
    missingFallbacks.length === 0,
    missingFallbacks.join(',')
  );
  const propagated = ['sendMessage', 'sendReaction', 'sendVote', 'clickButton', 'editMessage', 'deleteMessage', 'pinMessage', 'updateSettings', 'downloadAttachment'];
  const missingPropagated = propagated.filter(
    (channel) => !new RegExp(`logged_error\\("${channel}", &err\\)`).test(source.grpcRs)
  );
  check(
    'los canales que re-lanzaban el error lo siguen propagando',
    missingPropagated.length === 0,
    missingPropagated.join(',')
  );

  // 5. Desenvuelo de respuestas como conduit-client.js (response.message, etc.).
  check(
    'sendMessage/sendLocation/sendSharedContact/editMessage/sendPoll devuelven response.message',
    /optional_message_to_json\("conduit\.v1\.ProtoMessage", &response\.message\)/.test(source.grpcRs) &&
      (source.grpcRs.match(/optional_message_to_json\("conduit\.v1\.ProtoMessage", &response\.message\)/g) || []).length === 5
  );
  check(
    'downloadAttachment devuelve response.attachment',
    source.grpcRs.includes('optional_message_to_json("conduit.v1.ProtoAttachment", &response.attachment)')
  );
  check(
    'startChat devuelve response.conversation y renameContact response.contact',
    source.grpcRs.includes('optional_message_to_json("conduit.v1.ProtoConversation", &response.conversation)') &&
      source.grpcRs.includes('optional_message_to_json("conduit.v1.ProtoContact", &response.contact)')
  );
  check(
    'listConversations/getMessages/listContacts/listPlugins devuelven su lista',
    ['ProtoConversation', 'ProtoMessage', 'ProtoContact', 'ProtoPluginInfo'].every((name) =>
      source.grpcRs.includes(`message_list_to_json("conduit.v1.${name}"`)
    )
  );
  check(
    'listAccounts/connectAccount agregan qr_data_url como main.js',
    source.grpcRs.includes('with_qr_data_url') &&
      /"conduit:listAccounts"[\s\S]{0,600}accounts_to_json/.test(source.grpcRs) &&
      /"conduit:connectAccount"[\s\S]{0,700}with_qr_data_url/.test(source.grpcRs)
  );

  // 6. Forma JSON tipo proto-loader y args por defecto.
  check(
    'la serialización usa nombres proto (snake_case), enums por nombre y defaults',
    /SerializeOptions::new\(\)\s*\.use_proto_field_name\(true\)\s*\.skip_default_fields\(false\)/.test(source.grpcRs) &&
      !source.grpcRs.includes('.use_enum_numbers(true)')
  );
  check(
    'sendMessage mapea adjuntos con los fallbacks path/file_path, name/file_name, mime/mime_type, size/file_size',
    ['"path", "file_path"', '"name", "file_name"', '"mime", "mime_type"', '"size", "file_size"'].every((pair) =>
      source.grpcRs.includes(pair)
    )
  );
  check(
    'los defaults de listConversations/getMessages son 50/0 y 50/""',
    source.grpcRs.includes('arg_i32(args, 0, 50)') &&
      source.grpcRs.includes('arg_i32(args, 1, 0)') &&
      source.grpcRs.includes('arg_i32(args, 1, 50)')
  );

  // 7. Eventos: StreamEvents → evento Tauri `conduit:event` que ya escucha el shim.
  const shimSource = fs.readFileSync(SHIM_PATH, 'utf8');
  check(
    'el shim escucha conduit:event para onEvent',
    channels.events.onEvent === 'conduit:event' &&
      source.grpcRs.includes('pub const EVENT_NAME: &str = "conduit:event"') &&
      /app\.emit\(EVENT_NAME/.test(source.grpcRs) &&
      shimSource.includes('data.events')
  );
  check(
    'el payload del evento es el EventEnvelope con la forma que consume app.js',
    /pub fn envelope_to_json\(envelope: &proto::EventEnvelope\)/.test(source.grpcRs) &&
      source.grpcRs.includes('message_to_json("conduit.v1.EventEnvelope", envelope)') &&
      source.app.includes('window.conduitAPI.onEvent(')
  );
  check(
    'StreamEvents se abre sin filtro (event_types vacío) como el cliente JS',
    /proto::StreamEventsRequest \{\s*event_types: Vec::new\(\),?\s*\}/.test(source.grpcRs)
  );

  // 8. Reconexión: restartDaemon, daemon-exit y schedule acotado sin busy loop.
  check(
    'dispatcher.rs reinicia el stream tras conduit:restartDaemon exitoso',
    /Action::DaemonRestart => \{[\s\S]{0,500}daemon::handle_restart_daemon[\s\S]{0,500}grpc::start_event_stream/.test(
      source.dispatcherRs
    )
  );
  check(
    'main.rs reabre el stream cuando el daemon sale (conduit:daemon-exit)',
    /conduit:daemon-exit[\s\S]{0,400}grpc::handle_daemon_exit/.test(source.mainRs) &&
      /pub fn handle_daemon_exit\(app: &AppHandle\)/.test(source.grpcRs)
  );
  check(
    'main.rs arranca el stream tras el arranque del daemon y lo corta en RunEvent::Exit',
    /grpc::start_event_stream\(&stream_handle\)/.test(source.mainRs) &&
      /grpc::stop_event_stream\(app_handle\)/.test(source.mainRs) &&
      /app\.manage\(grpc::EventStreamState::default\(\)\)/.test(source.mainRs)
  );
  check(
    'el backoff de reconexión es acotado y nunca 0 (sin busy loop)',
    source.grpcRs.includes('pub const RECONNECT_DELAYS_MS: [u64; 5] = [500, 1000, 2000, 4000, 5000];') &&
      source.grpcRs.includes('pub fn should_reconnect(code: Code) -> bool {\n    code != Code::Cancelled\n}')
  );
  check(
    'el loop del stream duerme entre reintentos y cancela con la señal',
    /cancelled_or_sleep\(&mut cancel, schedule\.next_delay\(\)\)\.await/.test(source.grpcRs) &&
      /schedule\.reset\(\)/.test(source.grpcRs)
  );

  // 9. Los canales no-gRPC de T4c ya tienen ruta propia (no pasan por el cliente
  //    gRPC) y el dispatcher conserva el fallback `unimplemented_channel`.
  const t4cActions = {
    'conduit:saveAttachmentAs': 'IoSaveAttachmentAs',
    'conduit:saveVoiceNote': 'IoSaveVoiceNote',
    'conduit:openPath': 'IoOpenPath',
    'conduit:openExternal': 'IoOpenExternal',
    'conduit:fetchLinkPreview': 'IoFetchLinkPreview',
    'conduit:showNotification': 'IoShowNotification',
    'conduit:flashFrame': 'IoFlashFrame',
  };
  const routedT4c = Object.entries(t4cActions).filter(([channel, action]) => {
    const arm = new RegExp(`"${channel}"\\s*=>\\s*Action::${action}\\b`);
    const grpcArm = new RegExp(`"${channel}"\\s*=>\\s*Action::Grpc\\b`);
    return !arm.test(source.dispatcherRs) || grpcArm.test(source.dispatcherRs);
  });
  check(
    'los canales no-gRPC de T4c rutean a su Action::Io* y no a Action::Grpc',
    routedT4c.length === 0 && source.dispatcherRs.includes('Action::Unimplemented => Err(unimplemented_message(channel))'),
    routedT4c.map(([channel]) => channel).join(',')
  );
  check(
    'grpc.rs rechaza canales que no son gRPC con unimplemented_channel',
    /other => Err\(crate::dispatcher::unimplemented_message\(other\)\)/.test(source.grpcRs)
  );

  finish();
}

run();
