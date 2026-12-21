const { createHarness, createChecker } = require('./dom-harness');

async function run() {
  const { check, finish } = createChecker();
  const harness = await createHarness({
    fixtures: {
      conversations: [
        { id: 'whatsapp:grupo@g.us', title: 'Comunidad Vecinal', is_group: true, provider: 'whatsapp', channel_type: 'group' },
        { id: 'whatsapp:123@newsletter', title: 'Noticias', provider: 'whatsapp', channel_type: 'newsletter', is_newsletter: true },
      ],
    },
  });
  await harness.start();

  const callHTML = harness.renderCallEventHTML({ content_type: 'call', call_event_summary: 'Llamada perdida', call_event_state: 'missed' });
  check('llamada perdida se renderiza como tarjeta con estado', callHTML.includes('Llamada perdida') && callHTML.includes('is-missed') && callHTML.includes('fa-phone-slash'));

  const bodyCall = harness.renderMessageBodyHTML({ content_type: 'call', call_event_summary: 'Videollamada · 30 s', call_event_state: 'ended' });
  check('renderMessageBodyHTML enruta content_type call', bodyCall.includes('Videollamada · 30 s'));

  const eventHTML = harness.renderEventCardHTML({
    id: 'msg-ev', body: 'Cumpleaños',
    event: { id: 'ev1', name: 'Cumpleaños de Ana', start_at_unix: 1800000000, location_name: 'Casa', description: 'Traer torta', is_canceled: false, rsvp_response: '' },
  });
  check('tarjeta de evento muestra nombre, lugar, descripción y RSVP', eventHTML.includes('Cumpleaños de Ana') && eventHTML.includes('Casa') && eventHTML.includes('Traer torta') && eventHTML.includes('data-rsvp-response="going"') && eventHTML.includes('data-rsvp-response="not_going"') && eventHTML.includes('data-rsvp-response="maybe"'));
  const canceledHTML = harness.renderEventCardHTML({ id: 'm2', event: { name: 'Suspendido', is_canceled: true } });
  check('evento cancelado se marca', canceledHTML.includes('is-canceled') && canceledHTML.includes('Cancelado'));

  const bodyEvent = harness.renderMessageBodyHTML({ content_type: 'event', body: 'Cumpleaños', event: { name: 'Cumpleaños' } });
  check('renderMessageBodyHTML enruta content_type event', bodyEvent.includes('event-card'));

  const rsvp = await harness.sendEventRsvpFlow('whatsapp:grupo@g.us', 'msg-ev', 'going');
  check('RSVP se envía por API', rsvp && rsvp.success && harness.calls.sendEventRsvp.length === 1 && harness.calls.sendEventRsvp[0][1] === 'msg-ev' && harness.calls.sendEventRsvp[0][2] === 'going');

  const btn = harness.documentStub.createElement('button');
  btn.setAttribute('data-message-id', 'msg-ev');
  btn.setAttribute('data-rsvp-response', 'maybe');
  await harness.handleEventRsvpClick(btn);
  check('click de RSVP usa los datos del botón', harness.calls.sendEventRsvp.length === 2 && harness.calls.sendEventRsvp[1][2] === 'maybe');

  const statuses = await harness.loadStatuses('acc-wa');
  const panel = harness.documentStub.getElementById('stories-panel');
  check('vista de estados consulta listStatuses y pinta tarjetas', statuses.length === 1 && harness.calls.listStatuses[0][0] === 'acc-wa' && panel.innerHTML.includes('Estado de prueba') && panel.innerHTML.includes('Ana'));

  const imgStatuses = harness.renderStatusesHTML([{ id: 's2', provider: 'telegram', sender_name: 'Beto', text: '', content_type: 'image', background_color: '#112233' }]);
  check('estado con imagen muestra badge y color de fondo', imgStatuses.includes('story-media-badge') && imgStatuses.includes('background:#112233'));
  const badBgStatuses = harness.renderStatusesHTML([{ id: 's3', provider: 'whatsapp', sender_name: 'Eva', text: 'hola', content_type: 'text', background_color: 'red; background-image: url(javascript:alert(1))' }]);
  check('estado rechaza background_color con inyección CSS', !badBgStatuses.includes('style=') && !badBgStatuses.includes('javascript:'));
  check('estados vacíos', harness.renderStatusesHTML([]).includes('No hay estados'));

  const convNews = { id: 'n', channel_type: 'newsletter', is_newsletter: true };
  const convCom = { id: 'g', is_group: true, channel_type: 'group', parent_remote_id: 'parent@g.us', parent_name: 'Comunidad Vecinal' };
  check('badge de canal newsletter', harness.conversationChannelBadge(convNews) === 'Canal');
  check('badge y etiqueta de comunidad', harness.conversationChannelBadge(convCom) === 'Comunidad' && harness.communityLabel(convCom) === 'En comunidad: Comunidad Vecinal' && harness.renderCommunityHeaderHTML(convCom).includes('data-parent-id="parent@g.us"'));
  check('badge de grupo simple', harness.conversationChannelBadge({ is_group: true, channel_type: 'group' }) === 'Grupo');

  check('rechaza Mini App http', harness.validateMiniAppURL('http://example.com/app').valid === false);
  check('rechaza Mini App javascript:', harness.validateMiniAppURL('javascript:alert(1)').valid === false);
  check('rechaza Mini App con credenciales', harness.validateMiniAppURL('https://user:pass@example.com').valid === false);
  check('rechaza URL inválida', harness.validateMiniAppURL('no-es-url').valid === false);
  const opened = harness.openMiniApp('https://web.telegram.org/k/#mini');
  const overlay = harness.documentStub.getElementById('mini-app-overlay');
  const html = overlay ? overlay.innerHTML : '';
  check('Mini App HTTPS se abre en iframe aislado', opened.opened === true && opened.sandbox === 'allow-scripts allow-forms' && html.includes('sandbox="allow-scripts allow-forms"') && html.includes('allow=""') && html.includes('web.telegram.org') && html.includes('referrerpolicy="no-referrer"'));
  check('Mini App no permite mismo origen', !html.includes('allow-same-origin'));
  harness.closeMiniApp();
  check('cerrar Mini App limpia overlay', harness.documentStub.getElementById('mini-app-overlay').innerHTML === '');

  check('formato de duración de llamada', harness.formatCallDuration(42) === '42 s' && harness.formatCallDuration(125) === '2:05');

  finish();
}

run().catch((err) => { console.error('FAIL:', err); process.exit(1); });
