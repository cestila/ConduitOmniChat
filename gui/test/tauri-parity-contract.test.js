// Contrato del modo de paridad en ventana real (T5c): `gui/src/parity-smoke.html`
// corre con el initialization script/shim de la app, ejercita los canales reales
// vía `window.conduitAPI`, reporta metadata por el comando Rust `parity_report`
// (nunca contenido de mensajes, tokens ni credenciales) y `main.rs` arranca el
// `conduitd` real en modo parity (solo `--smoke` lo saltea).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const TAURI_DIR = path.join(GUI_DIR, 'src-tauri');
const PARITY_HTML = path.join(GUI_DIR, 'src', 'parity-smoke.html');

function inlineScripts(html) {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .join('\n');
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

async function runParityWorld(options = {}) {
  const script = inlineScripts(fs.readFileSync(PARITY_HTML, 'utf8'));
  const calls = [];
  const reportCalls = [];
  let reportResolve;
  const reportFinished = new Promise((resolve) => { reportResolve = resolve; });
  let timerSeq = 0;
  const cancelledTimers = new Set();
  const clearedTimers = [];

  function apiMethod(name) {
    return (...args) => {
      calls.push([name, args]);
      if (options.rejectOn === name) return Promise.reject(new Error(`${name} failed`));
      return Promise.resolve(options.responses[name]);
    };
  }

  const api = {
    getDaemonInfo: apiMethod('getDaemonInfo'),
    getStatus: apiMethod('getStatus'),
    listAccounts: apiMethod('listAccounts'),
    getSettings: apiMethod('getSettings'),
    listConversations: apiMethod('listConversations'),
    showNotification: apiMethod('showNotification'),
    onEvent(callback) {
      calls.push(['onEvent', [typeof callback]]);
      if (options.onEventThrows) throw new Error('onEvent failed');
      if (options.emitEvent) {
        Promise.resolve().then(() => callback({ type: 'metadata_only' }));
      }
      return () => {};
    },
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    // Timers cortos (polling/espera del stream) corren en microtareas; los
    // largos quedan pendientes para no disparar timeouts globales en el test.
    setTimeout(fn, delay) {
      const id = ++timerSeq;
      if (delay < 1000) {
        Promise.resolve().then(() => {
          if (!cancelledTimers.has(id)) fn();
        });
      }
      return id;
    },
    clearTimeout(id) {
      cancelledTimers.add(id);
      clearedTimers.push(id);
    },
    window: null,
    __TAURI_INTERNALS__: {
      invoke(command, payload) {
        calls.push(['invoke:' + command, [payload]]);
        reportCalls.push([command, payload]);
        reportResolve({ command, payload });
        return Promise.resolve();
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.conduitAPI = api;

  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const report = await withTimeout(reportFinished, 2000, 'parity_report');
  // Dar tiempo a que corran los microtasks restantes.
  await new Promise((resolve) => setImmediate(resolve));

  return { script, calls, report, reportCalls, api, clearedTimers };
}

const SUCCESS_RESPONSES = {
  getDaemonInfo: { isOwned: true, pid: 4321, port: 50051, host: '127.0.0.1', isRunning: true },
  getStatus: {
    core_version: 'sdk/v0.3.0',
    uptime_seconds: '12',
    channel_statuses: { telegram: 'connected' },
    protocol_version: 1,
    tui_version: 'tui/v0.1.0',
  },
  listAccounts: [
    { id: 'acct-secret-id', provider: 'PROVIDER_TELEGRAM', label: 'Alice Secret', qr_code: 'SECRET_QR' },
  ],
  getSettings: {
    language: 'es',
    download_directory: '/home/secret/downloads',
    notifications_enabled: true,
  },
  listConversations: [
    { id: 'conv-secret-id', title: 'Private Chat', last_message: 'top secret message body' },
  ],
  showNotification: { supported: true, shown: true },
};

const FORBIDDEN_MARKERS = [
  'acct-secret-id',
  'Alice Secret',
  'SECRET_QR',
  '/home/secret/downloads',
  'conv-secret-id',
  'Private Chat',
  'top secret message body',
];

const FORBIDDEN_KEYS = [
  'body',
  'content',
  'token',
  'tokens',
  'credentials',
  'api_hash',
  'apiHash',
  'bot_token',
  'password',
  'qr_code',
  'qr_data_url',
  'messages',
  'download_directory',
];

function collectKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      collectKeys(child, out);
    }
  }
  return out;
}

async function run() {
  console.log('--- TEST CONTRATO PARIDAD TAURI (T5c) ---');
  const { check, finish } = createChecker();

  const exists = fs.existsSync(PARITY_HTML);
  check('existe gui/src/parity-smoke.html', exists, PARITY_HTML);
  if (!exists) {
    finish();
    return;
  }

  const mainRs = fs.readFileSync(path.join(TAURI_DIR, 'src', 'main.rs'), 'utf8');
  const readme = fs.readFileSync(path.join(TAURI_DIR, 'README.md'), 'utf8');
  const parityRs = fs.readFileSync(path.join(TAURI_DIR, 'src', 'parity.rs'), 'utf8');
  const html = fs.readFileSync(PARITY_HTML, 'utf8');
  const script = inlineScripts(html);

  check('parity-smoke.html tiene script inline (corre solo al cargar)', script.trim().length > 0);
  const rawInvokeTargets = [...script.matchAll(/\.invoke\s*\(\s*'([^']+)'/g)].map((m) => m[1]);
  check(
    'el harness no reemplaza window.conduitAPI y solo invoca el comando parity_report',
    !/window\.conduitAPI\s*=\s*\{/.test(script) &&
      rawInvokeTargets.length > 0 &&
      rawInvokeTargets.every((target) => target === 'parity_report'),
    JSON.stringify(rawInvokeTargets)
  );

  // 1. Modo parity en Rust: detección, path de salida, comando y arranque real
  //    del daemon (no se saltea como --smoke).
  check(
    'parity.rs detecta --parity-smoke / CONDUIT_PARITY=1 y CONDUIT_PARITY_OUT',
    parityRs.includes('--parity-smoke') &&
      parityRs.includes('CONDUIT_PARITY') &&
      parityRs.includes('/tmp/conduit-parity.json')
  );
  check(
    'main.rs registra mod parity, el comando parity_report y lo expone al handler',
    /^\s*mod parity;/m.test(mainRs) &&
      /fn parity_report\(/.test(mainRs) &&
      /generate_handler!\[[^\]]*\bparity_report\b/.test(mainRs)
  );
  check(
    'main.rs elige parity-smoke.html y usa el mismo initialization_script del shim',
    mainRs.includes('parity-smoke.html') &&
      (mainRs.includes('.initialization_script(dispatcher::initialization_script())') ||
        mainRs.includes('dispatcher::initialization_script_with_media_base('))
  );
  check(
    'main.rs arranca el conduitd real también en modo parity (solo smoke lo saltea)',
    /if\s*!\s*smoke_mode\s*\{[\s\S]*?manager\.start\(\)/.test(mainRs)
  );

  // 2. Ejercicio real de los canales a través de window.conduitAPI.
  const success = await runParityWorld({ responses: SUCCESS_RESPONSES });
  const methodCalls = success.calls.filter(([name]) => !name.startsWith('invoke:')).map(([name]) => name);
  const expectedMethods = [
    'getDaemonInfo',
    'getStatus',
    'listAccounts',
    'getSettings',
    'listConversations',
    'onEvent',
    'showNotification',
  ];
  check(
    'ejercita los canales requeridos vía window.conduitAPI',
    expectedMethods.every((name) => methodCalls.includes(name)),
    JSON.stringify({ methodCalls, expectedMethods })
  );
  check(
    'reporta una sola vez por el comando Rust parity_report',
    success.reportCalls.length === 1 && success.report.command === 'parity_report',
    JSON.stringify(success.reportCalls.map(([command]) => command))
  );

  const payload = success.report.payload.report;
  check(
    'reporte de éxito tiene ok:true, modo parity y canal shell documentado',
    payload && payload.ok === true &&
      payload.mode === 'parity-smoke' &&
      payload.shellOnlyChannel === 'showNotification' &&
      payload.extraGrpcRead === 'listConversations',
    JSON.stringify(payload && { ok: payload.ok, mode: payload.mode })
  );
  const checks = (payload && payload.channels) || {};
  check(
    'cada canal reporta metadata con ok:true',
    expectedMethods.every((name) => checks[name] && checks[name].ok === true),
    JSON.stringify(Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v && v.ok])))
  );
  check(
    'getDaemonInfo reporta isOwned/isRunning/port sin volcar credenciales',
    checks.getDaemonInfo &&
      checks.getDaemonInfo.isOwned === true &&
      checks.getDaemonInfo.isRunning === true &&
      checks.getDaemonInfo.port === 50051
  );
  check(
    'getStatus reporta coreVersion/protocolVersion y cuenta de channel_statuses',
    checks.getStatus &&
      checks.getStatus.coreVersion === 'sdk/v0.3.0' &&
      checks.getStatus.protocolVersion === 1 &&
      checks.getStatus.channelStatusCount === 1
  );
  check(
    'listAccounts devuelve solo count/withQrCode (no ids, labels ni qr_code)',
    checks.listAccounts &&
      checks.listAccounts.count === 1 &&
      checks.listAccounts.withQrCode === 1
  );
  check(
    'getSettings devuelve solo las claves (no valores como download_directory)',
    checks.getSettings &&
      Array.isArray(checks.getSettings.keys) &&
      checks.getSettings.keys.includes('language') &&
      checks.getSettings.keys.includes('notifications_enabled')
  );
  check(
    'listConversations (gRPC read extra) devuelve solo count',
    checks.listConversations && checks.listConversations.count === 1
  );
  check(
    'onEvent se suscribe, devuelve unsubscribe y cuenta invocaciones sin payload',
    checks.onEvent &&
      checks.onEvent.subscribed === true &&
      checks.onEvent.unsubscribeIsFunction === true &&
      typeof checks.onEvent.callbackInvocations === 'number'
  );
  check(
    'showNotification (canal shell-only) reporta supported/shown',
    checks.showNotification &&
      checks.showNotification.supported === true &&
      checks.showNotification.shown === true
  );

  const serializedReport = JSON.stringify(payload);
  const leakedMarkers = FORBIDDEN_MARKERS.filter((marker) => serializedReport.includes(marker));
  check(
    'el reporte nunca incluye contenido de mensajes, tokens, credenciales ni paths sensibles',
    leakedMarkers.length === 0,
    leakedMarkers.join(',')
  );
  const leakedKeys = [...new Set(collectKeys(payload))].filter((key) => FORBIDDEN_KEYS.includes(key));
  check(
    'el reporte no tiene claves de contenido/credenciales',
    leakedKeys.length === 0,
    leakedKeys.join(',')
  );
  check(
    'el reporte no contiene el texto del cuerpo de la notificación',
    !serializedReport.includes('Verificación de canales del shell Tauri'),
    'el body de showNotification no debe viajar en el reporte'
  );

  // 3. Camino de fallo: sin daemon listo nunca reporta ok:true.
  const notReady = await runParityWorld({
    responses: {
      ...SUCCESS_RESPONSES,
      getDaemonInfo: { isOwned: false, isRunning: false, port: 50051, host: '127.0.0.1' },
      getStatus: { error: '14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:50051', healthy: false },
      getSettings: {},
    },
  });
  const failPayload = notReady.report.payload.report;
  check(
    'si el daemon no está listo reporta ok:false con el error en getDaemonInfo/getStatus',
    failPayload && failPayload.ok === false &&
      failPayload.channels.getDaemonInfo.ok === false &&
      failPayload.channels.getStatus.ok === false &&
      failPayload.channels.getSettings.ok === false &&
      typeof failPayload.channels.getStatus.error === 'string' &&
      failPayload.channels.getStatus.error.includes('ECONNREFUSED'),
    JSON.stringify(failPayload && { ok: failPayload.ok, checks: failPayload.channels })
  );

  // 4. Evento realmente recibido: se cuenta pero no se vuelca el payload.
  const withEvent = await runParityWorld({
    responses: SUCCESS_RESPONSES,
    emitEvent: true,
  });
  const eventPayload = withEvent.report.payload.report;
  check(
    'onEvent cuenta invocaciones sin incluir el payload del evento',
    eventPayload.channels.onEvent.callbackInvocations === 1 &&
      !JSON.stringify(eventPayload).includes('metadata_only'),
    JSON.stringify(eventPayload.channels.onEvent)
  );

  // 5. Documentación manual en README.
  check(
    'README documenta --parity-smoke, CONDUIT_PARITY_OUT y el canal shell elegido (showNotification)',
    readme.includes('--parity-smoke') &&
      readme.includes('CONDUIT_PARITY_OUT') &&
      readme.includes('/tmp/conduit-parity.json') &&
      readme.includes('showNotification')
  );

  finish();
}

run().catch((err) => {
  console.error('FAIL  parity contract crashed');
  console.error(err);
  process.exit(1);
});
