// Prueba de Fase 4 T6/T7 en la GUI: álbumes, waveform real, stickers/GIF,
// view-once/spoiler, ubicación/contacto salientes y acciones en tarjetas.
const { createHarness, createChecker } = require('./dom-harness');

(async () => {
  const app = createHarness({
    conversations: [{ id: 'c1', title: 'Ana', contact_id: 'ct-1' }],
    contacts: [{ id: 'ct-1', display_name: 'Ana Pérez', phone: '+5491100000001', channels: [] }],
  });
  await app.start();
  const { check, finish } = createChecker();
  const render = (messages) => {
    app.el.messagesContainer.innerHTML = '';
    app.sandbox.renderMessages(messages, false);
    return String(app.el.messagesContainer.innerHTML || '');
  };

  // Álbum: dos mensajes con el mismo album_id se fusionan en una burbuja con grid.
  const albumHtml = render([
    { id: 'a1', conversation_id: 'c1', sender_type: 'contact', album_id: 'alb-1', sent_at_unix: 10, body: '', attachments: [{ id: 'p1', message_id: 'a1', file_name: '1.jpg', mime_type: 'image/jpeg', download_status: 'remote_only' }] },
    { id: 'a2', conversation_id: 'c1', sender_type: 'contact', album_id: 'alb-1', sent_at_unix: 11, body: '', attachments: [{ id: 'p2', message_id: 'a2', file_name: '2.jpg', mime_type: 'image/jpeg', download_status: 'remote_only' }] },
  ]);
  const renderedRows = (app.el.messagesContainer.children || []).filter(el => el.className && el.className.includes('message-row'));
  check('los mensajes con album_id se agrupan en un solo bubble', renderedRows.length === 1, `rows=${renderedRows.length}`);
  check('el álbum usa grid con todos los adjuntos', albumHtml.includes('msg-album-grid') && albumHtml.includes('1.jpg') && albumHtml.includes('2.jpg'), albumHtml.slice(0, 400));

  // Waveform real, duración y marca de nota de voz.
  const audioHtml = render([
    { id: 'v1', conversation_id: 'c1', sender_type: 'contact', sent_at_unix: 20, body: '', attachments: [{
      id: 'aud1', message_id: 'v1', file_name: 'nota.ogg', mime_type: 'audio/ogg', download_status: 'cached', local_path: '/tmp/nota.ogg',
      duration_seconds: 65, waveform: [0, 50, 100], is_voice: true,
    }] },
  ]);
  check('nota de voz usa clase is-voice y duración real', audioHtml.includes('media-audio-card is-voice') && audioHtml.includes('1:05') && audioHtml.includes('Nota de voz'), audioHtml.slice(0, 400));
  check('waveform real dibuja una barra por valor', (audioHtml.match(/audio-wave-bar/g) || []).length === 3 && audioHtml.includes('height:100%') && audioHtml.includes('height:10%'), audioHtml.slice(0, 400));

  // Sticker, GIF animado y sticker .tgs.
  const stickerHtml = render([{ id: 's1', conversation_id: 'c1', sender_type: 'contact', sent_at_unix: 30, body: '', attachments: [
    { id: 'stk1', file_name: 'stk_1.webp', mime_type: 'image/webp', download_status: 'cached', local_path: '/tmp/s.webp' },
    { id: 'tgs1', file_name: 'sticker.tgs', mime_type: 'application/x-tgsticker', download_status: 'cached', local_path: '/tmp/s.tgs' },
  ] }]);
  check('sticker webp se muestra como sticker', stickerHtml.includes('media-sticker-wrapper') && stickerHtml.includes('media-sticker-img'), stickerHtml.slice(0, 300));
  check('sticker .tgs muestra tarjeta identificable', stickerHtml.includes('media-sticker-card') && stickerHtml.includes('sticker.tgs'), stickerHtml.slice(0, 400));
  const gifHtml = render([{ id: 'g1', conversation_id: 'c1', sender_type: 'contact', sent_at_unix: 40, body: '', attachments: [
    { id: 'gif1', file_name: 'g.mp4', mime_type: 'video/mp4', download_status: 'cached', local_path: '/tmp/g.mp4', is_animated: true },
  ] }]);
  check('GIF/video animado se reproduce en loop sin controles', gifHtml.includes('media-gif-video') && gifHtml.includes('autoplay loop muted playsinline') && !gifHtml.includes('controls'), gifHtml.slice(0, 400));

  // Spoiler y view-once: guard que oculta hasta tocar y consume el view-once.
  const guardHtml = render([{ id: 'sp1', conversation_id: 'c1', sender_type: 'contact', sent_at_unix: 50, body: '', view_once: true, has_spoiler: true, attachments: [
    { id: 'ph1', file_name: 'foto.jpg', mime_type: 'image/jpeg', download_status: 'cached', local_path: '/tmp/foto.jpg', has_spoiler: true },
  ] }]);
  check('adjunto con spoiler/view-once usa media-guard', guardHtml.includes('media-guard') && guardHtml.includes('spoiler') && guardHtml.includes('view-once') && guardHtml.includes('Ver una vez'), guardHtml.slice(0, 400));
  const guardEl = app.documentStub.createElement('div');
  guardEl.classList.add('media-guard');
  guardEl.classList.add('view-once');
  app.sandbox.revealGuardedMedia(guardEl);
  check('primer toque revela el contenido', guardEl.classList.contains('revealed') && !guardEl.classList.contains('consumed'));
  app.sandbox.revealGuardedMedia(guardEl);
  check('segundo toque consume el view-once', guardEl.classList.contains('consumed'));

  // Tarjeta de contacto recibida con acción de copiar.
  const contactCardHtml = render([{ id: 'cc1', conversation_id: 'c1', sender_type: 'contact', sent_at_unix: 60, body: '', shared_contact: { display_name: 'Beto', phone_number: '+5491100000002' } }]);
  check('tarjeta de contacto recibida ofrece copiar número', contactCardHtml.includes('btn-copy-contact') && contactCardHtml.includes('data-phone="+5491100000002"') && contactCardHtml.includes('copySharedContactPhone('), contactCardHtml.slice(0, 400));
  check('copySharedContactPhone copia y devuelve true', app.sandbox.copySharedContactPhone('+5491100000002') === true);

  // Ubicación y contacto salientes por el contrato.
  app.state.activeConversationId = 'c1';
  const locMsg = await app.sandbox.sendLocationMessage(-34.6, -58.38, 'Centro', 'CABA');
  check('sendLocationMessage llama sendLocation y agrega la burbuja', app.calls.sendLocation.length === 1 && app.calls.sendLocation[0][0] === 'c1' && app.calls.sendLocation[0][1] === -34.6 && !!locMsg && locMsg.content_type === 'location', JSON.stringify(app.calls.sendLocation));
  check('la ubicación saliente se renderiza como tarjeta con Ver en mapa', String(app.el.messagesContainer.innerHTML).includes('Ver en mapa'), String(app.el.messagesContainer.innerHTML).slice(0, 300));
  const contactMsg = await app.sandbox.sendSharedContactMessage({ display_name: 'Ana Pérez', phone_number: '+5491100000001', vcard: '' });
  check('sendSharedContactMessage llama sendSharedContact', app.calls.sendSharedContact.length === 1 && app.calls.sendSharedContact[0][1] === 'Ana Pérez' && !!contactMsg && contactMsg.content_type === 'contact', JSON.stringify(app.calls.sendSharedContact));
  await app.sandbox.shareActiveContact();
  check('shareActiveContact comparte el contacto guardado del chat', app.calls.sendSharedContact.length === 2 && app.calls.sendSharedContact[1][1] === 'Ana Pérez', JSON.stringify(app.calls.sendSharedContact));

  finish();
})();
