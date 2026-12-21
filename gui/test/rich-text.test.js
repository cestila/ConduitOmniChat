// Prueba de Fase 4 en la GUI: formato enriquecido (entidades + Markdown) y barra del compositor.
const { createHarness, createChecker } = require('./dom-harness');

(async () => {
  const app = createHarness({ conversations: [{ id: 'c1', title: 'Ana' }] });
  await app.start();
  const { check, finish } = createChecker();
  const rich = app.sandbox.ConduitRichText;
  check('el módulo rich-text está cargado', !!rich && typeof rich.renderBody === 'function');

  // Entidades de Telegram con offsets UTF-16.
  const body = 'Hola mundo <script> y @ana';
  const entities = [
    { kind: 'bold', offset: 0, length: 4 },
    { kind: 'spoiler', offset: 5, length: 5 },
    { kind: 'mention', offset: 22, length: 4 },
    { kind: 'italic', offset: 99, length: 5 }, // fuera de rango: se ignora
  ];
  const html = rich.renderEntities(body, entities);
  check('bold se renderiza como <strong>', html.includes('<strong>Hola</strong>'), html);
  check('spoiler se renderiza oculto y clickeable', html.includes('class="msg-spoiler"') && html.includes('>mundo</span>'), html);
  check('mención se renderiza como mention', html.includes('<span class="msg-mention">@ana</span>'), html);
  check('el HTML crudo del cuerpo se escapa', html.includes('&lt;script&gt;') && !html.includes('<script>'), html);
  check('entidades fuera de rango se ignoran sin romper', !html.includes('<em>'), html);

  const links = rich.renderEntities('mirá https://example.com/a.', [
    { kind: 'text_link', offset: 0, length: 4, url: 'https://example.com/x' },
  ]);
  check('text_link usa la url de la entidad', links.includes('href="https://example.com/x"') && links.includes('<strong') === false && links.includes('>mirá</a>'), links);
  check('las URLs sueltas se linkifican y el punto final queda afuera', links.includes('href="https://example.com/a"') && links.endsWith('.'), links);

  // Negrita anidada con cursiva (entidades solapadas por rango).
  const nested = rich.renderEntities('abcdef', [
    { kind: 'bold', offset: 0, length: 6 },
    { kind: 'italic', offset: 1, length: 4 },
  ]);
  check('entidades anidadas se cierran en orden', nested === '<strong>a<em>bcde</em>f</strong>', nested);

  // Markdown seguro.
  const md = rich.renderMarkdown('**negrita** y *cursiva* ~~tachado~~ __subrayado__ ||spoiler|| `codigo` @ana');
  check('markdown: negrita/cursiva/tachado/subrayado', md.includes('<strong>negrita</strong>') && md.includes('<em>cursiva</em>') && md.includes('<s>tachado</s>') && md.includes('<u>subrayado</u>'), md);
  check('markdown: spoiler, código y mención', md.includes('class="msg-spoiler"') && md.includes('<code class="msg-code">codigo</code>') && md.includes('<span class="msg-mention">@ana</span>'), md);
  const mdBlocks = rich.renderMarkdown('> cita importante\n\n```js\nconst x = 1 < 2;\n```');
  check('markdown: cita expandible en <details>', mdBlocks.includes('<details class="msg-quote"><summary>Cita</summary><blockquote>cita importante</blockquote></details>'), mdBlocks);
  check('markdown: bloque de código escapa HTML', mdBlocks.includes('<pre class="msg-pre"><code>const x = 1 &lt; 2;</code></pre>'), mdBlocks);
  check('markdown: enlaces markdown', rich.renderMarkdown('[docs](https://example.com/docs)').includes('href="https://example.com/docs"'));
  check('markdown: HTML crudo se escapa', !rich.renderMarkdown('<img src=x onerror=alert(1)>').includes('<img'), rich.renderMarkdown('<img src=x onerror=alert(1)>'));

  // Prioridad de entidades sobre Markdown y opción de desactivar Markdown.
  check('renderBody usa entidades si existen', rich.renderBody('**x**', [{ kind: 'bold', offset: 0, length: 5 }], true).includes('<strong>**x**</strong>'));
  check('renderBody con markdown desactivado escapa y linkifica', rich.renderBody('**x** https://a.test', [], false).includes('**x**') && rich.renderBody('**x** https://a.test', [], false).includes('href="https://a.test"'));

  // Integración en la GUI: el cuerpo del mensaje usa el renderizador enriquecido.
  app.state.settings = { enable_markdown: true };
  app.state.messageCache.set('c1', { messages: [{ id: 'm1', conversation_id: 'c1', body: 'hola', sender_type: 'contact', sent_at_unix: 1, text_entities: [{ kind: 'bold', offset: 0, length: 4 }] }] });
  app.sandbox.renderMessages(app.state.messageCache.get('c1').messages, false);
  check('renderMessages pinta el cuerpo con entidades', String(app.el.messagesContainer.innerHTML).includes('<strong>hola</strong>'), String(app.el.messagesContainer.innerHTML).slice(0, 300));

  // Barra de formato del compositor.
  const input = app.el.messageInput;
  input.value = 'hola mundo';
  input.selectionStart = 0;
  input.selectionEnd = 4;
  check('applyComposerFormat bold envuelve la selección', app.sandbox.applyComposerFormat('bold') === '**hola** mundo');
  input.value = 'uno\ndos';
  input.selectionStart = 0;
  input.selectionEnd = 7;
  check('applyComposerFormat quote prefija cada línea', app.sandbox.applyComposerFormat('quote') === '> uno\n> dos');
  input.value = 'secreto';
  input.selectionStart = 0;
  input.selectionEnd = 7;
  check('applyComposerFormat spoiler usa ||', app.sandbox.applyComposerFormat('spoiler') === '||secreto||');
  input.value = 'x';
  input.selectionStart = 1;
  input.selectionEnd = 1;
  check('applyComposerFormat code con selección vacía inserta marcadores', app.sandbox.applyComposerFormat('code') === 'x``');

  const jsTextLink = rich.renderEntities('clic', [{ kind: 'text_link', offset: 0, length: 4, url: 'javascript:alert(1)' }]);
  check('text_link rechaza esquema javascript:', !jsTextLink.includes('<a ') && jsTextLink === 'clic', jsTextLink);
  const jsUrlEntity = rich.renderEntities('clic', [{ kind: 'url', offset: 0, length: 4, url: 'javascript:alert(1)' }]);
  check('url rechaza esquema javascript:', !jsUrlEntity.includes('<a ') && jsUrlEntity === 'clic', jsUrlEntity);
  const quoteUrl = rich.linkify('https://example.com/a?x=1&y=2');
  check('linkify no usa onclick inline con string literal', quoteUrl.includes('data-external-url=') && !quoteUrl.includes('onclick='), quoteUrl);

  finish();
})();
