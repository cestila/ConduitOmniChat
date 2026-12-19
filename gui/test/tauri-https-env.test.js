// El webview WebKitGTK necesita el módulo TLS de glib-networking en
// GIO_EXTRA_MODULES: sin él ningún https carga (avatares remotos, previews).
// Prueba estructural del entorno de desarrollo y del wrapper de Nix.
// Ejecutar con: node test/tauri-https-env.test.js

const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const root = path.join(__dirname, '..', '..');
const shellNix = fs.readFileSync(path.join(root, 'gui', 'src-tauri', 'shell.nix'), 'utf8');
const flakeNix = fs.readFileSync(path.join(root, 'flake.nix'), 'utf8');

const { check, finish } = createChecker();

check('shell.nix agrega glib-networking', shellNix.includes('glib-networking'));
check('shell.nix exporta GIO_EXTRA_MODULES al webview', /GIO_EXTRA_MODULES\s*=/.test(shellNix) && shellNix.includes('glib-networking'));

const devShellMatch = flakeNix.match(/tauriDevShell\s*=\s*pkgs\.mkShell\s*\{[\s\S]*?\n\s*\};/);
check('flake.nix tiene el devShell tauriDevShell', Boolean(devShellMatch));
if (devShellMatch) {
  const block = devShellMatch[0];
  check('tauriDevShell incluye glib-networking', block.includes('glib-networking'));
  check('tauriDevShell setea GIO_EXTRA_MODULES', /GIO_EXTRA_MODULES\s*=/.test(block));
}

const wrapMatch = flakeNix.match(/wrapProgram\s+\$out\/bin\/conduit-gui-tauri[\s\S]*?''/);
check('el paquete Tauri wrapea el binario', Boolean(wrapMatch));
if (wrapMatch) {
  check('el wrapper agrega GIO_EXTRA_MODULES con glib-networking', /--prefix\s+GIO_EXTRA_MODULES[\s\S]*glib-networking/.test(wrapMatch[0]));
}

finish();
