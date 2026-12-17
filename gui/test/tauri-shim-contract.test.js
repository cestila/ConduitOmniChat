// Contrato del shell Tauri (T2): el shim reexpone `window.conduitAPI` con la misma
// forma que `gui/preload.js` y mapea cada método al comando genérico
// `invoke('conduit', { channel, args })`. Todo se verifica a través del módulo JS
// del shim, nunca leyendo el código Rust.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const SHIM_DIR = path.join(GUI_DIR, 'src-tauri', 'shim');
const CHANNELS_PATH = path.join(SHIM_DIR, 'channels.json');
const SHIM_PATH = path.join(SHIM_DIR, 'conduit-shim.js');

const VALID_OWNERS = ['t2-window', 't3-daemon', 't4-io'];

// Contrato vigente del shell Electron: métodos declarados en preload.js, su
// aridad y los canales IPC que referencia (ipcRenderer.invoke/send/on).
function readPreloadContract() {
  const source = fs.readFileSync(path.join(GUI_DIR, 'preload.js'), 'utf8');
  const channels = new Set();
  for (const match of source.matchAll(/ipcRenderer\.(?:invoke|send|on)\('([^']+)'/g)) {
    channels.add(match[1]);
  }
  const arity = {};
  for (const match of source.matchAll(/^\s{2}(\w+):\s*\(([^)]*)\)/gm)) {
    const params = match[2].trim();
    arity[match[1]] = params === '' ? 0 : params.split(',').length;
  }
  return { channels, arity, methods: Object.keys(arity) };
}

// Métodos que `gui/src/app.js` invoca sobre window.conduitAPI.
function readRendererMethods() {
  const source = fs.readFileSync(path.join(GUI_DIR, 'src', 'app.js'), 'utf8');
  return [...new Set([...source.matchAll(/window\.conduitAPI\.(\w+)/g)].map((m) => m[1]))].sort();
}

function makeTransport() {
  const transport = {
    calls: [],
    listenCalls: [],
    unlistened: 0,
    invoke(command, payload) {
      transport.calls.push([command, payload]);
      return Promise.resolve({ ok: true });
    },
    listen(eventName, handler) {
      transport.listenCalls.push([eventName, handler]);
      return Promise.resolve(() => { transport.unlistened++; });
    },
  };
  return transport;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function run() {
  console.log('--- TEST CONTRATO SHIM TAURI (window.conduitAPI) ---');
  const { check, finish } = createChecker();

  const preload = readPreloadContract();
  const usedByRenderer = readRendererMethods();

  check('preload.js declara los 61 métodos de window.conduitAPI', preload.methods.length === 61, `got ${preload.methods.length}`);
  check('preload.js referencia los 60 canales IPC', preload.channels.size === 60, `got ${preload.channels.size}`);
  check('app.js usa window.conduitAPI.*', usedByRenderer.length > 0);

  const hasData = fs.existsSync(CHANNELS_PATH);
  const hasShim = fs.existsSync(SHIM_PATH);
  check('existe gui/src-tauri/shim/channels.json (mapa método→canal versionado)', hasData, CHANNELS_PATH);
  check('existe gui/src-tauri/shim/conduit-shim.js (módulo cargable en Node)', hasShim, SHIM_PATH);
  if (!hasData || !hasShim) {
    finish();
    return;
  }

  const channelsData = require(CHANNELS_PATH);
  const shim = require(SHIM_PATH);
  const methods = channelsData.methods || {};
  const events = channelsData.events || {};
  const nonIpc = channelsData.nonIpcMethods || {};
  const excluded = channelsData.excludedChannels || [];
  const owners = channelsData.owners || {};

  check('el mapa está versionado (version entero >= 1)', Number.isInteger(channelsData.version) && channelsData.version >= 1);

  const transport = makeTransport();
  const api = shim.createConduitAPI(transport);

  // 1. Todo método que usa el renderer existe en el shim.
  const missingInShim = usedByRenderer.filter((name) => typeof api[name] !== 'function');
  check('todo window.conduitAPI.<m> usado en app.js existe en el shim', missingInShim.length === 0, missingInShim.join(','));

  // 2. Todo método del shim mapea a un canal de preload.js (o está declarado como no-IPC justificado).
  const notInPreload = [];
  const missingMethods = [];
  for (const [name, entry] of Object.entries(methods)) {
    if (!entry || typeof entry.channel !== 'string' || !preload.channels.has(entry.channel)) {
      notInPreload.push(`${name}->${entry && entry.channel}`);
    }
    if (typeof api[name] !== 'function') missingMethods.push(name);
  }
  check('cada método invoke del shim mapea a un canal presente en preload.js', notInPreload.length === 0, notInPreload.join(','));

  const badEvents = [];
  for (const [name, eventName] of Object.entries(events)) {
    if (!preload.channels.has(eventName)) badEvents.push(`${name}->${eventName}`);
    if (typeof api[name] !== 'function') badEvents.push(`${name}:missing-fn`);
  }
  check('cada método de evento del shim usa un canal de evento de preload.js', badEvents.length === 0, badEvents.join(','));

  const unjustifiedNonIpc = Object.entries(nonIpc)
    .filter(([name, entry]) => !entry || typeof entry.reason !== 'string' || entry.reason.trim() === '' || typeof api[name] !== 'function')
    .map(([name]) => name);
  check('cada método no-IPC del shim declara una justificación', unjustifiedNonIpc.length === 0, unjustifiedNonIpc.join(','));

  const declaredMethods = new Set([...Object.keys(methods), ...Object.keys(events), ...Object.keys(nonIpc)]);
  const undeclaredShimMethods = Object.keys(api).filter((name) => !declaredMethods.has(name));
  check('el shim no expone métodos fuera del mapa versionado', undeclaredShimMethods.length === 0, undeclaredShimMethods.join(','));

  // 3. Cobertura del contrato de preload: todos sus métodos y aridades están representados.
  const arityProblems = [];
  for (const name of preload.methods) {
    const expected = preload.arity[name];
    const entry = methods[name];
    let declaredArity = null;
    if (entry) declaredArity = entry.arity;
    else if (Object.prototype.hasOwnProperty.call(events, name)) declaredArity = 1;
    else if (nonIpc[name]) declaredArity = nonIpc[name].arity;
    if (declaredArity !== expected) arityProblems.push(`${name}: shim ${declaredArity} != preload ${expected}`);
  }
  check('todos los métodos de preload están en el shim con su misma aridad', arityProblems.length === 0, arityProblems.join(','));

  // 4. Todo canal de preload está cubierto por el shim o en la lista de exclusión justificada.
  const covered = new Set([
    ...Object.values(methods).map((entry) => entry.channel),
    ...Object.values(events),
  ]);
  const justifiedExclusions = new Set(
    excluded
      .filter((entry) => entry && preload.channels.has(entry.channel) && typeof entry.reason === 'string' && entry.reason.trim() !== '')
      .map((entry) => entry.channel)
  );
  const uncovered = [...preload.channels].filter((channel) => !covered.has(channel) && !justifiedExclusions.has(channel)).sort();
  check('todo canal de preload está cubierto por el shim o excluido con justificación', uncovered.length === 0, uncovered.join(','));
  check('toda exclusión referencia un canal real de preload.js y tiene motivo', excluded.length === justifiedExclusions.size, excluded.map((e) => `${e && e.channel}`).join(','));
  const inventedChannels = [...covered].filter((channel) => !preload.channels.has(channel)).sort();
  check('el shim no inventa canales ausentes de preload.js', inventedChannels.length === 0, inventedChannels.join(','));

  // 5. Mapa de dueños por tarea (lo consume el dispatcher Rust).
  const allShimChannels = [...covered];
  const missingOwners = allShimChannels.filter((channel) => !owners[channel]).sort();
  const invalidOwners = Object.entries(owners).filter(([, owner]) => !VALID_OWNERS.includes(owner)).map(([channel]) => channel);
  check('cada canal del shim declara dueño válido (t2-window/t3-daemon/t4-io)', missingOwners.length === 0 && invalidOwners.length === 0, [...missingOwners, ...invalidOwners].join(','));
  const ownersWithoutChannel = Object.keys(owners).filter((channel) => !preload.channels.has(channel)).sort();
  check('owners no declara canales ajenos a preload.js', ownersWithoutChannel.length === 0, ownersWithoutChannel.join(','));
  const windowChannels = [...preload.channels].filter((channel) => channel.startsWith('window:')).sort();
  check('los canales window:* pertenecen a t2-window', windowChannels.length === 3 && windowChannels.every((channel) => owners[channel] === 't2-window'), windowChannels.join(','));
  const daemonChannels = ['conduit:getDaemonInfo', 'conduit:restartDaemon', 'conduit:restartApp'];
  check('los canales de ciclo de vida del daemon pertenecen a t3-daemon', daemonChannels.every((channel) => owners[channel] === 't3-daemon'));

  // 6. Comportamiento: método → invoke('conduit', { channel, args }).
  api.getMessages('conv-1', 50, 'msg-9');
  const positional = transport.calls[transport.calls.length - 1];
  check(
    'getMessages invoca invoke("conduit", { channel: "conduit:getMessages", args: [...] })',
    positional[0] === 'conduit' && positional[1].channel === 'conduit:getMessages' && JSON.stringify(positional[1].args) === JSON.stringify(['conv-1', 50, 'msg-9']),
    JSON.stringify(positional)
  );

  api.getMessages('conv-1');
  const padded = transport.calls[transport.calls.length - 1];
  check('los argumentos faltantes se rellenan con null hasta la aridad declarada', JSON.stringify(padded[1].args) === JSON.stringify(['conv-1', null, null]), JSON.stringify(padded[1].args));

  api.getStatus();
  const noArgs = transport.calls[transport.calls.length - 1];
  check('getStatus invoca con args vacío', noArgs[1].channel === 'conduit:getStatus' && JSON.stringify(noArgs[1].args) === '[]', JSON.stringify(noArgs[1]));

  api.minimize();
  api.maximize();
  api.close();
  const windowInvoked = transport.calls.slice(-3).map((call) => call[1].channel);
  check('minimize/maximize/close mapean a los canales window:*', JSON.stringify(windowInvoked) === JSON.stringify(['window:minimize', 'window:maximize', 'window:close']), windowInvoked.join(','));

  const wrongChannel = [];
  for (const [name, entry] of Object.entries(methods)) {
    transport.calls.length = 0;
    api[name]();
    const call = transport.calls[0];
    if (!call || call[0] !== 'conduit' || !call[1] || call[1].channel !== entry.channel) wrongChannel.push(name);
  }
  check('cada método del shim invoca su canal declarado', wrongChannel.length === 0, wrongChannel.join(','));

  // 7. Eventos: misma forma que preload (callback(payload) y desuscripción síncrona).
  const received = [];
  const unlistenTransport = makeTransport();
  const eventApi = shim.createConduitAPI(unlistenTransport);
  const unsubscribe = eventApi.onEvent((payload) => received.push(payload));
  check('onEvent se suscribe al evento conduit:event', unlistenTransport.listenCalls.length === 1 && unlistenTransport.listenCalls[0][0] === 'conduit:event', JSON.stringify(unlistenTransport.listenCalls.map((c) => c[0])));
  unlistenTransport.listenCalls[0][1]({ payload: { type: 'message.created' } });
  check('onEvent entrega el payload, no el envoltorio del evento', received.length === 1 && received[0].type === 'message.created', JSON.stringify(received));
  check('onEvent devuelve una función de desuscripción síncrona', typeof unsubscribe === 'function');
  unsubscribe();
  await flush();
  check('la desuscripción llama al unlisten de Tauri una sola vez', unlistenTransport.unlistened === 1, `unlistened=${unlistenTransport.unlistened}`);
  unsubscribe();
  await flush();
  check('la desuscripción es idempotente', unlistenTransport.unlistened === 1, `unlistened=${unlistenTransport.unlistened}`);

  const lateTransport = makeTransport();
  const lateApi = shim.createConduitAPI(lateTransport);
  const lateUnsub = lateApi.onAppUpdateEvent(() => {});
  await flush();
  lateUnsub();
  await flush();
  check('desuscribir tras resolverse el listen de Tauri también libera el listener', lateTransport.unlistened === 1, `unlistened=${lateTransport.unlistened}`);

  const wrongEvents = [];
  for (const [name, eventName] of Object.entries(events)) {
    const t = makeTransport();
    const a = shim.createConduitAPI(t);
    const off = a[name](() => {});
    if (t.listenCalls.length !== 1 || t.listenCalls[0][0] !== eventName || typeof off !== 'function') wrongEvents.push(name);
    off();
  }
  check('cada método de evento se suscribe a su evento declarado', wrongEvents.length === 0, wrongEvents.join(','));

  // 8. Método no-IPC (getPathForFile): límite documentado, sin canal inventado.
  //    Tauri no expone `webUtils.getPathForFile`: un `File` del DOM nunca revela
  //    su path, así que el shim devuelve '' y el renderer cae a
  //    `saveTempAttachment` (gui/src/app.js:2196-2205,2236).
  let nonIpcResult = null;
  let nonIpcError = null;
  try {
    nonIpcResult = api.getPathForFile({ name: 'foto.png' });
  } catch (err) {
    nonIpcError = err;
  }
  check(
    'getPathForFile no lanza y devuelve s\u00f3lo el string vac\u00edo (l\u00edmite documentado)',
    !nonIpcError && nonIpcResult === '',
    nonIpcError ? nonIpcError.message : JSON.stringify(nonIpcResult)
  );
  const nonIpcTransport = makeTransport();
  const nonIpcApi = shim.createConduitAPI(nonIpcTransport);
  nonIpcApi.getPathForFile({ name: 'foto.png' });
  check(
    'getPathForFile no despacha ningún canal IPC',
    nonIpcTransport.calls.length === 0,
    JSON.stringify(nonIpcTransport.calls)
  );
  check(
    'channels.json documenta el límite de getPathForFile',
    /l.mite|limit/i.test(String((nonIpc.getPathForFile || {}).reason || '')),
    String((nonIpc.getPathForFile || {}).reason || '')
  );

  // 9. Validación del transporte y contexto navegador (script de inicialización).
  let transportError = null;
  try {
    shim.createConduitAPI({});
  } catch (err) {
    transportError = err;
  }
  check('createConduitAPI exige transport.invoke', transportError instanceof TypeError);

  const fakeWindow = {
    __CONDUIT_SHIM_CHANNELS__: channelsData,
    invoked: [],
    __TAURI_INTERNALS__: {
      invoke(command, payload) {
        fakeWindow.invoked.push([command, payload]);
        return Promise.resolve('ok');
      },
    },
    __TAURI__: { event: { listen: () => Promise.resolve(() => {}) } },
  };
  const installed = shim.installConduitAPI(fakeWindow);
  check(
    'installConduitAPI expone window.conduitAPI congelado con la misma forma',
    fakeWindow.conduitAPI === installed && typeof installed.sendMessage === 'function' && Object.isFrozen(installed)
  );
  installed.getStatus();
  check(
    'el shim resuelve el invoke de Tauri (__TAURI_INTERNALS__.invoke)',
    fakeWindow.invoked.length === 1 && fakeWindow.invoked[0][0] === 'conduit' && fakeWindow.invoked[0][1].channel === 'conduit:getStatus',
    JSON.stringify(fakeWindow.invoked)
  );

  // 10. El script de inicialización (lo que inyecta Rust en la webview) se autoinstala
  //     en un contexto sin `module`/`require`, tras definir el mapa de canales.
  const sandbox = {
    console,
    setImmediate,
    __CONDUIT_SHIM_CHANNELS__: JSON.parse(fs.readFileSync(CHANNELS_PATH, 'utf8')),
    invoked: [],
  };
  sandbox.__TAURI_INTERNALS__ = {
    invoke(command, payload) {
      sandbox.invoked.push([command, payload]);
      return Promise.resolve('ok');
    },
  };
  sandbox.__TAURI__ = { event: { listen: () => Promise.resolve(() => {}) } };
  vm.runInNewContext(fs.readFileSync(SHIM_PATH, 'utf8'), sandbox, { filename: 'conduit-shim.js' });
  check(
    'el script de inicialización instala window.conduitAPI en un contexto de navegador',
    !!sandbox.conduitAPI && typeof sandbox.conduitAPI.getStatus === 'function' && typeof sandbox.conduitAPI.onEvent === 'function'
  );
  sandbox.conduitAPI.sendReaction('msg-1', '👍');
  check(
    'el window.conduitAPI instalado despacha por __TAURI_INTERNALS__.invoke',
    sandbox.invoked.length === 1 && sandbox.invoked[0][0] === 'conduit' && sandbox.invoked[0][1].channel === 'conduit:sendReaction' && JSON.stringify(sandbox.invoked[0][1].args) === JSON.stringify(['msg-1', '👍']),
    JSON.stringify(sandbox.invoked)
  );

  finish();
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
