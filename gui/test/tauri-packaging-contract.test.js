// Contrato de empaquetado, release y backend del updater (T5).
//
// El comportamiento de Rust lo pinnean los tests `#[cfg(test)]` (cargo test);
// acá se verifica el contrato que sostiene el empaquetado y el release:
// flake/binaries con la app Tauri, targets y updater firmado en tauri.conf.json,
// plugin updater registrado en Rust, workflow de Tauri (T5b retiró el job
// electron) y las variables de entorno de firma documentadas.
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
    'tauri.conf.json activa bundleMediaFramework para AppImage Linux',
    conf.bundle &&
      conf.bundle.linux &&
      conf.bundle.linux.appimage &&
      conf.bundle.linux.appimage.bundleMediaFramework === true,
    JSON.stringify(conf.bundle && conf.bundle.linux)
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
    'Cargo.toml declara tauri-plugin-dialog con feature xdg-portal',
    /tauri-plugin-dialog\s*=\s*\{[^}]*default-features\s*=\s*false[^}]*features\s*=\s*\[[^\]]*"xdg-portal"/.test(source.cargoToml)
  );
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
  // T5b retiró el shell Electron: `default` y `conduit-gui` apuntan al shell
  // Tauri y ya no existen los outputs Electron `conduit-gui-bin` (AppImage
  // precompilado) ni `conduit-gui-source` (buildNpmPackage con electron).
  check(
    'flake.nix expone el shell Tauri como default/conduit-gui y conserva conduitd',
    /conduit-gui-tauri\s*=/.test(source.flake) &&
      /conduit-gui-tauri-bin\s*=/.test(source.flake) &&
      /default\s*=\s*conduit-gui-tauri-src/.test(source.flake) &&
      /conduit-gui\s*=\s*conduit-gui-tauri-src/.test(source.flake) &&
      /conduitd\s*=\s*conduitd-bin/.test(source.flake) &&
      /conduitd-source\s*=/.test(source.flake) &&
      !/conduit-gui-bin\s*=/.test(source.flake) &&
      !/conduit-gui-source\s*=/.test(source.flake)
  );
  check(
    'flake.nix lee binaries.tauriAppImageHash para el binario Tauri precompilado',
    source.flake.includes('binaries.tauriAppImageHash') &&
      /tauriAppImageHash\s*=/.test(source.binaries)
  );
  // T5b retiró `appImageHash` (AppImage `Conduit-<version>.AppImage` de
  // Electron): binaries.nix conserva la versión, el AppImage Tauri y conduitd.
  check(
    'binaries.nix mantiene version, tauriAppImageHash y conduitdHash (sin appImageHash de Electron)',
    /version\s*=\s*"/.test(source.binaries) &&
      /tauriAppImageHash\s*=/.test(source.binaries) &&
      /conduitdHash\s*=/.test(source.binaries) &&
      !/^\s*appImageHash\s*=/m.test(source.binaries)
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

  // 5. Release: job tauri + publicación única + hashes de Nix. T5b retiró el job
  //    `electron` y electron-builder junto con el shell Electron.
  check(
    'release.yml conserva goreleaser y el job tauri y ya no tiene el job electron',
    /\btauri:\s*$/m.test(source.releaseYml) &&
      /\bgoreleaser:\s*$/m.test(source.releaseYml) &&
      !/\belectron:\s*$/m.test(source.releaseYml) &&
      !/electron-builder/.test(source.releaseYml)
  );
  check(
    'release.yml instala deps de Tauri (webkit2gtk 4.1, gtk3, libsoup3, librsvg, protobuf, gstreamer)',
    ['libwebkit2gtk-4.1-dev', 'libgtk-3-dev', 'libsoup-3.0-dev', 'librsvg2-dev', 'protobuf-compiler', 'gstreamer'].every(
      (pkg) => source.releaseYml.includes(pkg)
    )
  );
  check(
    'release.yml instala protoc en Windows para compilar conduit.proto',
    source.releaseYml.includes('install protoc (windows)') &&
      source.releaseYml.includes("runner.os == 'Windows'") &&
      source.releaseYml.includes('PROTOC=')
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
    'el job de publicación espera a goreleaser y tauri y sube sus artefactos',
    /needs:\s*\[[^\]]*goreleaser[^\]]*tauri[^\]]*\]/.test(source.releaseYml) &&
      /publish-desktop/.test(source.releaseYml) &&
      /dist\/\*/.test(source.releaseYml)
  );
  // T5b conserva la degradación aditiva de T5 (R4-001) en su forma corregida:
  // publish-desktop ya no depende de Electron y su `if` de job ignora a
  // propósito `needs.tauri.result`, así que un fallo de las legs Tauri no
  // bloquea la publicación de los assets de goreleaser; pero la descarga de los
  // artifacts Tauri sí está gateada por `needs.tauri.result == 'success'` y sin
  // `continue-on-error`, así que un fallo real de descarga rompe el job en vez
  // de publicar un release sin los bundles.
  const publishDesktopJob = (
    source.releaseYml.match(/\n  publish-desktop:\n([\s\S]*?)(?=\n  [a-z][a-z0-9-]*:\n|$)/) || [null, '']
  )[1];
  const publishDesktopJobIf = (publishDesktopJob.match(/\n    if: (.+)/) || [null, ''])[1].trim();
  const downloadTauriArtifacts = (
    publishDesktopJob.match(
      /\n      - uses: actions\/download-artifact@v4\n([\s\S]*?)(?=\n      - |$)/
    ) || [null, '']
  )[1];
  check(
    'release.yml publica los assets de goreleaser aunque fallen las legs Tauri (R4-001)',
    /needs:\s*\[[^\]]*goreleaser[^\]]*tauri[^\]]*\]/.test(publishDesktopJob) &&
      publishDesktopJobIf === "${{ !cancelled() && needs.goreleaser.result == 'success' }}" &&
      !publishDesktopJobIf.includes('needs.tauri.result') &&
      !/needs\.electron\.result/.test(source.releaseYml),
    `job if: ${publishDesktopJobIf}`
  );
  check(
    'release.yml gatea la descarga de artifacts Tauri y no se traga el fallo (R4-001)',
    /^        if: \$\{\{ needs\.tauri\.result == 'success' \}\}$/m.test(downloadTauriArtifacts) &&
      !/continue-on-error/.test(downloadTauriArtifacts),
    JSON.stringify(downloadTauriArtifacts)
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
    'nix-hashes recalcula conduitdHash y tauriAppImageHash (sin AppImage de Electron)',
    /tauriAppImageHash/.test(source.releaseYml) &&
      /nix-hashes:/.test(source.releaseYml) &&
      !/Conduit-\$\{VERSION\}\.AppImage/.test(source.releaseYml)
  );
  const nixHashesJob = (
    source.releaseYml.match(/\n  nix-hashes:\n([\s\S]*?)(?=\n  [a-z][a-z0-9-]*:\n|$)/) || [null, '']
  )[1];
  check(
    'nix-hashes declara un if explícito sobre goreleaser y publish-desktop',
    /needs:\s*\[[^\]]*goreleaser[^\]]*publish-desktop[^\]]*\]/.test(nixHashesJob) &&
      /^\s+if:.*needs\.goreleaser\.result == 'success'.*needs\.publish-desktop\.result == 'success'/m.test(nixHashesJob),
    nixHashesJob.slice(0, 200)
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
