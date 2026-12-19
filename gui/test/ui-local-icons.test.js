// Los íconos de Font Awesome se sirven desde el árbol local (sin CDN):
// el shell tiene que verse completo aunque no haya red. Prueba estructural de
// los assets vendorizados y del <link> en index.html.
// Ejecutar con: node test/ui-local-icons.test.js

const fs = require('fs');
const path = require('path');
const { createChecker } = require('./dom-harness');

const srcDir = path.join(__dirname, '..', 'src');
const indexHtml = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');
const cssPath = path.join(srcDir, 'vendor', 'fontawesome', 'css', 'all.min.css');
const notice = fs.readFileSync(path.join(__dirname, '..', '..', 'NOTICE'), 'utf8');

const { check, finish } = createChecker();

check('index.html enlaza Font Awesome local', indexHtml.includes('href="vendor/fontawesome/css/all.min.css"'));
check('index.html ya no depende del CDN de cdnjs', !indexHtml.includes('cdnjs'));
check('index.html no conserva hojas externas de íconos', !/<link[^>]+href="https?:\/\//.test(indexHtml));
check('el CSS vendorizado de Font Awesome existe', fs.existsSync(cssPath));

let css = '';
if (fs.existsSync(cssPath)) css = fs.readFileSync(cssPath, 'utf8');

const fontUrls = Array.from(new Set(Array.from(css.matchAll(/url\(\.\.\/webfonts\/([^)]+)\)/g)).map(m => m[1])));
check('el CSS local referencia las webfonts esperadas', fontUrls.length > 0, `encontradas ${fontUrls.length}`);

let missing = [];
let empty = [];
for (const file of fontUrls) {
  const fontPath = path.join(srcDir, 'vendor', 'fontawesome', 'webfonts', file);
  if (!fs.existsSync(fontPath)) {
    missing.push(file);
    continue;
  }
  if (fs.statSync(fontPath).size === 0) empty.push(file);
}
check('todas las webfonts referenciadas existen', missing.length === 0, missing.join(', '));
check('ninguna webfont está vacía', empty.length === 0, empty.join(', '));
check('NOTICE acredita la licencia de Font Awesome', /Font Awesome/i.test(notice));

finish();
