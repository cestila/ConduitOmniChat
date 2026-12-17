// Contrato de empaquetado, release y backend del updater (T5).
//
// El comportamiento de Rust lo pinnean los tests `#[cfg(test)]` (cargo test);
// acá se verifica el contrato que sostiene el empaquetado y el release:
// flake/binaries con la app Tauri, targets y updater firmado en tauri.conf.json,
// plugin updater registrado en Rust, workflow aditivo que publica los bundles
// Tauri junto a Electron y las variables de entorno de firma documentadas.
const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const GUI_DIR = path.join(__dirname, '..');
const ROOT = path.join(GUI_DIR, '..');
const TAURI_DIR = path.join(GUI_DIR, 'src-tauri');

function run() {
  console.log('--- TEST CONTRATO EMPAQUETADO/RELEASE/UPDATER TAURI (T5) ---');
  const { check, finish } = createChecker();

  const files = {
    flake: path.join(ROOT, 'flake.nix'),
    binaries: path.join(ROOT, 'binaries.nix'),
    releaseYml: path.join(ROOT, '.github', 'workflows', 'release.yml'),
    ciYml: path.join(ROOT, '.github', 'workflows', 'ci.yml'),
    tauriConf: path.join(TAURI_DIR, 'tauri.conf.json'),
    cargoToml: path.join(TAURI_DIR, 'Cargo.toml'),
    mainRs: path.join(TAURI_DIR, 'src', 'main.rs'),
    updaterRs: path.join(TAURI_DIR, 'src', 'updater.rs'),
    capabilities: path.join(TAURI_DIR, 'capabilities', 'default.json'),
    readme: path.join(TAURI_DIR, 'README.md'),
    shellNix: path.join(TAURI_DIR, 'shell.nix'),
    iconIco: path.join(TAURI_DIR, 'icons', 'icon.ico'),
  };
  const missing = Object.entries(files)
    .filter(([, file]) => !fs.existsSync(file))
    .map(([name]) => name);
  check('existen los archivos de empaquetado y configuración de T5', missing.length === 0, missing.join(','));
  if (missing.length > 0) {
    finish();
    return;
  }

  const source = {};
  for (const [name, file] of Object.entries(files)) {
    source[name] = fs.readFileSync(file, 'utf8');
  }
  const conf = JSON.parse(source.tauriConf);
  const capabilities = JSON.parse(source.capabilities);

  // 1. tauri.conf.json: bundle activo con deb/AppImage/NSIS y updater firmado.
  check(
    'tauri.conf.json activa el bundle y declara targets deb, appimage y nsis',
    conf.bundle &&
      conf.bundle.active === true &&
      Array.isArray(conf.bundle.targets) &&
      ['deb', 'appimage', 'nsis'].every((target) => conf.bundle.targets.includes(target)),
    JSON.stringify(conf.bundle)
  );
  check(
    'tauri.conf.json declara iconos png e ico para el bundle',
    conf.bundle &&
      Array.isArray(conf.bundle.icon) &&
      conf.bundle.icon.includes('icons/icon.png') &&
      conf.bundle.icon.includes('icons/icon.ico')
  );
  check(
    'tauri.conf.json pide createUpdaterArtifacts',
    conf.bundle && conf.bundle.createUpdaterArtifacts === true,
    JSON.stringify(conf.bundle && conf.bundle.createUpdaterArtifacts)
  );
  const updaterConf = conf.plugins && conf.plugins.updater;
  check(
    'plugins.updater apunta al latest.json de los releases del repo',
    updaterConf &&
      Array.isArray(updaterConf.endpoints) &&
      updaterConf.endpoints.includes(
        'https://github.com/cestila/ConduitOmniChat/releases/latest/download/latest.json'
      ),
    JSON.stringify(updaterConf && updaterConf.endpoints)
  );
  check(
    'plugins.updater lleva una pubkey placeholder (nunca una clave privada)',
    updaterConf &&
      typeof updaterConf.pubkey === 'string' &&
      updaterConf.pubkey.length > 0 &&
      /REPLACE_WITH|PLACEHOLDER/i.test(updaterConf.pubkey) &&
      !/PRIVATE KEY/i.test(source.tauriConf),
    JSON.stringify(updaterConf && updaterConf.pubkey)
  );
  check(
    'el repo no contiene la clave privada de firma del updater',
    !Object.values(source).some(
      (text) =>
        text.includes('TAURI_SIGNING_PRIVATE_KEY=') &&
        !text.includes('TAURI_SIGNING_PRIVATE_KEY_PASSWORD') // workflow/env docs only, no key value
    ) || !/untrusted comment:\s*\n?.*RWS/i.test(JSON.stringify(source))
  );

  // 2. Plugin updater cableado en Cargo.toml, main.rs y capabilities.
  check(
    'Cargo.toml declara tauri-plugin-updater = "2"',
    /^tauri-plugin-updater\s*=\s*"2"/m.test(source.cargoToml)
  );
  check(
    'main.rs registra tauri-plugin-updater y administra UpdaterState',
    /\.plugin\(tauri_plugin_updater::Builder::new\(\)\.build\(\)\)/.test(source.mainRs) &&
      /app\.manage\(updater::UpdaterState::default\(\)\)/.test(source.mainRs)
  );
  check(
    'capabilities/default.json pide el permiso updater:default',
    Array.isArray(capabilities.permissions) &&
      capabilities.permissions.includes('updater:default')
  );

  // 3. updater.rs: backend real del plugin, sin el stub de "not available".
  check(
    'updater.rs ya no devuelve el mensaje "self-update backend is not available"',
    !source.updaterRs.includes('self-update backend is not available') &&
      !source.updaterRs.includes('SELF_UPDATE_UNAVAILABLE')
  );
  check(
    'updater.rs usa tauri_plugin_updater (check/download/install)',
    /use tauri_plugin_updater::(?:\{[^}]*UpdaterExt|UpdaterExt)/.test(source.updaterRs) &&
      /\.check\(\)/.test(source.updaterRs) &&
      /\.download\(/.test(source.updaterRs) &&
      /\.install\(/.test(source.updaterRs)
  );
  check(
    'updater.rs emite conduit:appUpdateEvent con los tipos que escucha el renderer',
    source.updaterRs.includes('conduit:appUpdateEvent') &&
      ['checking-for-update', 'update-available', 'update-not-available', 'download-progress', 'update-downloaded', 'update-error'].every(
        (type) => source.updaterRs.includes(type)
      )
  );
  check(
    'updater.rs conserva los packagingMode y el mensaje exacto "No downloaded update ready to install"',
    ['dev', 'win32-portable', 'win32-nsis', 'darwin', 'archive', 'nix-appimage', 'appimage-readonly', 'appimage', 'unknown'].every(
      (mode) => source.updaterRs.includes(`"${mode}"`)
    ) && source.updaterRs.includes('No downloaded update ready to install')
  );

  // 4. Nix: flake con buildRustPackage de gui/src-tauri, bin precompilado y devShell.
  check(
    'flake.nix construye gui/src-tauri con rustPlatform.buildRustPackage y Cargo.lock',
    /rustPlatform\.buildRustPackage/.test(source.flake) &&
      /cargoRoot\s*=\s*"gui\/src-tauri"/.test(source.flake) &&
      /Cargo\.lock/.test(source.flake)
  );
  check(
    'flake.nix expone conduit-gui-tauri y conserva los outputs existentes',
    /conduit-gui-tauri\s*=/.test(source.flake) &&
      /conduit-gui-tauri-bin\s*=/.test(source.flake) &&
      /default\s*=\s*conduit-gui-bin/.test(source.flake) &&
      /conduit-gui\s*=\s*conduit-gui-bin/.test(source.flake) &&
      /conduit-gui-source\s*=/.test(source.flake) &&
      /conduitd-source\s*=/.test(source.flake)
  );
  check(
    'flake.nix lee binaries.tauriAppImageHash para el binario Tauri precompilado',
    source.flake.includes('binaries.tauriAppImageHash') &&
      /tauriAppImageHash\s*=/.test(source.binaries)
  );
  check(
    'binaries.nix mantiene version, appImageHash y conduitdHash',
    /version\s*=\s*"/.test(source.binaries) &&
      /appImageHash\s*=/.test(source.binaries) &&
      /conduitdHash\s*=/.test(source.binaries)
  );
  check(
    'flake.nix define devShells con las deps de build.rs/Tauri/GStreamer',
    /devShells/.test(source.flake) &&
      ['protobuf', 'gtk3', 'libsoup_3', 'librsvg', 'glib', 'openssl', 'gst_all_1', 'gst-plugins-bad', 'gst-plugins-good', 'gst-plugins-ugly', 'gst-libav'].every(
        (pkg) => source.flake.includes(pkg)
      ) &&
      /webkit2gtk-4_1/.test(source.flake) &&
      /webkitgtk_4_1/.test(source.flake)
  );
  check(
    'shell.nix conserva el entorno de desarrollo de Tauri',
    ['protobuf', 'webkitgtk_4_1', 'webkit2gtk-4_1', 'gtk3', 'libsoup_3', 'librsvg', 'glib', 'openssl', 'gst_all_1'].every(
      (token) => source.shellNix.includes(token)
    )
  );

  // 5. Release aditivo: job tauri + publicación única + hashes de Nix.
  check(
    'release.yml agrega un job tauri sin quitar electron ni goreleaser',
    /\btauri:\s*$/m.test(source.releaseYml) &&
      /\belectron:\s*$/m.test(source.releaseYml) &&
      /\bgoreleaser:\s*$/m.test(source.releaseYml) &&
      /electron-builder/.test(source.releaseYml)
  );
  check(
    'release.yml instala deps de Tauri (webkit2gtk 4.1, gtk3, libsoup3, librsvg, protobuf, gstreamer)',
    ['libwebkit2gtk-4.1-dev', 'libgtk-3-dev', 'libsoup-3.0-dev', 'librsvg2-dev', 'protobuf-compiler', 'gstreamer'].every(
      (pkg) => source.releaseYml.includes(pkg)
    )
  );
  check(
    'release.yml compila bundles Tauri deb/appimage (linux) y nsis (windows)',
    source.releaseYml.includes('deb,appimage') && source.releaseYml.includes('nsis')
  );
  check(
    'release.yml usa la clave de firma sólo por env/secrets de CI',
    source.releaseYml.includes('TAURI_SIGNING_PRIVATE_KEY') &&
      source.releaseYml.includes('TAURI_SIGNING_PRIVATE_KEY_PASSWORD') &&
      /secrets\.TAURI_SIGNING_PRIVATE_KEY/.test(source.releaseYml) &&
      !/RWS[A-Za-z0-9+/=]{40,}/.test(source.releaseYml)
  );
  check(
    'release.yml genera latest.json con las firmas y URLs de los bundles Tauri',
    source.releaseYml.includes('latest.json') &&
      source.releaseYml.includes('.sig') &&
      source.releaseYml.includes('platforms')
  );
  check(
    'el job de publicación espera a tauri y sube sus artefactos junto a Electron',
    /needs:\s*\[[^\]]*tauri[^\]]*\]/.test(source.releaseYml) &&
      /publish-desktop|publish-electron/.test(source.releaseYml) &&
      /dist\/\*/.test(source.releaseYml)
  );
  check(
    'release.yml publica Electron aunque fallen las legs Tauri (R4-001)',
    /needs:\s*\[[^\]]*goreleaser[^\]]*electron[^\]]*tauri[^\]]*\]/.test(source.releaseYml) &&
      /if:\s*\$\{\{\s*!cancelled\(\)\s*&&\s*needs\.goreleaser\.result == 'success'\s*&&\s*needs\.electron\.result == 'success'\s*\}\}/.test(
        source.releaseYml
      ) &&
      !/needs\.tauri\.result/.test(source.releaseYml)
  );
  check(
    'release.yml no publica un latest.json vacío cuando no hubo bundles Tauri (R4-001)',
    /if not platforms:/.test(source.releaseYml) && /raise SystemExit\(0\)/.test(source.releaseYml)
  );
  check(
    'release.yml inyecta la pubkey real del updater desde CI y falla si queda el placeholder (R4-002)',
    /TAURI_UPDATER_PUBLIC_KEY: \$\{\{ secrets\.TAURI_UPDATER_PUBLIC_KEY \}\}/.test(source.releaseYml) &&
      source.releaseYml.includes('c.plugins.updater.pubkey=process.env.TAURI_UPDATER_PUBLIC_KEY') &&
      /\*REPLACE_WITH\*|\*PLACEHOLDER\*/.test(source.releaseYml) &&
      /::error::.*TAURI_UPDATER_PUBLIC_KEY/.test(source.releaseYml)
  );
  check(
    'nix-hashes recalcula también tauriAppImageHash',
    /tauriAppImageHash/.test(source.releaseYml) &&
      /nix-hashes:/.test(source.releaseYml)
  );

  // 6. README: comandos exactos de build/release y variables de firma.
  [ 'nix build .#conduit-gui-tauri', 'nix develop', 'cargo test', 'tauri build', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'latest.json', 'tauriAppImageHash' ].forEach(
    (token) => {
      check(`README documenta "${token}"`, source.readme.includes(token));
    }
  );
  check('README documenta que la clave privada vive en CI y no en el repo', /secreto|secret|privada|private/i.test(source.readme) && source.readme.includes('TAURI_SIGNING_PRIVATE_KEY'));

  finish();
}

run();
