// Contrato del sidecar del daemon (T3): `gui/daemon-manager.js` se porta a
// `gui/src-tauri/src/daemon.rs` conservando timeouts, defaults y los mensajes
// exactos que ve el usuario, y los canales `t3-daemon` de `shim/channels.json`
// se rutean por el dispatcher genérico (sin segundo dispatcher).
//
// El comportamiento en sí lo pinnean los tests `#[cfg(test)]` de `daemon.rs`
// (cargo test); acá se verifica el contrato que se puede sostener sin Rust: que
// el port existe, que las cadenas salen textualmente del JS y que la tabla de
// dueños quedó cableada.
const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const RUST_DIR = path.join(GUI_DIR, 'src-tauri', 'src');
const DAEMON_RS = path.join(RUST_DIR, 'daemon.rs');
const DISPATCHER_RS = path.join(RUST_DIR, 'dispatcher.rs');
const MAIN_RS = path.join(RUST_DIR, 'main.rs');
const DAEMON_JS = path.join(GUI_DIR, 'daemon-manager.js');
const CHANNELS_PATH = path.join(GUI_DIR, 'src-tauri', 'shim', 'channels.json');

// Mensajes exactos de daemon-manager.js / main.js que el port debe conservar.
const EXACT_MESSAGES = [
  'No se encontró el binario conduitd en las rutas predeterminadas.',
  'Tiempo de espera agotado: conduitd no abrió el puerto ',
  'conduitd finalizó inesperadamente con código ',
  'Error al ejecutar conduitd:',
  'not_owned_or_running',
];

function routesChannel(source, channel, action) {
  const pattern = new RegExp(`"${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*=>\\s*Action::${action}\\b`);
  return pattern.test(source);
}

async function run() {
  console.log('--- TEST CONTRATO SIDECAR DEL DAEMON (T3) ---');
  const { check, finish } = createChecker();

  const missing = [DAEMON_RS, DISPATCHER_RS, MAIN_RS, DAEMON_JS].filter((f) => !fs.existsSync(f));
  check('existen daemon.rs, dispatcher.rs, main.rs y daemon-manager.js', missing.length === 0, missing.join(','));
  if (missing.length > 0) {
    finish();
    return;
  }

  const daemonJs = fs.readFileSync(DAEMON_JS, 'utf8');
  const daemonRs = fs.readFileSync(DAEMON_RS, 'utf8');
  const dispatcherRs = fs.readFileSync(DISPATCHER_RS, 'utf8');
  const mainRs = fs.readFileSync(MAIN_RS, 'utf8');
  const channels = JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8'));

  // 1. Cada mensaje sale del JS original y está en el port con el mismo texto.
  for (const message of EXACT_MESSAGES) {
    check(
      `el mensaje "${message.slice(0, 42)}…" existe en daemon-manager.js y en daemon.rs`,
      daemonJs.includes(message) && daemonRs.includes(message)
    );
  }

  // 2. Timeouts y defaults idénticos a daemon-manager.js.
  const timings = [
    ['puerto 50051', /DEFAULT_PORT:\s*u16\s*=\s*50051/],
    ['host 127.0.0.1', /DEFAULT_HOST:\s*&str\s*=\s*"127\.0\.0\.1"/],
    ['probe 300 ms', /300/],
    ['ready 10_000 ms', /10_000|10000/],
    ['ready interval 150 ms', /150/],
    ['port close 3_000 ms', /3_000|3000/],
    ['port close interval 100 ms', /100/],
    ['env CONDUITD_PATH', /CONDUITD_PATH/],
  ];
  for (const [label, pattern] of timings) {
    check(`daemon.rs conserva ${label}`, pattern.test(daemonRs) && (label !== 'env CONDUITD_PATH' || daemonJs.includes('CONDUITD_PATH')));
  }

  // 3. Los tres canales t3-daemon del mapa se rutean a acciones implementadas
  //    por el mismo dispatcher; ningún t4-io se adelanta a T4.
  const daemonChannels = Object.entries(channels.owners)
    .filter(([, owner]) => owner === 't3-daemon')
    .map(([channel]) => channel)
    .sort();
  check(
    'channels.json declara exactamente los 3 canales t3-daemon',
    JSON.stringify(daemonChannels) ===
      JSON.stringify(['conduit:getDaemonInfo', 'conduit:restartApp', 'conduit:restartDaemon']),
    JSON.stringify(daemonChannels)
  );
  check('conduit:getDaemonInfo se rutea a Action::DaemonInfo', routesChannel(dispatcherRs, 'conduit:getDaemonInfo', 'DaemonInfo'));
  check('conduit:restartDaemon se rutea a Action::DaemonRestart', routesChannel(dispatcherRs, 'conduit:restartDaemon', 'DaemonRestart'));
  check('conduit:restartApp se rutea a Action::DaemonRestartApp', routesChannel(dispatcherRs, 'conduit:restartApp', 'DaemonRestartApp'));

  const ioChannels = Object.entries(channels.owners)
    .filter(([, owner]) => owner === 't4-io')
    .map(([channel]) => channel);
  // T3 solo cubría los canales t3-daemon: ningún t4-io podía tener ruta propia.
  // T4 empieza a implementar t4-io en el mismo dispatcher con acciones
  // `Action::Io*` y T4b suma los canales gRPC con `Action::Grpc`; el resto
  // (plugins de T4c) sigue respondiendo `unimplemented_channel`.
  const foreignIoRoutes = ioChannels.filter((channel) =>
    new RegExp(`"${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*=>\\s*Action::(?!Unimplemented|Io|Grpc)`).test(dispatcherRs)
  );
  check(
    'ningún canal t4-io rutea a una acción que no sea Io*, Grpc o Unimplemented',
    foreignIoRoutes.length === 0,
    foreignIoRoutes.join(',')
  );
  const daemonActions = (dispatcherRs.match(/Action::Daemon\w+/g) || []);
  check(
    'el dispatcher conserva un solo despachador (una sola función dispatch)',
    daemonActions.length > 0 && (dispatcherRs.match(/pub fn dispatch\b/g) || []).length === 1,
    daemonActions.join(',')
  );

  // 4. main.rs cablea el estado del daemon y lo detiene al salir.
  check('main.rs declara el módulo daemon', /^mod daemon;$/m.test(mainRs));
  check('main.rs registra DaemonState en la app', /manage\(daemon::DaemonState|daemon::DaemonState/.test(mainRs));
  check('main.rs detiene el daemon al salir (RunEvent::Exit)', /RunEvent::Exit/.test(mainRs));

  // 5. El shim no cambia: los métodos del daemon siguen mapeados a sus canales.
  const methodToChannel = channels.methods;
  check(
    'el shim mantiene getDaemonInfo/restartDaemon/restartApp en sus canales t3',
    methodToChannel.getDaemonInfo.channel === 'conduit:getDaemonInfo' &&
      methodToChannel.restartDaemon.channel === 'conduit:restartDaemon' &&
      methodToChannel.restartApp.channel === 'conduit:restartApp'
  );

  finish();
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
