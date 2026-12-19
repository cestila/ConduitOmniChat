// Prueba de Fase 2 en la GUI: borrado para mí/todos, reenvío nativo, typing y borradores.
const { createHarness, createChecker } = require('./dom-harness');

const contacts = [{ id: 'c1', display_name: 'Ana', channels: [{ id: 'ch1', provider: 'PROVIDER_TELEGRAM', remote_id: 'u1' }] }];
const conversations = [
  { id: 'c1', title: 'Ana', contact_id: 'c1', active_channel_id: 'ch1', provider: 'telegram' },
  { id: 'c2', title: 'Beto', active_channel_id: 'ch2', provider: 'telegram' },
];

(async () => {
  const app = createHarness({
    contacts,
    conversations,
    drafts: [{ conversation_id: 'c2', body: 'borrador pendiente', reply_to_message_id: '', updated_at_unix: 1 }],
    forwardMessageSuccess: true,
  });
  await app.start();
  const { check, finish } = createChecker();

  // S6: borrar "para todos" (default) y "para mí" via handleDeleteMessage.
  await app.sandbox.handleDeleteMessage('m1', true);
  await app.sandbox.handleDeleteMessage('m2', false);
  const del = app.calls.deleteMessage;
  check('borrar para todos envía for_everyone=true', del.length === 2 && del[0][0] === 'm1' && del[0][1] === true, JSON.stringify(del));
  check('borrar para mí envía for_everyone=false', del[1][0] === 'm2' && del[1][1] === false, JSON.stringify(del));

  // S4: reenvío nativo por ForwardMessage cuando el plugin lo soporta.
  app.state.forwardTargetMessage = { id: 'msg-fwd', body: 'hola' };
  await app.sandbox.forwardMessageToConversation('c2');
  const fwd = app.calls.forwardMessage;
  check('reenviar usa forwardMessage nativo con el mensaje destino', fwd.length === 1 && fwd[0][0][0] === 'msg-fwd' && fwd[0][1] === 'c2', JSON.stringify(fwd));

  // S7: typing saliente (throttled) y entrante en el subtítulo.
  app.state.activeConversationId = 'c1';
  app.sandbox.notifyTypingToProvider('c1');
  check('notifyTypingToProvider llama a sendChatAction typing', app.calls.sendChatAction.length === 1 && app.calls.sendChatAction[0][0] === 'c1' && app.calls.sendChatAction[0][1] === 'typing', JSON.stringify(app.calls.sendChatAction));
  app.state.typingByConversation = { c1: { state: 'typing', until: 0 } };
  app.sandbox.updateTypingIndicator('c1');
  check('el indicador de typing se muestra en el subtítulo', String(app.el.activeChatSubtitle.textContent).includes('escribiendo'), String(app.el.activeChatSubtitle.textContent));

  // S8: borradores: guardar, restaurar y limpiar.
  app.sandbox.clearDraftForConversation('c2');
  check('clearDraftForConversation llama a clearDraft', app.calls.clearDraft.length === 1 && app.calls.clearDraft[0][0] === 'c2');
  app.el.messageInput.value = '';
  await app.sandbox.restoreDraftForConversation('c2');
  check('restoreDraftForConversation repone el borrador guardado', app.el.messageInput.value === 'borrador pendiente', String(app.el.messageInput.value));

  finish();
})();
