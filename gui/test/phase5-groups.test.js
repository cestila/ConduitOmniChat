const path = require('path');
const { createHarness, createChecker } = require('./dom-harness');

async function run() {
  const { check, finish } = createChecker();
  const harness = await createHarness({
    fixtures: {
      conversations: [
        { id: 'telegram:forum', title: 'Foro', is_group: true, provider: 'telegram', server_id: '-100', channel_type: 'forum', description: 'foro de prueba' },
        { id: 'whatsapp:grupo', title: 'Familia', is_group: true, provider: 'whatsapp', server_id: 'grupo@g.us' },
      ],
    },
  });
  await harness.start();

  const input = harness.documentStub.getElementById('message-input');
  const menu = harness.documentStub.getElementById('composer-command-menu');
  input.value = '/sc';
  const filtered = await harness.updateCommandAutocomplete(input, 'telegram:forum');
  check('autocompletado / filtra comandos', filtered.some(c => c.command === 'schedule') && !menu.classList.contains('hidden') && menu.innerHTML.includes('/schedule'));
  check('autocompletado consulta listBotCommands', harness.calls.listBotCommands.length > 0 && harness.calls.listBotCommands[0][0] === 'telegram:forum');
  const applied = harness.applySlashCommandSuggestion(input, 'schedule');
  check('elegir sugerencia reemplaza el texto y cierra el menú', applied === '/schedule ' && menu.classList.contains('hidden'));

  const silentOn = harness.toggleSilentSend();
  check('toggle de envío silencioso', silentOn === true);
  const scheduled = await harness.scheduleMessageFromComposer('whatsapp:grupo', 'hola futuro', 5, '');
  const schedCall = harness.calls.sendScheduledMessage[0];
  const nowUnix = Math.floor(Date.now() / 1000);
  check('programar mensaje envía schedule_at_unix futuro y silent', scheduled && scheduled.id === 'sched-1' && schedCall[0] === 'whatsapp:grupo' && schedCall[1] === 'hola futuro' && schedCall[3] > nowUnix + 200 && schedCall[3] <= nowUnix + 400 && schedCall[4] === true, JSON.stringify(schedCall));
  check('toggle de envío silencioso vuelve a off', harness.toggleSilentSend() === false);
  const listed = await harness.listScheduledMessages('whatsapp:grupo');
  check('listar programados', listed.length === 1 && listed[0].id === 'sched-1');
  check('cancelar programado', (await harness.cancelScheduledMessage('sched-1')) === true && harness.calls.cancelScheduledMessage[0][0] === 'sched-1');

  const created = await harness.createGroupFlow({ accountId: 'acc1', title: 'Equipo', description: 'desc', participantRemoteIds: ['u1', 'u2'] });
  check('crear grupo invoca createGroup', created && created.success && harness.calls.createGroup[0][1] === 'Equipo' && harness.calls.createGroup[0][3].length === 2);
  const updated = await harness.updateGroupInfoFlow('whatsapp:grupo', { title: 'Nuevo', description: 'nueva', setTitle: true, setDescription: true });
  check('editar info del grupo invoca updateGroupInfo con flags', updated && updated.success && harness.calls.updateGroupInfo[0][4] === true && harness.calls.updateGroupInfo[0][5] === true && harness.calls.updateGroupInfo[0][1] === 'Nuevo');
  const link = await harness.manageInviteLinkFlow('whatsapp:grupo', 'get', '', 'acc1');
  check('enlace de invitación devuelve link', link && link.link === 'https://chat.example/get' && harness.calls.manageInviteLink[0][1] === 'get');
  const mod = await harness.moderateGroupMemberFlow('whatsapp:grupo', 'u1', 'ban', 0);
  check('moderación de miembro invoca manageGroupMember', mod && harness.calls.manageGroupMember[0][2] === 'ban' && harness.calls.manageGroupMember[0][1] === 'u1');
  const modMute = await harness.moderateGroupMemberFlow('whatsapp:grupo', 'u1', 'mute', 3600);
  check('silenciar miembro manda duración', modMute && harness.calls.manageGroupMember[1][3] === 3600);

  const topics = await harness.loadForumTopics('telegram:forum', true);
  const panel = harness.documentStub.getElementById('forum-topics-panel');
  check('listar temas de foro llena el panel', topics.length === 2 && panel.innerHTML.includes('Anuncios') && panel.innerHTML.includes('Cerrado'));
  const managed = await harness.manageForumTopicFlow('telegram:forum', 'create', '', 'Nuevo tema', '📌');
  check('crear tema de foro', managed && managed.success && harness.calls.manageForumTopic[0][1] === 'create' && harness.calls.manageForumTopic[0][3] === 'Nuevo tema');

  const comments = await harness.loadPostComments('telegram:forum', 'msg-1', 20, 0);
  const commentPanel = harness.documentStub.getElementById('post-comments-panel');
  check('comentarios de canal se listan', comments.length === 1 && comments[0].body === 'Buen post' && commentPanel.innerHTML.includes('Buen post'));

  const inter = await harness.sendInteractiveFlow('whatsapp:grupo', 'buttons', '¿Confirmás?', {
    title: 'Confirmación', footer: 'pie', buttons: [{ id: 'yes', text: 'Sí' }, { id: 'no', text: 'No' }],
  });
  check('mensaje interactivo invoca API y agrega al cache si existe', inter && inter.success && harness.calls.sendInteractiveMessage[0][1] === 'buttons' && harness.calls.sendInteractiveMessage[0][5].length === 2);

  const blocked = await harness.blockActiveContact(true);
  check('bloquear contacto invoca blockContact', blocked && blocked.success && harness.calls.blockContact[0][2] === true);
  const unblocked = await harness.blockActiveContact(false);
  check('desbloquear contacto invoca blockContact con false', unblocked && harness.calls.blockContact[1][2] === false);

  const profile = await harness.saveOwnProfileFlow('acc-wa', { displayName: 'Nuevo', bio: 'hola' });
  check('editar perfil manda flags', profile && profile.success && harness.calls.updateOwnProfile[0][4] === true && harness.calls.updateOwnProfile[0][5] === true);

  const step = harness.handleAuthStepRequiredEvent({ account_id: 'acc-tg', step_id: 'phone_code', step_kind: 'PHONE_CODE', message: 'Ingresá el código' });
  check('evento auth_step_required queda activo y se refleja en el modal', step && step.step_id === 'phone_code' && harness.documentStub.getElementById('auth-step-message').textContent === 'Ingresá el código');
  const submitted = await harness.submitActiveAuthStep('12345');
  check('SubmitAuthStep envía el valor del paso activo', submitted && submitted.success && harness.calls.submitAuthStep[0][1] === 'phone_code' && harness.calls.submitAuthStep[0][2] === '12345');

  let threw = false;
  try { harness.emitEvent({ type: 'group.updated', group_updated: { conversation_id: 'whatsapp:grupo', title: 'Renombrado', description: 'otra', member_count: 4 } }); } catch (_) { threw = true; }
  check('evento group.updated se procesa sin errores', threw === false && harness.handleGroupUpdatedEvent({ conversation_id: 'whatsapp:grupo', title: 'X' }) === true);

  finish();
}

run().catch((err) => { console.error('FAIL:', err); process.exit(1); });
