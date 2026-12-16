// Contrato de la reescritura shell-side de `local-media://` (T4, gap (a)):
// el renderer (`gui/src/app.js:2165,5742-5745,5778`) emite
// `local-media://<encodeURIComponent(absPath)>`, una forma que `http::Uri` (y por
// lo tanto wry) rechaza porque exige authority no vacía y no admite `%2F` en
// ella. Sin tocar el renderer, el shim reescribe esa URL a la forma
// `local-media://localhost/<path percent-encoded>` que el handler Rust ya acepta,
// preservando mayúsculas (el path no se normaliza a minúsculas; solo el host).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createChecker } = require('./dom-harness');

const SHIM_DIR = path.join(__dirname, '..', 'src-tauri', 'shim');
const REWRITE_PATH = path.join(SHIM_DIR, 'local-media-url.js');
const DISPATCHER_RS = path.join(__dirname, '..', 'src-tauri', 'src', 'dispatcher.rs');

function makeFakeDom() {
  const applied = [];
  function Element() {}
  Object.defineProperty(Element.prototype, 'innerHTML', {
    configurable: true,
    get() { return this._html || ''; },
    set(value) { this._html = value; applied.push(['innerHTML', value]); },
  });
  Element.prototype.setAttribute = function setAttribute(name, value) {
    applied.push(['setAttribute:' + name, value]);
  };
  Element.prototype.insertAdjacentHTML = function insertAdjacentHTML(position, value) {
    applied.push(['insertAdjacentHTML:' + position, value]);
  };
  function HTMLImageElement() {}
  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true,
    get() { return this._src || ''; },
    set(value) { this._src = value; applied.push(['img.src', value]); },
  });
  function HTMLMediaElement() {}
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    configurable: true,
    get() { return this._src || ''; },
    set(value) { this._src = value; applied.push(['media.src', value]); },
  });
  function HTMLVideoElement() {}
  Object.defineProperty(HTMLVideoElement.prototype, 'poster', {
    configurable: true,
    get() { return this._poster || ''; },
    set(value) { this._poster = value; applied.push(['video.poster', value]); },
  });
  return {
    applied,
    sandbox: {
      Element,
      HTMLImageElement,
      HTMLMediaElement,
      HTMLVideoElement,
    },
  };
}

async function run() {
  console.log('--- TEST REESCRITURA local-media:// (T4) ---');
  const { check, finish } = createChecker();

  const exists = fs.existsSync(REWRITE_PATH);
  check('existe gui/src-tauri/shim/local-media-url.js', exists, REWRITE_PATH);
  if (!exists) {
    finish();
    return;
  }

  const rewrite = require(REWRITE_PATH);
  check(
    'el módulo exporta rewriteLocalMediaUrl/rewriteLocalMediaText/installLocalMediaRewrite',
    typeof rewrite.rewriteLocalMediaUrl === 'function' &&
      typeof rewrite.rewriteLocalMediaText === 'function' &&
      typeof rewrite.installLocalMediaRewrite === 'function'
  );

  // 1. Forma del renderer → forma que http::Uri acepta, preservando mayúsculas.
  check(
    'reescribe local-media://<percent-encoded> a local-media://localhost/<path>',
    rewrite.rewriteLocalMediaUrl('local-media://%2Fhome%2FUser%2Fphotos%2FPhoto.PNG') ===
      'local-media://localhost/home/User/photos/Photo.PNG',
    rewrite.rewriteLocalMediaUrl('local-media://%2Fhome%2FUser%2Fphotos%2FPhoto.PNG')
  );
  check(
    'preserva mayúsculas del path (no lo normaliza a minúsculas)',
    rewrite.rewriteLocalMediaUrl('local-media://%2FHome%2FMixedCase%2FFile.WEBM') ===
      'local-media://localhost/Home/MixedCase/File.WEBM'
  );
  check(
    'percent-encodea espacios, paréntesis, apóstrofes y % para que la URL siga siendo inerte en atributos',
    rewrite.rewriteLocalMediaUrl('local-media://' + encodeURIComponent("/home/user/a b(c)'d%.png")) ===
      'local-media://localhost/home/user/a%20b%28c%29%27d%25.png',
    rewrite.rewriteLocalMediaUrl('local-media://' + encodeURIComponent("/home/user/a b(c)'d%.png"))
  );
  check(
    'acepta la forma sin encodeURIComponent (local-media:///abs/path)',
    rewrite.rewriteLocalMediaUrl('local-media:///home/user/a.png') ===
      'local-media://localhost/home/user/a.png'
  );

  // 2. Idempotencia y no interferencia.
  check(
    'la forma localhost ya válida queda intacta',
    rewrite.rewriteLocalMediaUrl('local-media://localhost/home/User/Photo.PNG') ===
      'local-media://localhost/home/User/Photo.PNG'
  );
  check(
    'aplicarla dos veces da el mismo resultado',
    rewrite.rewriteLocalMediaUrl(rewrite.rewriteLocalMediaUrl('local-media://%2Fhome%2FUser%2FA.PNG')) ===
      'local-media://localhost/home/User/A.PNG'
  );
  check(
    'URLs ajenas quedan intactas',
    rewrite.rewriteLocalMediaUrl('https://example.com/a.png') === 'https://example.com/a.png' &&
      rewrite.rewriteLocalMediaUrl('file:///home/user/a.png') === 'file:///home/user/a.png' &&
      rewrite.rewriteLocalMediaUrl('') === ''
  );
  check(
    'percent-encoding inválido o vacío no lanza y queda intacto',
    rewrite.rewriteLocalMediaUrl('local-media://%E0%A4%A') === 'local-media://%E0%A4%A' &&
      rewrite.rewriteLocalMediaUrl('local-media://') === 'local-media://'
  );

  // 3. Texto (innerHTML): reescribe todas las apariciones dentro de atributos.
  const html = '<img src="local-media://%2Fhome%2FUser%2FPhoto.PNG" alt="x"><a href="https://x/y">y</a> local-media://%2Fnot%2Fa%2Furl no-es-url';
  const rewrittenHtml = rewrite.rewriteLocalMediaText(html);
  check(
    'rewriteLocalMediaText reescribe las URLs local-media dentro de innerHTML',
    rewrittenHtml.includes('src="local-media://localhost/home/User/Photo.PNG"'),
    rewrittenHtml
  );
  check(
    'rewriteLocalMediaText no toca URLs ajenas ni texto normal',
    rewrittenHtml.includes('href="https://x/y"') && rewrittenHtml.includes('no-es-url'),
    rewrittenHtml
  );
  check(
    'rewriteLocalMediaText reescribe URLs dentro de strings JS de un onclick',
    rewrite
      .rewriteLocalMediaText(`<div onclick="open('local-media://%2Fhome%2FUser%2FA%20B.PNG')">`)
      .includes("open('local-media://localhost/home/User/A%20B.PNG')")
  );

  // 4. Parche de DOM: innerHTML, src, poster y setAttribute.
  const { applied, sandbox } = makeFakeDom();
  const patched = rewrite.installLocalMediaRewrite(sandbox);
  check('installLocalMediaRewrite informa que instaló el parche', patched === true);

  const img = new sandbox.HTMLImageElement();
  img.src = 'local-media://%2Fhome%2FUser%2FPhoto.PNG';
  check(
    'el setter src de <img> reescribe la URL antes de asignarla',
    applied.some(([name, value]) => name === 'img.src' && value === 'local-media://localhost/home/User/Photo.PNG'),
    JSON.stringify(applied)
  );

  const media = new sandbox.HTMLMediaElement();
  media.src = 'local-media://%2Fhome%2FUser%2FClip.MP4';
  check(
    'el setter src de <audio>/<video> reescribe la URL',
    applied.some(([name, value]) => name === 'media.src' && value === 'local-media://localhost/home/User/Clip.MP4'),
    JSON.stringify(applied)
  );

  const video = new sandbox.HTMLVideoElement();
  video.poster = 'local-media://%2Fhome%2FUser%2FPoster.PNG';
  check(
    'el setter poster de <video> reescribe la URL',
    applied.some(([name, value]) => name === 'video.poster' && value === 'local-media://localhost/home/User/Poster.PNG'),
    JSON.stringify(applied)
  );

  const el = new sandbox.Element();
  el.innerHTML = '<img src="local-media://%2Fhome%2FUser%2FPhoto.PNG">';
  check(
    'el setter innerHTML reescribe las URLs antes de parsear el HTML',
    applied.some(
      ([name, value]) =>
        name === 'innerHTML' && value === '<img src="local-media://localhost/home/User/Photo.PNG">'
    ),
    JSON.stringify(applied)
  );

  applied.length = 0;
  el.setAttribute('src', 'local-media://%2Fhome%2FUser%2FPhoto.PNG');
  check(
    'setAttribute("src", …) reescribe la URL',
    applied.some(
      ([name, value]) => name === 'setAttribute:src' && value === 'local-media://localhost/home/User/Photo.PNG'
    ),
    JSON.stringify(applied)
  );

  applied.length = 0;
  el.setAttribute('title', 'local-media://%2Fhome%2FUser%2FPhoto.PNG');
  check(
    'setAttribute de atributos que no son URL no se toca',
    applied.some(([name, value]) => name === 'setAttribute:title' && value === 'local-media://%2Fhome%2FUser%2FPhoto.PNG'),
    JSON.stringify(applied)
  );

  applied.length = 0;
  el.insertAdjacentHTML('beforeend', '<img src="local-media://%2Fhome%2FUser%2FA%2FB.PNG">');
  check(
    'insertAdjacentHTML reescribe las URLs del HTML insertado',
    applied.some(
      ([name, value]) =>
        name === 'insertAdjacentHTML:beforeend' &&
        value === '<img src="local-media://localhost/home/User/A/B.PNG">'
    ),
    JSON.stringify(applied)
  );

  // 5. Contexto de navegador: el script se autoinstala y no falla sin DOM.
  const empty = rewrite.installLocalMediaRewrite({});
  check('installLocalMediaRewrite no falla si el DOM no existe', empty === false);

  const browserDom = makeFakeDom();
  browserDom.sandbox.console = { warn() {}, log() {}, error() {} };
  vm.createContext(browserDom.sandbox);
  vm.runInContext(fs.readFileSync(REWRITE_PATH, 'utf8'), browserDom.sandbox, { filename: 'local-media-url.js' });
  const browserImg = new browserDom.sandbox.HTMLImageElement();
  browserImg.src = 'local-media://%2Fhome%2FUser%2FInBrowser.PNG';
  check(
    'en contexto de navegador (sin module) el script se autoinstala y reescribe',
    browserDom.applied.some(
      ([name, value]) => name === 'img.src' && value === 'local-media://localhost/home/User/InBrowser.PNG'
    ),
    JSON.stringify(browserDom.applied)
  );

  // 6. Rust inyecta el script en la initialization script, antes del shim.
  const dispatcherRs = fs.readFileSync(DISPATCHER_RS, 'utf8');
  check(
    'dispatcher.rs inyecta shim/local-media-url.js en el initialization script',
    /include_str!\("\.\.\/shim\/local-media-url\.js"\)/.test(dispatcherRs)
  );
  check(
    'el initialization script ordena mapa de canales, reescritura de URL y shim',
    /LOCAL_MEDIA_URL_JS[\s\S]{0,400}SHIM_JS/.test(dispatcherRs),
    'falta la concatenación channels → local-media-url → conduit-shim'
  );

  finish();
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
