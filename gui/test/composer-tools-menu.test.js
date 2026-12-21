// Verifica la estructura y comportamiento del menú contextual de herramientas
// de envío (#composer-tools-menu) y la barra de formato colapsable.
// Ejecutar con: node test/composer-tools-menu.test.js

const fs = require('fs');
const path = require('path');
const { createHarness, createChecker } = require('./dom-harness');

async function run() {
  const { check, finish } = createChecker();
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');

  // 1. Estructura HTML en .composer-actions-left
  const leftBlockMatch = indexHtml.match(/<div class="composer-actions-left">([\s\S]*?)<\/div>\s*<div class="composer-input-wrapper">/);
  check('existe bloque .composer-actions-left', Boolean(leftBlockMatch));
  const leftBlock = leftBlockMatch ? leftBlockMatch[1] : '';

  check(
    'trigger #btn-composer-tools tiene aria-haspopup="menu", aria-expanded="false" y aria-controls="composer-tools-menu"',
    /id="btn-composer-tools"[^>]*aria-haspopup="menu"/.test(leftBlock) &&
      /id="btn-composer-tools"[^>]*aria-expanded="false"/.test(leftBlock) &&
      /id="btn-composer-tools"[^>]*aria-controls="composer-tools-menu"/.test(leftBlock)
  );
  check(
    '#composer-tools-menu aparece inmediatamente después del trigger',
    /<\/button>\s*<div id="composer-tools-menu" class="composer-tools-menu hidden">/.test(leftBlock)
  );
  check(
    'el contenedor de items usa focusgroup="menu nomemory" y aria-labelledby="btn-composer-tools"',
    /focusgroup="menu nomemory"[^>]*aria-labelledby="btn-composer-tools"/.test(leftBlock)
  );
  check('el menú incluye separador <hr aria-hidden="true">', /<hr[^>]*aria-hidden="true"/.test(leftBlock));

  const menuInnerMatch = leftBlock.match(/<div id="composer-tools-menu"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/);
  const menuInner = menuInnerMatch ? menuInnerMatch[1] : '';
  const expectedToolIds = [
    'btn-attach-file',
    'btn-create-poll',
    'btn-share-location',
    'btn-share-contact',
    'btn-interactive-message',
    'btn-toggle-format-bar',
    'btn-schedule-message',
    'btn-silent-message',
  ];
  for (const id of expectedToolIds) {
    check(`#${id} vive dentro de #composer-tools-menu`, menuInner.includes(`id="${id}"`));
  }

  check(
    'no quedan handlers inline onclick en los botones de compartir ubicación/contacto',
    !leftBlock.includes('onclick=')
  );
  check(
    '#btn-toggle-format-bar y #btn-silent-message son menuitemcheckbox con aria-checked="false"',
    /id="btn-toggle-format-bar"[^>]*role="menuitemcheckbox"[^>]*aria-checked="false"/.test(menuInner) &&
      /id="btn-silent-message"[^>]*role="menuitemcheckbox"[^>]*aria-checked="false"/.test(menuInner)
  );

  // Sólo #btn-composer-tools y #btn-emoji-picker quedan fuera del menú en .composer-actions-left
  const outsideMenu = leftBlock.replace(/<div id="composer-tools-menu"[\s\S]*?<\/div>\s*<\/div>/, '');
  const topLevelButtons = outsideMenu.match(/<button\b/g) || [];
  check(
    '.composer-actions-left solo deja 2 botones visibles (trigger + emoji)',
    topLevelButtons.length === 2 && outsideMenu.includes('id="btn-composer-tools"') && outsideMenu.includes('id="btn-emoji-picker"'),
    `encontrados ${topLevelButtons.length}`
  );
  check(
    '#composer-format-bar inicia colapsada (.hidden)',
    /id="composer-format-bar"[^>]*class="composer-format-bar hidden"/.test(indexHtml)
  );

  // 2. Comportamiento en runtime
  const app = createHarness({
    conversations: [
      { id: 'c-active', title: 'Chat activo', is_group: true },
      { id: 'c-left', title: 'Grupo abandonado', is_group: true, left_at_unix: 1700000000 },
    ],
  });
  await app.start();

  const doc = app.documentStub;
  const trigger = doc.getElementById('btn-composer-tools');
  const menu = doc.getElementById('composer-tools-menu');
  const emojiPanel = doc.getElementById('emoji-panel');
  const formatBar = doc.getElementById('composer-format-bar');
  const formatToggle = doc.getElementById('btn-toggle-format-bar');
  const silentBtn = doc.getElementById('btn-silent-message');
  const dot = doc.getElementById('composer-tools-dot');

  // El harness crea elementos sin clases iniciales de index.html: replicar estado inicial.
  menu.classList.add('hidden');
  emojiPanel.classList.add('hidden');
  formatBar.classList.add('hidden');
  dot.classList.add('hidden');

  const opened = app.sandbox.toggleComposerToolsMenu(true);
  check(
    'abrir el menú quita .hidden y actualiza aria-expanded="true"',
    opened === true && !menu.classList.contains('hidden') && trigger.getAttribute('aria-expanded') === 'true'
  );

  app.sandbox.toggleEmojiPanel(true);
  check(
    'abrir el panel de emojis cierra #composer-tools-menu',
    !emojiPanel.classList.contains('hidden') && menu.classList.contains('hidden') && trigger.getAttribute('aria-expanded') === 'false'
  );

  app.sandbox.toggleComposerToolsMenu(true);
  check(
    'abrir #composer-tools-menu cierra #emoji-panel',
    !menu.classList.contains('hidden') && emojiPanel.classList.contains('hidden')
  );

  const fmtOn = app.sandbox.toggleComposerFormatBar();
  check(
    'toggleComposerFormatBar muestra la barra, marca aria-checked y enciende el indicador',
    fmtOn === true &&
      !formatBar.classList.contains('hidden') &&
      formatToggle.getAttribute('aria-checked') === 'true' &&
      !dot.classList.contains('hidden')
  );

  const fmtOff = app.sandbox.toggleComposerFormatBar(false);
  check(
    'ocultar la barra de formato apaga el indicador si silencio está desactivado',
    fmtOff === false &&
      formatBar.classList.contains('hidden') &&
      formatToggle.getAttribute('aria-checked') === 'false' &&
      dot.classList.contains('hidden')
  );

  const silentOn = app.sandbox.toggleSilentSend();
  check(
    'toggleSilentSend(on) marca aria-checked="true" y enciende el indicador',
    silentOn === true && silentBtn.getAttribute('aria-checked') === 'true' && !dot.classList.contains('hidden')
  );
  const silentOff = app.sandbox.toggleSilentSend();
  check(
    'toggleSilentSend(off) marca aria-checked="false" y apaga el indicador',
    silentOff === false && silentBtn.getAttribute('aria-checked') === 'false' && dot.classList.contains('hidden')
  );

  // Grupo abandonado cierra el menú y deshabilita el trigger
  app.sandbox.toggleComposerToolsMenu(true);
  app.state.activeConversationId = 'c-left';
  app.sandbox.updateComposerLeftState();
  check(
    'en un grupo abandonado se deshabilita #btn-composer-tools y se cierra el menú',
    trigger.disabled === true && menu.classList.contains('hidden') && trigger.getAttribute('aria-expanded') === 'false'
  );

  app.state.activeConversationId = 'c-active';
  app.sandbox.updateComposerLeftState();
  check('en una conversación activa #btn-composer-tools vuelve a habilitarse', trigger.disabled === false);

  finish('composer tools menu');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
