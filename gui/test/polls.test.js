// Prueba estructural de encuestas interactivas (Polls) en la GUI:
// - Renderizado de tarjetas de encuesta (.msg-poll-card)
// - Visualización de la pregunta, opciones, barras de porcentaje y conteo de votos
// - Opciones marcadas como chosen si el usuario votó
// - Clic en una opción de la encuesta invoca sendVote
// - Conteo total de votos en el footer
// Ejecutar con: node test/polls.test.js

const { createHarness, createChecker } = require('./dom-harness');

const contacts = [
  {
    id: 'contact-polls',
    display_name: 'Comunidad Dev',
    channels: [
      { id: 'ch-tg', provider: 'PROVIDER_TELEGRAM', remote_id: 'g-999', handle: 'Dev Chat' },
    ],
  },
];

const conversations = [
  {
    id: 'contact-polls',
    title: 'Comunidad Dev',
    active_channel_id: 'ch-tg',
    is_group: true,
  },
];

(async () => {
  const app = createHarness({
    contacts,
    conversations: conversations.map(c => ({ ...c, provider: 'telegram' })),
    plugins: [{ id: 'telegram', manifest: { id: 'telegram', display_name: 'Telegram', capabilities: ['polls', 'poll_create'] } }],
  });
  await app.start();

  const { check, finish } = createChecker();
  const el = app.el;

  // Abrir la conversación
  await app.sandbox.selectConversation('contact-polls');

  // 1. Mensaje con encuesta
  const messages = [
    {
      id: 'poll-msg-1',
      conversation_id: 'contact-polls',
      sender_type: 'Martín',
      content_type: 'poll',
      body: '¿Qué lenguaje preferís para backend?',
      sent_at_unix: 1700000000,
      poll: {
        question: '¿Qué lenguaje preferís para backend?',
        selectable_count: 1,
        total_votes: 10,
        options: [
          { id: '0', text: 'Go', vote_count: 6, chosen: true },
          { id: '1', text: 'Rust', vote_count: 3, chosen: false },
          { id: '2', text: 'TypeScript', vote_count: 1, chosen: false },
        ],
      },
    },
  ];

  app.sandbox.renderMessages(messages);

  const container = el.messagesContainer;
  const rows = container.children.filter ? container.children.filter(c => (c.innerHTML || '').includes('message-bubble')) : container.children;
  check('se renderiza la fila del mensaje', rows.length === 1);

  // 2. Inspeccionar la tarjeta de encuesta
  const rowHTML = rows[0] ? rows[0].innerHTML || '' : '';
  check('renderiza la tarjeta de encuesta', rowHTML.includes('msg-poll-card'));
  check('muestra la pregunta de la encuesta', rowHTML.includes('¿Qué lenguaje preferís para backend?'));
  check('muestra la opción Go', rowHTML.includes('Go'));
  check('muestra la opción Rust', rowHTML.includes('Rust'));
  check('muestra la opción TypeScript', rowHTML.includes('TypeScript'));
  check('muestra el porcentaje de Go (60%)', rowHTML.includes('60%'));
  check('la opción Go tiene clase chosen', rowHTML.includes('poll-option-row chosen'));
  check('muestra el total de 10 votos', rowHTML.includes('10 votos'));

  // 3. Votar en la encuesta
  await app.sandbox.handleVotePoll('poll-msg-1', '1');
  const lastVote = app.calls.sendVote[app.calls.sendVote.length - 1];
  check('sendVote fue invocado con poll-msg-1 y opción 1', lastVote && lastVote[0] === 'poll-msg-1' && lastVote[1][0] === '1');


  // ================= ENCUESTAS 2.0 (S6) =================
  const { check: check2, finish: finish2 } = createChecker();

  // B6: encuesta cerrada no dispara sendVote al hacer clic.
  const closedMsg = {
    id: 'poll-closed-1', conversation_id: 'contact-polls', sender_type: 'Martín', content_type: 'poll',
    body: '¿Cerrada?', sent_at_unix: 1700000000,
    poll: {
      question: '¿Cerrada?', selectable_count: 1, total_votes: 4, is_closed: true, creator_is_me: true,
      options: [{ id: '0', text: 'Sí', vote_count: 4, chosen: false }, { id: '1', text: 'No', vote_count: 0, chosen: false }],
    },
  };
  app.state.messageCache.set('contact-polls', { messages: [closedMsg], lastFetch: Date.now() });
  const votesBeforeClosed = app.calls.sendVote.length;
  await app.sandbox.handleVotePoll('poll-closed-1', '0');
  check2('B6: votar una encuesta cerrada no llama a sendVote', app.calls.sendVote.length === votesBeforeClosed);
  const closedHTML = app.sandbox.renderPollHTML(closedMsg.poll, 'poll-closed-1');
  check2('la tarjeta cerrada se marca closed y muestra el badge', closedHTML.includes('data-closed="true"') && /Encuesta cerrada/.test(closedHTML));
  check2('una encuesta cerrada propia ofrece cerrar/ya no ofrece cerrar', !closedHTML.includes('poll-close-btn'));

  // B6: opción múltiple se marca y las elegidas se muestran.
  const multiplePoll = {
    question: '¿Cuáles?', selectable_count: 3, total_votes: 2, is_closed: false, creator_is_me: true,
    close_at_unix: 1800000000,
    options: [{ id: '0', text: 'A', vote_count: 2, chosen: true, voters: ['Ana'] }, { id: '1', text: 'B', vote_count: 1, chosen: false }],
  };
  const multipleHTML = app.sandbox.renderPollHTML(multiplePoll, 'poll-multi-1');
  check2('B6: opción múltiple se marca en la tarjeta', multipleHTML.includes('data-multiple="true"') && /Opción múltiple/.test(multipleHTML));
  check2('muestra botón Cerrar encuesta para encuestas propias abiertas', multipleHTML.includes('poll-close-btn'));
  check2('muestra temporizador de cierre', multipleHTML.includes('poll-timer') && multipleHTML.includes('data-close-at="1800000000"'));
  check2('muestra botón Ver votantes cuando hay votos', multipleHTML.includes('poll-voters-btn'));

  // Cerrar encuesta desde la UI.
  app.state.messageCache.set('contact-polls', { messages: [{ id: 'poll-multi-1', conversation_id: 'contact-polls', poll: multiplePoll }], lastFetch: Date.now() });
  const closedPoll = await app.sandbox.closePollFromUI('poll-multi-1');
  check2('cerrar encuesta llama a closePoll y actualiza el estado', app.calls.closePoll.length === 1 && app.calls.closePoll[0][0] === 'poll-multi-1' && closedPoll && closedPoll.is_closed === true);

  // Ver votantes.
  const voters = await app.sandbox.openPollVoters('poll-multi-1', '0');
  check2('ver votantes llama a getPollVoters', app.calls.getPollVoters.length === 1 && app.calls.getPollVoters[0][0] === 'poll-multi-1' && app.calls.getPollVoters[0][1] === '0');
  check2('el modal de votantes muestra a Ana', voters && voters.length === 1 && app.state.pollVoters.open === true);
  const votersModal = app.documentStub.getElementById('poll-voters-modal');
  check2('el modal de votantes renderiza la lista', votersModal && votersModal.innerHTML.includes('Ana'));
  app.sandbox.closePollVotersModal();

  // Crear encuesta / quiz (modal → sendPoll con los campos correctos).
  app.state.activeConversationId = 'contact-polls';
  const opened = app.sandbox.openCreatePollModal();
  check2('el modal de crear encuesta se abre cuando el plugin declara poll_create', opened && opened.open === true);
  app.documentStub.getElementById('poll-question-input').value = '¿Nueva?';
  app.documentStub.getElementById('poll-options-input').value = 'Sí\nNo\nQuizás';
  app.documentStub.getElementById('poll-multiple-input').checked = true;
  app.documentStub.getElementById('poll-quiz-input').checked = true;
  app.documentStub.getElementById('poll-correct-input').value = '2';
  app.documentStub.getElementById('poll-explanation-input').value = 'porque sí';
  app.documentStub.getElementById('poll-timer-input').value = '10';
  app.documentStub.getElementById('poll-anonymous-input').checked = true;
  app.documentStub.getElementById('poll-retract-input').checked = true;
  await app.sandbox.submitCreatePoll();
  const sendPollCall = app.calls.sendPoll[app.calls.sendPoll.length - 1];
  check2('crear encuesta llama a sendPoll con pregunta y opciones', sendPollCall && sendPollCall[0] === 'contact-polls' && sendPollCall[1] === '¿Nueva?' && sendPollCall[2].length === 3);
  check2('crear encuesta envía opción múltiple y quiz', sendPollCall && sendPollCall[3] === 3 && sendPollCall[5] === true && sendPollCall[6][0] === '1');
  check2('crear encuesta envía explicación, anonimato y temporizador', sendPollCall && sendPollCall[7] === 'porque sí' && sendPollCall[4] === true && Number(sendPollCall[8]) > 0);
  check2('el modal se cierra tras crear', app.state.createPoll.open === false);

  finish2('polls 2.0');

  finish();
})();
