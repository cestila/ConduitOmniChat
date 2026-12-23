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

check(
  'shell.nix usa gstreamer.out para incluir coreelements (appsink)',
  shellNix.includes('pkgs.gst_all_1.gstreamer.out')
);
check('shell.nix agrega glib-networking', shellNix.includes('glib-networking'));
check('shell.nix exporta GIO_EXTRA_MODULES al webview', /GIO_EXTRA_MODULES\s*=/.test(shellNix) && shellNix.includes('glib-networking'));
check('shell.nix agrega gsettings-desktop-schemas', shellNix.includes('gsettings-desktop-schemas'));
check(
  'shell.nix exporta XDG_DATA_DIRS con esquemas gtk3 y gsettings-desktop-schemas',
  /export\s+XDG_DATA_DIRS=/.test(shellNix) &&
    shellNix.includes('${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}') &&
    shellNix.includes('${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}')
);

check(
  'flake.nix define tauriGsettingsSchemas con gtk3 y gsettings-desktop-schemas',
  /tauriGsettingsSchemas\s*=/.test(flakeNix) &&
    flakeNix.includes('${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}') &&
    flakeNix.includes('${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}')
);

const devShellMatch = flakeNix.match(/tauriDevShell\s*=\s*pkgs\.mkShell\s*\{[\s\S]*?\n\s*\};/);
check('flake.nix tiene el devShell tauriDevShell', Boolean(devShellMatch));
if (devShellMatch) {
  const block = devShellMatch[0];
  check('tauriDevShell incluye glib-networking', block.includes('glib-networking'));
  check('tauriDevShell setea GIO_EXTRA_MODULES', /GIO_EXTRA_MODULES\s*=/.test(block));
  check('tauriDevShell incluye gsettings-desktop-schemas', block.includes('gsettings-desktop-schemas'));
  check('tauriDevShell exporta XDG_DATA_DIRS con tauriGsettingsSchemas', /export\s+XDG_DATA_DIRS=/.test(block) && block.includes('tauriGsettingsSchemas'));
}

const wrapMatch = flakeNix.match(/wrapProgram\s+\$out\/bin\/conduit-gui-tauri[\s\S]*?''/);
check('el paquete Tauri wrapea el binario', Boolean(wrapMatch));
if (wrapMatch) {
  check('el wrapper agrega GIO_EXTRA_MODULES con glib-networking', /--prefix\s+GIO_EXTRA_MODULES[\s\S]*glib-networking/.test(wrapMatch[0]));
  check('el wrapper agrega XDG_DATA_DIRS con tauriGsettingsSchemas', /--prefix\s+XDG_DATA_DIRS\s*:\s*\$\{tauriGsettingsSchemas\}/.test(wrapMatch[0]));
}

const binMatch = flakeNix.match(/conduit-gui-tauri-bin\s*=\s*pkgs\.appimageTools\.wrapType2\s*\{[\s\S]*?\n        \};/);
check('flake.nix define conduit-gui-tauri-bin', Boolean(binMatch));
if (binMatch) {
  check(
    'flake.nix usa gstreamer.out para incluir coreelements (appsink)',
    flakeNix.includes('pkgs.gst_all_1.gstreamer.out')
  );
  check(
    'conduit-gui-tauri-bin exporta GST_PLUGIN_PATH_1_0, GST_PLUGIN_SYSTEM_PATH_1_0 y GST_REGISTRY_FORK=no',
    binMatch[0].includes('GST_PLUGIN_PATH_1_0') &&
      binMatch[0].includes('GST_PLUGIN_SYSTEM_PATH_1_0') &&
      binMatch[0].includes('GST_REGISTRY_FORK=no') &&
      binMatch[0].includes('tauriGstPluginPath') &&
      binMatch[0].includes('/usr/lib64/gstreamer-1.0')
  );
  check(
    'conduit-gui-tauri-bin incluye wl-clipboard, xclip y zenity en extraPkgs',
    binMatch[0].includes('wl-clipboard') &&
      binMatch[0].includes('xclip') &&
      binMatch[0].includes('zenity')
  );
}

finish();
