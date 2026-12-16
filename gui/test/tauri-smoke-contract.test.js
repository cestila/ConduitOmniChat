// Contrato del harness de smoke de T2b (`gui/src/smoke-tauri.html`): corre solo
// al cargar, prueba la misma lista de MIME que el renderer, graba ~2 s con
// getUserMedia({audio:true}) y reporta metadata (nunca bytes de audio) por el
// comando Rust `smoke_report`.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createChecker } = require('./dom-harness');

const SMOKE_HTML = path.join(__dirname, '..', 'src', 'smoke-tauri.html');
const APP_JS = path.join(__dirname, '..', 'src', 'app.js');

function rendererCandidates() {
  const source = fs.readFileSync(APP_JS, 'utf8');
  const fn = source.match(/function getSupportedAudioMimeType\(\) \{([\s\S]*?)\n\}/);
  if (!fn) throw new Error('getSupportedAudioMimeType not found in app.js');
  const arr = fn[1].match(/const candidates = \[([\s\S]*?)\];/);
  if (!arr) throw new Error('candidates array not found in app.js');
  return [...arr[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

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

async function runSmokeWorld(options = {}) {
  const script = inlineScripts(fs.readFileSync(SMOKE_HTML, 'utf8'));
  const calls = [];
  const isTypeSupportedCalls = [];
  const getUserMediaCalls = [];
  const recorderOptions = [];
  const stoppedTracks = [];
  const timerDelays = [];
  const clearedTimers = [];
  let timerSeq = 0;
  let lastRecorder = null;
  let reportResolve;
  const reportCalled = new Promise((resolve) => { reportResolve = resolve; });

  class MediaRecorder {
    static isTypeSupported(mime) {
      isTypeSupportedCalls.push(mime);
      return (options.supported || []).includes(mime);
    }
    constructor(stream, recorderOpts) {
      this.stream = stream;
      this.recorderOpts = recorderOpts;
      this.mimeType = options.recorderMimeType || '';
      this.state = 'inactive';
      lastRecorder = this;
      recorderOptions.push(recorderOpts);
    }
    start(timeslice) {
      this.timeslice = timeslice;
      this.state = 'recording';
    }
    stop() {
      if (this.state !== 'recording') return;
      this.state = 'inactive';
      if (typeof this.ondataavailable === 'function') {
        this.ondataavailable({ data: { size: options.bytes === undefined ? 2048 : options.bytes } });
      }
      if (typeof this.onstop === 'function') this.onstop();
    }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn, delay) {
      timerDelays.push(delay);
      const id = ++timerSeq;
      if (options.errorOnTimeout) {
        // Dispara onerror como lo haría el pipeline de media: después de que el
        // harness registró el handler y programó el timer de RECORD_MS.
        Promise.resolve().then(() => {
          if (lastRecorder && typeof lastRecorder.onerror === 'function') {
            lastRecorder.onerror({ error: options.errorOnTimeout });
          }
        });
        return id;
      }
      fn();
      return id;
    },
    clearTimeout(id) { clearedTimers.push(id); },
    MediaRecorder,
    navigator: {
      mediaDevices: {
        getUserMedia(constraints) {
          getUserMediaCalls.push(constraints);
          if (options.getUserMediaError) return Promise.reject(options.getUserMediaError);
          return Promise.resolve({
            getTracks: () => [{ stop: () => stoppedTracks.push('stopped') }],
          });
        },
      },
    },
    __TAURI_INTERNALS__: {
      invoke(command, payload) {
        calls.push([command, payload]);
        reportResolve({ command, payload });
        return Promise.resolve();
      },
    },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const report = await withTimeout(reportCalled, 2000, 'smoke_report');

  return {
    script,
    calls,
    report,
    isTypeSupportedCalls,
    getUserMediaCalls,
    recorderOptions,
    stoppedTracks,
    timerDelays,
    clearedTimers,
  };
}

async function run() {
  console.log('--- TEST CONTRATO SMOKE TAURI (T2b) ---');
  const { check, finish } = createChecker();

  const exists = fs.existsSync(SMOKE_HTML);
  check('existe gui/src/smoke-tauri.html', exists, SMOKE_HTML);
  if (!exists) {
    finish();
    return;
  }

  const candidates = rendererCandidates();
  const html = fs.readFileSync(SMOKE_HTML, 'utf8');
  const script = inlineScripts(html);
  check('smoke-tauri.html tiene script inline (corre solo al cargar)', script.trim().length > 0);
  check('el harness no persiste audio (sin FileReader/readAsDataURL)', !/FileReader|readAsDataURL/.test(script));

  const success = await runSmokeWorld({
    supported: ['audio/ogg;codecs=opus', 'audio/ogg'],
    bytes: 4096,
  });
  const payload = success.report.payload;

  check('invoca el comando Rust smoke_report una sola vez',
    success.calls.length === 1 && success.report.command === 'smoke_report',
    JSON.stringify(success.calls));
  check('reporta exactamente {ok, chosenMime, supportedMimes, bytes, error}',
    JSON.stringify(Object.keys(payload).sort()) === JSON.stringify(['bytes', 'chosenMime', 'error', 'ok', 'supportedMimes']),
    JSON.stringify(Object.keys(payload)));
  check('prueba MediaRecorder.isTypeSupported con la misma lista y orden del renderer',
    JSON.stringify(success.isTypeSupportedCalls) === JSON.stringify(candidates),
    `smoke=${JSON.stringify(success.isTypeSupportedCalls)} renderer=${JSON.stringify(candidates)}`);
  check('pide getUserMedia({audio:true})',
    success.getUserMediaCalls.length === 1 && JSON.stringify(success.getUserMediaCalls[0]) === JSON.stringify({ audio: true }),
    JSON.stringify(success.getUserMediaCalls));
  check('graba ~2 s antes de detener',
    success.timerDelays.includes(2000) && success.recorderOptions[0] && success.recorderOptions[0].mimeType === 'audio/ogg;codecs=opus',
    JSON.stringify({ timers: success.timerDelays, opts: success.recorderOptions }));
  check('reporta ok, MIME elegido, MIMEs soportados y bytes del blob',
    payload.ok === true && payload.chosenMime === 'audio/ogg;codecs=opus' &&
      JSON.stringify(payload.supportedMimes) === JSON.stringify(['audio/ogg;codecs=opus', 'audio/ogg']) &&
      payload.bytes === 4096 && payload.error === null,
    JSON.stringify(payload));
  check('libera las pistas del micrófono al terminar', success.stoppedTracks.length === 1);

  const denied = await runSmokeWorld({
    supported: candidates.slice(0, 1),
    getUserMediaError: Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
  });
  const deniedPayload = denied.report.payload;
  check('si getUserMedia falla, reporta ok:false con el error exacto',
    deniedPayload.ok === false && deniedPayload.bytes === 0 &&
      typeof deniedPayload.error === 'string' && deniedPayload.error.includes('Permission denied') &&
      deniedPayload.chosenMime === candidates[0],
    JSON.stringify(deniedPayload));

  const empty = await runSmokeWorld({ supported: [candidates[0]], bytes: 0 });
  const emptyPayload = empty.report.payload;
  check('si la grabación no produce bytes, reporta ok:false con error',
    emptyPayload.ok === false && emptyPayload.bytes === 0 &&
      typeof emptyPayload.error === 'string' && emptyPayload.error.length > 0,
    JSON.stringify(emptyPayload));

  const fallback = await runSmokeWorld({
    supported: [],
    recorderMimeType: 'audio/x-matroska',
    bytes: 1024,
  });
  const fallbackPayload = fallback.report.payload;
  check('si ningún candidato es soportado, cae al mimeType real de MediaRecorder',
    fallbackPayload.chosenMime === 'audio/x-matroska' &&
      fallbackPayload.supportedMimes.length === 0 &&
      fallback.recorderOptions[0] === undefined &&
      fallbackPayload.ok === true && fallbackPayload.bytes === 1024,
    JSON.stringify({ payload: fallbackPayload, opts: fallback.recorderOptions }));

  const errored = await runSmokeWorld({
    supported: [candidates[0]],
    errorOnTimeout: Object.assign(new Error('encoder failed'), { name: 'EncodingError' }),
  });
  const erroredPayload = errored.report.payload;
  check('si MediaRecorder.onerror dispara, reporta ok:false y limpia el timer de 2 s',
    erroredPayload.ok === false && erroredPayload.bytes === 0 &&
      typeof erroredPayload.error === 'string' && erroredPayload.error.includes('encoder failed') &&
      errored.clearedTimers.includes(1),
    JSON.stringify({ payload: erroredPayload, cleared: errored.clearedTimers }));

  finish();
}

run().catch((err) => {
  console.error('FAIL  smoke contract crashed');
  console.error(err);
  process.exit(1);
});
