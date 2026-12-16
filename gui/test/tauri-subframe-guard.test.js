// Contrato de la guardia de subframes (T2c, R1-003): el handler de permisos de
// Tauri/wry solo recibe `PermissionKind` y el `Webview` top-level (no hay señal
// por frame), así que el shell inyecta `shim/subframe-media-guard.js` en todos
// los frames para denegar la captura de micrófono fuera del frame principal.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createChecker } = require('./dom-harness');

const GUARD_PATH = path.join(__dirname, '..', 'src-tauri', 'shim', 'subframe-media-guard.js');
const MAIN_RS = path.join(__dirname, '..', 'src-tauri', 'src', 'main.rs');

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function runGuard(options) {
  const source = fs.readFileSync(GUARD_PATH, 'utf8');
  const mediaDevices = {
    getUserMedia: function getUserMedia() { return Promise.resolve('stream'); },
    getDisplayMedia: function getDisplayMedia() { return Promise.resolve('display'); },
  };
  const legacyGetUserMedia = function legacyGetUserMedia() { return Promise.resolve('legacy'); };
  const navigator = { mediaDevices, getUserMedia: legacyGetUserMedia };
  function DOMException(message, name) {
    this.message = message;
    this.name = name;
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    navigator,
    DOMException,
  };
  sandbox.window = sandbox;
  sandbox.top = options.subframe ? {} : sandbox;

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { mediaDevices, navigator };
}

async function run() {
  console.log('--- TEST GUARDIA DE SUBFRAMES (T2c, R1-003) ---');
  const { check, finish } = createChecker();

  const exists = fs.existsSync(GUARD_PATH);
  check('existe gui/src-tauri/shim/subframe-media-guard.js', exists, GUARD_PATH);
  if (!exists) {
    finish();
    return;
  }

  const mainFrame = runGuard({ subframe: false });
  const mainResult = await mainFrame.mediaDevices.getUserMedia({ audio: true });
  check('el frame principal conserva getUserMedia intacto',
    mainResult === 'stream' &&
      typeof mainFrame.navigator.getUserMedia === 'function' &&
      (await mainFrame.navigator.getUserMedia({ audio: true })) === 'legacy',
    JSON.stringify(mainResult));

  const subframe = runGuard({ subframe: true });
  let subError = null;
  try {
    await subframe.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    subError = err;
  }
  check('en un subframe getUserMedia se rechaza con NotAllowedError',
    subError && subError.name === 'NotAllowedError',
    subError ? String(subError.name) + ': ' + subError.message : 'resolvió');

  let displayError = null;
  try {
    await subframe.mediaDevices.getDisplayMedia({ video: true });
  } catch (err) {
    displayError = err;
  }
  check('en un subframe getDisplayMedia también se rechaza',
    displayError && displayError.name === 'NotAllowedError',
    displayError ? String(displayError.name) : 'resolvió');

  let legacyError = null;
  try {
    await subframe.navigator.getUserMedia({ audio: true });
  } catch (err) {
    legacyError = err;
  }
  check('en un subframe el getUserMedia legacy también se rechaza',
    legacyError && legacyError.name === 'NotAllowedError',
    legacyError ? String(legacyError.name) : 'resolvió');

  const mainSource = fs.readFileSync(MAIN_RS, 'utf8');
  check('main.rs inyecta la guardia en todos los frames',
    /initialization_script_for_all_frames\(\s*permissions::SUBFRAME_MEDIA_GUARD_SCRIPT\s*\)/.test(mainSource),
    'falta initialization_script_for_all_frames(permissions::SUBFRAME_MEDIA_GUARD_SCRIPT)');

  await flush();
  finish();
}

run().catch((err) => {
  console.error('FAIL  subframe guard contract crashed');
  console.error(err);
  process.exit(1);
});
