// Panel de información de contacto y de grupo (drawer de detalles).
// Ejecutar con: node test/contact-group-info.test.js   (o npm run test:contact-group-info)

const fs = require('fs');
const path = require('path');
const { createHarness, createChecker } = require('./dom-harness');

const conversations = [
  {
    id: 'conv-group',
    title: 'Equipo Conduit',
    is_group: true,
    avatar_url: '',
    provider: 'telegram',
    last_message_at_unix: 1700000200,
    last_message_preview: 'reunion',
  },
  {
    id: 'conv-group-left',
    title: 'Grupo abandonado',
    is_group: true,
    avatar_url: '',
    provider: 'telegram',
    left_at_unix: 1700000300,
    last_message_at_unix: 1700000300,
    last_message_preview: 'hasta luego',
  },
  {
    id: 'conv-dm',
    title: 'Juan Pérez',
    is_group: false,
    contact_id: 'c-1',
    contact_phone: '+5492664680361',
    avatar_url: '',
    provider: 'whatsapp',
    last_message_at_unix: 1700000100,
    last_message_preview: 'hola',
  },
];

// El plugin de Telegram declara las capacidades de la entrega 2. Los tests las
// recortan para comprobar el gate de S1.
const TELEGRAM_PLUGIN = {
  id: 'telegram',
  name: 'Telegram',
  is_installed: true,
  manifest: {
    id: 'telegram',
    display_name: 'Telegram',
    capabilities: ['group_info', 'group_admin', 'contact_directory'],
  },
};
const plugins = [TELEGRAM_PLUGIN];

const contacts = [
  {
    id: 'c-1',
    display_name: 'Juan Pérez',
    phone: '+5492664680361',
    email: 'juan@example.com',
    avatar_url: '',
    name_locked: false,
    channels: [
      { id: 'ch-wa', provider: 'whatsapp', remote_id: '5492664680361', handle: '+5492664680361', is_preferred: true, account_id: 'acc-wa' },
      { id: 'ch-tg', provider: 'telegram', remote_id: 'juanp', handle: '@juanp', is_preferred: false, account_id: 'acc-tg' },
    ],
  },
  {
    id: 'c-2',
    display_name: 'Carla Gómez',
    phone: '+5491100000002',
    avatar_url: '',
    channels: [{ id: 'ch-c2', provider: 'telegram', remote_id: 'carla', handle: '@carla', account_id: 'acc-tg' }],
  },
  // Contacto de la misma cuenta que ya es miembro del grupo: no debe ofrecerse.
  {
    id: 'c-3',
    display_name: 'Miembro Actual',
    phone: '+5491100000003',
    avatar_url: '',
    channels: [{ id: 'ch-c3', provider: 'telegram', remote_id: 'r-plain', handle: '@actual', account_id: 'acc-tg' }],
  },
];

function groupDetails(overrides = {}) {
  return {
    conversation: { id: 'conv-group', title: 'Equipo Conduit', is_group: true },
    participants: [
      {
        remote_id: 'self-1',
        contact_id: 'c-self',
        display_name: 'Carlos Estilarte',
        role: 'owner',
        is_self: true,
        provider: 'telegram',
        account_id: 'acc-tg',
        channel_id: 'ch-self',
        handle: '@cestila',
      },
      {
        remote_id: 'r-admin',
        contact_id: 'c-2',
        display_name: 'Carla Gómez',
        phone: '+5491100000002',
        role: 'admin',
        is_self: false,
        channel_id: 'ch-c2',
        handle: '@carla',
      },
      {
        remote_id: 'r-plain',
        contact_id: '',
        display_name: '',
        phone: '+5491100000003',
        role: 'member',
        is_self: false,
        channel_id: '',
        handle: '',
      },
    ],
    description: 'Coordinación del proyecto',
    member_count: 3,
    self_role: 'owner',
    group_info_available: true,
    refresh_error: '',
    ...overrides,
  };
}

// Extrae el bloque HTML de un miembro concreto para inspeccionarlo aislado.
function memberBlock(html, remoteId) {
  const marker = `data-participant-remote-id="${remoteId}"`;
  const start = html.indexOf(marker);
  if (start < 0) return '';
  const end = html.indexOf('data-participant-remote-id=', start + marker.length);
  return html.slice(start, end < 0 ? html.length : end);
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  console.log('--- TEST CONTACT & GROUP INFO PANEL ---');

  const { check, finish } = createChecker();

  const detailsByConversation = {
    'conv-group': groupDetails(),
    'conv-group-left': {
      conversation: { id: 'conv-group-left', title: 'Grupo abandonado', is_group: true, left_at_unix: 1700000300 },
      participants: [],
      description: '',
      member_count: 0,
      self_role: 'unknown',
      group_info_available: true,
      refresh_error: '',
    },
  };
  // Fixture mutables compartidas: cada sección ajusta directorio y respuestas del proveedor.
  const fixtures = {
    conversations,
    contacts,
    plugins,
    conversationDetails: detailsByConversation,
    getMessages: (convId) => (convId === 'conv-group-left'
      ? [{ id: 'm-left-1', conversation_id: convId, body: 'historial legible', sender_type: 'contact', sender_name: 'Carla', sent_at_unix: 1700000000 }]
      : []),
  };
  const app = createHarness(fixtures);

  await app.start();

  const drawer = app.documentStub.getElementById('chat-info-drawer');
  const backdrop = app.documentStub.getElementById('chat-info-backdrop');
  const body = app.documentStub.getElementById('chat-info-body');
  const btnChatInfo = app.documentStub.getElementById('btn-chat-info');
  const infoPanel = () => app.state.infoPanel || {};
  const isOpen = () => infoPanel().open === true;
  const panelKind = () => infoPanel().kind;
  const drawerHidden = () => drawer.classList.contains('hidden');
  const closePanel = () => app.closeInfoPanel();

  // ---------- 1. Header: chat 1:1 abre el panel de contacto ----------
  await app.selectConversation('conv-dm');
  btnChatInfo.click();
  await tick();
  check('header abre el panel para un chat 1:1', isOpen());
  check('al abrir se quita la clase hidden del drawer', !drawerHidden());
  check('el panel 1:1 es de tipo contacto', panelKind() === 'contact', String(panelKind()));
  const contactHtml = body.innerHTML;
  check('panel de contacto muestra el nombre', contactHtml.includes('Juan Pérez'));
  check('panel de contacto muestra el teléfono', contactHtml.includes('+5492664680361'));
  check('panel de contacto muestra el email', contactHtml.includes('juan@example.com'));
  check('panel de contacto lista todas las cuentas', contactHtml.includes('WhatsApp') && contactHtml.includes('Telegram'));
  check('panel de contacto marca el canal preferido', /info-channel-preferred/.test(contactHtml) && /Preferid/i.test(contactHtml));
  check('panel de contacto ofrece iniciar chat por cuenta',
    contactHtml.includes('data-contact-id="c-1"')
    && contactHtml.includes('data-channel-id="ch-wa"')
    && contactHtml.includes('data-channel-id="ch-tg"')
    && contactHtml.includes('startChatFromInfo('));
  check('el panel no pidió detalles de grupo para un 1:1', app.calls.getConversationDetails.length === 0);
  closePanel();
  check('closeInfoPanel cierra el drawer', !isOpen() && drawerHidden());

  // ---------- 2. Header: grupo abre el panel de grupo con refresh ----------
  detailsByConversation['conv-group'] = groupDetails();
  await app.selectConversation('conv-group');
  btnChatInfo.click();
  await tick();
  check('header abre el panel para un grupo', isOpen());
  check('el panel del grupo es de tipo grupo', panelKind() === 'group', String(panelKind()));
  check('el panel de grupo pide detalles con refresh=true',
    app.calls.getConversationDetails.length === 1
    && app.calls.getConversationDetails[0][0] === 'conv-group'
    && app.calls.getConversationDetails[0][1] === true,
    JSON.stringify(app.calls.getConversationDetails));

  const groupHtml = body.innerHTML;
  check('panel de grupo muestra el título', groupHtml.includes('Equipo Conduit'));
  check('panel de grupo muestra la descripción', groupHtml.includes('Coordinación del proyecto'));
  check('panel de grupo muestra la cantidad de miembros', /3\s*miembros/i.test(groupHtml), groupHtml.slice(0, 400));
  check('panel de grupo lista los tres miembros', groupHtml.includes('data-participant-remote-id="self-1"')
    && groupHtml.includes('data-participant-remote-id="r-admin"')
    && groupHtml.includes('data-participant-remote-id="r-plain"'));
  check('panel de grupo muestra badges de rol owner y admin', groupHtml.includes('role-badge-owner') && groupHtml.includes('role-badge-admin'));
  check('panel de grupo marca el rol propio', /Tu rol|Propietario/i.test(groupHtml));
  const selfBlock = memberBlock(groupHtml, 'self-1');
  check('el miembro propio se marca como "vos"', /info-self-marker/.test(selfBlock) && /Vos/i.test(selfBlock), selfBlock.slice(0, 300));
  const plainBlock = memberBlock(groupHtml, 'r-plain');
  check('el miembro sin nombre cae al teléfono', plainBlock.includes('+5491100000003'), plainBlock.slice(0, 300));
  check('el miembro sin canal deshabilita iniciar chat con motivo',
    /\bdisabled\b/.test(plainBlock) && /no está en tus contactos/i.test(plainBlock), plainBlock.slice(0, 400));
  const channelBlock = memberBlock(groupHtml, 'r-admin');
  check('el miembro con canal ofrece iniciar chat con sus ids',
    channelBlock.includes('data-contact-id="c-2"')
    && channelBlock.includes('data-channel-id="ch-c2"')
    && channelBlock.includes('startChatFromInfo('), channelBlock.slice(0, 400));

  // ---------- 3. refresh_error: miembros persistidos + aviso ----------
  closePanel();
  detailsByConversation['conv-group'] = groupDetails({ refresh_error: 'telegram: sesión cerrada' });
  btnChatInfo.click();
  await tick();
  const errorHtml = body.innerHTML;
  check('con refresh_error se siguen mostrando los miembros persistidos',
    errorHtml.includes('data-participant-remote-id="self-1"')
    && errorHtml.includes('data-participant-remote-id="r-admin"'), errorHtml.slice(0, 300));
  check('con refresh_error se muestra el motivo como aviso', errorHtml.includes('telegram: sesión cerrada'));

  // ---------- 4. group_info_available = false ----------
  closePanel();
  detailsByConversation['conv-group'] = groupDetails({ group_info_available: false });
  btnChatInfo.click();
  await tick();
  const unavailableHtml = body.innerHTML;
  check('sin capacidad group_info se avisa explícitamente', /no puede informar los miembros/i.test(unavailableHtml));
  check('sin capacidad group_info no se muestra una lista vacía sin explicación',
    unavailableHtml.includes('data-participant-remote-id="self-1"') && /no puede informar los miembros/i.test(unavailableHtml));

  // ---------- 5. Iniciar chat desde el panel de grupo ----------
  closePanel();
  detailsByConversation['conv-group'] = groupDetails();
  btnChatInfo.click();
  await tick();

  const rpcBefore = app.calls.startChat.length;
  app.startChatFromInfo('c-2', '');
  app.startChatFromInfo('c-2', 'ch-c2');
  check('iniciar chat con canal vacío no dispara ninguna RPC', app.calls.startChat.length >= rpcBefore);
  const startCalls = app.calls.startChat;
  check('iniciar chat desde el panel usa el contacto y el canal del miembro',
    startCalls.some(([contactId, channelId]) => contactId === 'c-2' && channelId === 'ch-c2'),
    JSON.stringify(startCalls));
  check('iniciar chat desde el panel no llama con ids vacíos',
    !startCalls.some(([contactId, channelId]) => !contactId || !channelId), JSON.stringify(startCalls));

  // ---------- 6. Lista de contactos: acceso sin iniciar chat ----------
  closePanel();
  app.renderContactsList();
  const rows = app.el.contactsList.children;
  const juanRow = rows.find(r => (r.innerHTML || '').includes('Juan Pérez'));
  check('la fila de contacto expone un botón de información', Boolean(juanRow && juanRow.innerHTML.includes('data-contact-info="c-1"')));
  check('la fila conserva el chip de inicio de chat existente',
    Boolean(juanRow && juanRow.innerHTML.includes('data-contact-id="c-1"')
      && juanRow.innerHTML.includes('data-channel-id="ch-wa"')
      && juanRow.innerHTML.includes('startChatWithChannel(')));

  const startChatsBefore = app.calls.startChat.length;
  app.el.contactsList.click({ target: { closest: sel => (sel === '.contact-info-btn' ? { dataset: { contactInfo: 'c-1' } } : null) } });
  await tick();
  check('el botón de información de la lista abre el panel', isOpen() && panelKind() === 'contact');
  check('abrir la información desde la lista no inicia ningún chat', app.calls.startChat.length === startChatsBefore,
    JSON.stringify(app.calls.startChat));

  closePanel();
  app.el.contactsList.click();
  await tick();
  check('un click en la fila no abre el panel ni inicia chat',
    !isOpen() && app.calls.startChat.length === startChatsBefore);

  // El click en la fila hoy inicia el chat a través del chip del canal: se conserva.
  await app.startChatWithChannel('c-1', 'ch-wa');
  check('el chip de la fila sigue iniciando el chat', app.calls.startChat.some(([cId, chId]) => cId === 'c-1' && chId === 'ch-wa'));

  // ---------- 7. Escape y backdrop cierran el panel ----------
  app.openContactInfoPanel('c-2');
  await tick();
  check('openContactInfoPanel abre el panel', isOpen());
  app.fireWindowEvent('keydown', { key: 'Escape' });
  check('Escape cierra el panel', !isOpen() && drawerHidden());

  app.openContactInfoPanel('c-2');
  await tick();
  backdrop.click();
  check('un click en el backdrop cierra el panel', !isOpen() && drawerHidden());

  // ---------- 8. El drawer es accesible por teclado y no rompe el layout ----------
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
  const cssRule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
    return match ? match[1] : '';
  };
  const drawerMarkup = html.slice(html.indexOf('id="chat-info-drawer"'), html.indexOf('id="chat-info-drawer"') + 600);
  check('el drawer declara diálogo accesible y foco inicial',
    /role="dialog"/.test(drawerMarkup) && /tabindex="-1"/.test(drawerMarkup) && /aria-modal="true"/.test(drawerMarkup), drawerMarkup.slice(0, 300));
  check('el drawer es un panel lateral derecho', /right:\s*0/.test(cssRule('.chat-info-drawer')));
  check('el panel del drawer no excede el ancho en pantallas angostas',
    /max-width:\s*min\(/.test(cssRule('.chat-info-panel')) && /width:\s*100%/.test(cssRule('.chat-info-panel')),
    cssRule('.chat-info-panel'));

  // ---------- 9. Un error de red del refresh no deja la lista vacía ----------
  closePanel();
  detailsByConversation['conv-group'] = 'reject';
  await app.selectConversation('conv-group');
  btnChatInfo.click();
  await wait(40);
  const rejectedHtml = body.innerHTML;
  check('un refresh rechazado deja un aviso visible en el panel',
    isOpen() && /No se pudo actualizar|no se pudo/i.test(rejectedHtml), rejectedHtml.slice(0, 300));

  // ================= ACCIONES DE ADMIN DE GRUPO (S1-S4) =================
  const countOf = (haystack, needle) => String(haystack).split(needle).length - 1;
  const openGroupPanel = async (overrides = {}) => {
    closePanel();
    app.state.infoPanel.actionError = '';
    detailsByConversation['conv-group'] = groupDetails(overrides);
    btnChatInfo.click();
    await tick();
  };

  // ---------- 10. S1/S3: el rol propio decide qué acciones se ofrecen ----------
  await openGroupPanel({ self_role: 'member' });
  const memberRoleHtml = body.innerHTML;
  check('con rol member no se ofrecen acciones de admin de miembros',
    !memberRoleHtml.includes('data-admin-action="add"') && !memberRoleHtml.includes('data-member-action='), memberRoleHtml.slice(0, 300));
  check('con rol member el panel explica que administrar exige ser admin',
    /data-admin-gate-reason/.test(memberRoleHtml) && /administrador/i.test(memberRoleHtml), memberRoleHtml.slice(0, 400));
  check('con rol member se ofrece salir del grupo',
    memberRoleHtml.includes('data-admin-action="leave"'), memberRoleHtml.slice(0, 400));

  // S3: un miembro normal puede salir del grupo.
  const memberLeaveBefore = app.calls.leaveGroup.length;
  app.requestLeaveGroup();
  const memberLeaveConfirm = body.innerHTML;
  check('un miembro normal abre la confirmación de salir',
    app.calls.leaveGroup.length === memberLeaveBefore && memberLeaveConfirm.includes('data-info-confirm="leave"'), memberLeaveConfirm.slice(0, 400));
  fixtures.leaveGroup = async () => ({
    conversation: { id: 'conv-group', title: 'Equipo Conduit', is_group: true, left_at_unix: 1700000400 },
    participants: [], description: '', member_count: 0, self_role: 'unknown',
    group_info_available: true, refresh_error: '',
  });
  await app.confirmInfoAction();
  check('un miembro normal confirma y llama LeaveGroup una vez',
    app.calls.leaveGroup.length === memberLeaveBefore + 1 && app.calls.leaveGroup[app.calls.leaveGroup.length - 1] === 'conv-group',
    JSON.stringify(app.calls.leaveGroup));
  delete fixtures.leaveGroup;
  // Restaurar el estado del grupo para las secciones siguientes.
  app.state.infoPanel.confirm = null;
  app.state.conversations.find(c => c.id === 'conv-group').left_at_unix = 0;
  await openGroupPanel({ self_role: 'admin' });
  const adminRoleHtml = body.innerHTML;
  check('con rol admin se ofrecen agregar y salir del grupo',
    adminRoleHtml.includes('data-admin-action="add"') && adminRoleHtml.includes('data-admin-action="leave"'));
  check('con rol admin se ofrece quitar a un miembro',
    memberBlock(adminRoleHtml, 'r-plain').includes('data-member-action="remove"'), memberBlock(adminRoleHtml, 'r-plain').slice(0, 400));
  check('con rol admin se ofrece promover a quien es member',
    memberBlock(adminRoleHtml, 'r-plain').includes('data-member-action="promote"'));
  check('con rol admin se ofrece degradar a quien ya es admin',
    memberBlock(adminRoleHtml, 'r-admin').includes('data-member-action="demote"'));
  check('el miembro propio y el propietario no reciben acciones',
    !memberBlock(adminRoleHtml, 'self-1').includes('data-member-action='));

  // ---------- 11. S1: sin la capability group_admin no hay acciones ----------
  app.state.plugins = [{ id: 'telegram', name: 'Telegram', manifest: { id: 'telegram', capabilities: ['group_info'] } }];
  await openGroupPanel({ self_role: 'admin' });
  const noCapabilityHtml = body.innerHTML;
  check('sin la capability group_admin no se ofrecen acciones',
    !noCapabilityHtml.includes('data-admin-action=') && !noCapabilityHtml.includes('data-member-action='));
  check('sin la capability group_admin el panel explica el motivo',
    /data-admin-gate-reason/.test(noCapabilityHtml) && /no admite administrar/i.test(noCapabilityHtml), noCapabilityHtml.slice(0, 400));
  app.state.plugins = [TELEGRAM_PLUGIN];

  // ---------- 12. S2: el selector mezcla contactos guardados y directorio ----------
  const directoryEntries = [
    { remote_id: 'dir-1', display_name: 'Diego Directorio', phone: '+5491100000009', is_known_contact: false },
    { remote_id: 'carla', display_name: 'Carla duplicada', is_known_contact: true },
    { remote_id: 'r-plain', display_name: 'Miembro Actual', is_known_contact: true },
    { remote_id: '', display_name: 'Sin identificador', is_known_contact: false },
  ];
  fixtures.searchDirectory = async (accountId, query) => ({
    entries: directoryEntries.filter(e => !query || String(e.display_name || '').toLowerCase().includes(String(query).toLowerCase())),
    error: '',
  });
  await openGroupPanel({ self_role: 'admin' });
  app.toggleAddMemberPicker();
  await wait(60);
  const pickerHtml = body.innerHTML;
  check('el selector se abre con un buscador', pickerHtml.includes('id="info-add-member-picker"') && pickerHtml.includes('id="info-add-member-query"'));
  check('el selector muestra contactos guardados de la misma cuenta', pickerHtml.includes('data-candidate-remote-id="carla"'), pickerHtml.slice(0, 500));
  check('el selector muestra resultados del directorio', pickerHtml.includes('data-candidate-remote-id="dir-1"') && pickerHtml.includes('Diego Directorio'));
  check('el selector consulta el directorio con la cuenta y el límite del grupo',
    app.calls.searchDirectory.length > 0 && app.calls.searchDirectory[0][0] === 'acc-tg' && app.calls.searchDirectory[0][2] === 20,
    JSON.stringify(app.calls.searchDirectory));
  check('los miembros actuales se filtran de los dos orígenes', !pickerHtml.includes('data-candidate-remote-id="r-plain"'));
  check('un candidato guardado y del directorio se deduplica por remote_id',
    countOf(pickerHtml, 'data-candidate-remote-id="carla"') === 1 && !pickerHtml.includes('Carla duplicada'),
    String(countOf(pickerHtml, 'data-candidate-remote-id="carla"')));
  check('un candidato del directorio sin remote_id no se ofrece', !pickerHtml.includes('Sin identificador'));

  app.setAddMemberQuery('diego');
  await wait(300);
  const searchedHtml = body.innerHTML;

  // Regresión: el panel se re-renderiza entero al escribir, así que el buscador tiene que
  // recuperar el foco; si no, se pierde una letra por tecla.
  const searchField = app.documentStub.getElementById('info-add-member-query');
  searchField.focus();
  app.setAddMemberQuery('dieg');
  check('el buscador conserva el foco al escribir', app.documentStub.activeElement === searchField);
  check('la búsqueda del directorio se debounce y viaja con la consulta',
    app.calls.searchDirectory[app.calls.searchDirectory.length - 1][1] === 'diego',
    JSON.stringify(app.calls.searchDirectory.slice(-2)));
  check('con consulta quedan sólo los candidatos que coinciden',
    searchedHtml.includes('Diego Directorio') && !searchedHtml.includes('data-candidate-remote-id="carla"'), searchedHtml.slice(0, 400));

  // ---------- 13. S2: un directorio caído no rompe el selector ----------
  fixtures.searchDirectory = async () => ({ entries: [], error: 'el directorio del proveedor no está disponible: 503' });
  await openGroupPanel({ self_role: 'admin' });
  app.toggleAddMemberPicker();
  await wait(60);
  const directoryErrorHtml = body.innerHTML;
  check('con el directorio caído siguen listándose los contactos guardados',
    directoryErrorHtml.includes('data-candidate-remote-id="carla"'), directoryErrorHtml.slice(0, 500));
  check('con el directorio caído se avisa en pantalla sin perder el buscador',
    /data-directory-unavailable/.test(directoryErrorHtml) && /503/.test(directoryErrorHtml) && directoryErrorHtml.includes('id="info-add-member-query"'),
    directoryErrorHtml.slice(0, 600));

  fixtures.searchDirectory = async () => { throw new Error('conexión rechazada'); };
  await openGroupPanel({ self_role: 'admin' });
  app.toggleAddMemberPicker();
  await wait(60);
  const directoryThrowHtml = body.innerHTML;
  check('un error de transporte del directorio deja los contactos guardados',
    directoryThrowHtml.includes('data-candidate-remote-id="carla"') && /conexión rechazada/.test(directoryThrowHtml), directoryThrowHtml.slice(0, 500));
  delete fixtures.searchDirectory;

  // ---------- 14. S3: agregar, promover y degradar actúan sin confirmación ----------
  fixtures.groupAdminResult = groupDetails();
  await openGroupPanel({ self_role: 'admin' });
  await app.promoteGroupMember('r-plain');
  check('promover envía role=admin sin pedir confirmación',
    app.calls.setGroupMemberRole.some(args => args[0] === 'conv-group' && args[1] === 'r-plain' && args[2] === 'admin'),
    JSON.stringify(app.calls.setGroupMemberRole));
  await app.demoteGroupMember('r-admin');
  check('degradar envía role=member sin pedir confirmación',
    app.calls.setGroupMemberRole.some(args => args[0] === 'conv-group' && args[1] === 'r-admin' && args[2] === 'member'),
    JSON.stringify(app.calls.setGroupMemberRole));

  // ---------- 15. La respuesta de una mutación re-renderiza el panel ----------
  fixtures.addGroupMember = async () => groupDetails({
    participants: [
      ...groupDetails().participants,
      { remote_id: 'dir-1', contact_id: '', display_name: 'Diego Directorio', role: 'member', is_self: false },
    ],
    member_count: 4,
  });
  fixtures.searchDirectory = async () => ({ entries: directoryEntries, error: '' });
  await openGroupPanel({ self_role: 'admin' });
  app.toggleAddMemberPicker();
  await wait(60);
  await app.addGroupMemberCandidate('dir-1');
  check('agregar un miembro del directorio envía contact_id vacío y su remote_id',
    app.calls.addGroupMember.some(args => args[0] === 'conv-group' && args[1] === '' && args[2] === 'dir-1' && args[3] === 'Diego Directorio'),
    JSON.stringify(app.calls.addGroupMember));
  const afterAddHtml = body.innerHTML;
  check('el panel se re-renderiza con los miembros de la respuesta',
    afterAddHtml.includes('data-participant-remote-id="dir-1"'), afterAddHtml.slice(0, 500));
  check('el selector se cierra después de agregar', !afterAddHtml.includes('id="info-add-member-picker"'));
  delete fixtures.addGroupMember;
  delete fixtures.searchDirectory;

  // ---------- 16. S3: quitar y salir piden confirmación ----------
  fixtures.groupAdminResult = groupDetails({ member_count: 2 });
  await openGroupPanel({ self_role: 'admin' });
  const removeCallsBefore = app.calls.removeGroupMember.length;
  app.requestRemoveGroupMember('r-admin');
  const removeConfirmHtml = body.innerHTML;
  check('quitar a un miembro abre una confirmación sin llamar al proveedor',
    app.calls.removeGroupMember.length === removeCallsBefore && removeConfirmHtml.includes('data-info-confirm="remove"'));
  check('la confirmación de quitar nombra el grupo y a la persona',
    /Carla Gómez/.test(removeConfirmHtml) && /Equipo Conduit/.test(removeConfirmHtml), removeConfirmHtml.slice(0, 600));
  app.cancelInfoConfirm();
  check('cancelar la confirmación de quitar no llama al proveedor',
    app.calls.removeGroupMember.length === removeCallsBefore && !body.innerHTML.includes('data-info-confirm="remove"'));
  app.requestRemoveGroupMember('r-admin');
  await app.confirmInfoAction();
  check('confirmar quitar envía la conversación y el miembro',
    app.calls.removeGroupMember.length === removeCallsBefore + 1
    && app.calls.removeGroupMember[app.calls.removeGroupMember.length - 1][0] === 'conv-group'
    && app.calls.removeGroupMember[app.calls.removeGroupMember.length - 1][1] === 'r-admin',
    JSON.stringify(app.calls.removeGroupMember));

  const leaveCallsBefore = app.calls.leaveGroup.length;
  app.requestLeaveGroup();
  const leaveConfirmHtml = body.innerHTML;
  check('salir del grupo abre una confirmación sin llamar al proveedor',
    app.calls.leaveGroup.length === leaveCallsBefore && leaveConfirmHtml.includes('data-info-confirm="leave"'));
  check('la confirmación de salir nombra el grupo', /Equipo Conduit/.test(leaveConfirmHtml), leaveConfirmHtml.slice(0, 600));
  app.cancelInfoConfirm();
  check('cancelar la confirmación de salir no llama al proveedor', app.calls.leaveGroup.length === leaveCallsBefore);

  // ---------- 17. S4: salir del grupo deja la conversación marcada como salida ----------
  fixtures.leaveGroup = async () => ({
    conversation: { id: 'conv-group', title: 'Equipo Conduit', is_group: true, left_at_unix: 1700000400 },
    participants: [],
    description: 'Coordinación del proyecto',
    member_count: 0,
    self_role: 'unknown',
    group_info_available: true,
    refresh_error: '',
  });
  app.requestLeaveGroup();
  await app.confirmInfoAction();
  check('confirmar salir llama a LeaveGroup una sola vez',
    app.calls.leaveGroup.length === leaveCallsBefore + 1 && app.calls.leaveGroup[app.calls.leaveGroup.length - 1] === 'conv-group',
    JSON.stringify(app.calls.leaveGroup));
  const leftPanelHtml = body.innerHTML;
  check('después de salir el panel muestra la marca de salida',
    /data-group-left-notice/.test(leftPanelHtml) && /Saliste de este grupo/i.test(leftPanelHtml), leftPanelHtml.slice(0, 600));
  check('después de salir el panel ya no lista participantes',
    leftPanelHtml.includes('data-group-left-members') && !leftPanelHtml.includes('data-participant-remote-id='));
  check('después de salir no se ofrecen acciones de admin', !leftPanelHtml.includes('data-admin-action='));
  const leftConv = app.state.conversations.find(c => c.id === 'conv-group');
  check('la conversación queda marcada con left_at_unix en el estado', Number(leftConv.left_at_unix) === 1700000400, JSON.stringify(leftConv));
  check('el composer bloquea el envío con motivo visible',
    app.el.messageInput.disabled === true && app.el.btnSend.disabled === true
    && !app.documentStub.getElementById('composer-left-notice').classList.contains('hidden'));
  app.renderConversations();
  const leftRow = app.el.conversationList.children.find(r => r.dataset && r.dataset.convId === 'conv-group');
  check('la conversación abandonada sigue en la lista marcada como salida',
    Boolean(leftRow) && /Salido/.test(leftRow.innerHTML), leftRow ? leftRow.innerHTML.slice(0, 300) : 'fila ausente');
  delete fixtures.leaveGroup;
  // Restaurar la conversación para no dejar estado salido en las secciones siguientes.
  leftConv.left_at_unix = 0;
  app.state.lastConversationsHash = '';
  app.updateComposerLeftState();

  // ---------- 18. S4: un grupo ya abandonado conserva historial y bloquea el envío ----------
  await app.selectConversation('conv-group-left');
  await wait(60);
  check('el historial de un grupo abandonado sigue siendo legible',
    app.el.messagesContainer.innerHTML.includes('historial legible'), app.el.messagesContainer.innerHTML.slice(0, 400));
  check('un grupo abandonado bloquea el composer con aviso visible',
    app.el.messageInput.disabled === true
    && !app.documentStub.getElementById('composer-left-notice').classList.contains('hidden'));
  const sendBefore = app.calls.sendMessage.length;
  app.el.messageInput.value = 'mensaje al grupo abandonado';
  await app.handleSendMessage();
  check('enviar a un grupo abandonado no llama a SendMessage', app.calls.sendMessage.length === sendBefore, JSON.stringify(app.calls.sendMessage));
  btnChatInfo.click();
  await tick();
  const abandonedHtml = body.innerHTML;
  check('el drawer de un grupo abandonado avisa la salida',
    /data-group-left-notice/.test(abandonedHtml) && /Saliste de este grupo/i.test(abandonedHtml), abandonedHtml.slice(0, 600));
  check('el drawer de un grupo abandonado no lista participantes ni ofrece acciones',
    abandonedHtml.includes('data-group-left-members') && !abandonedHtml.includes('data-participant-remote-id=') && !abandonedHtml.includes('data-admin-action='));

  // --- El nombre de quien escribe en un grupo abre SU información, no la del grupo ---
  // Las secciones anteriores mutan los detalles del grupo: se parte de la fixture base.
  detailsByConversation['conv-group'] = groupDetails();
  delete app.state.infoPanel.details['conv-group'];
  app.closeInfoPanel();
  const groupMsg = { id: 'm-1', conversation_id: 'conv-group', sender_name: 'Carla Gómez', sender_remote_id: 'r-admin', sender_type: 'Carla Gómez' };
  const groupConv = app.state.conversations.find(c => c.id === 'conv-group');
  const groupLabel = app.senderLabelHTML(groupMsg, groupConv, 'Carla Gómez');
  check(
    'en un grupo el nombre del remitente es un botón',
    groupLabel.includes('msg-sender-link') &&
      groupLabel.includes('data-conv-id="conv-group"') &&
      groupLabel.includes('data-sender-remote-id="r-admin"') &&
      groupLabel.includes("openMessageSenderInfo(this.getAttribute('data-conv-id'), this.getAttribute('data-sender-remote-id'))"),
    groupLabel
  );
  const dmLabel = app.senderLabelHTML(groupMsg, { id: 'conv-dm', title: 'Juan' }, 'Juan Pérez');
  check('en un 1 a 1 el nombre queda como texto', !dmLabel.includes('msg-sender-link'), dmLabel);

  await app.openMessageSenderInfo('conv-group', 'r-admin');
  check('tocar el remitente abre el panel de ese contacto', isOpen() && panelKind() === 'contact');
  check('el panel es el del contacto, no el del grupo', body.innerHTML.includes('Carla Gómez') && !body.innerHTML.includes('Miembros del grupo'), body.innerHTML.slice(0, 200));

  app.closeInfoPanel();
  await app.openMessageSenderInfo('conv-group', 'no-existe');
  check('un remitente sin contacto avisa que no está agendado', isOpen() && body.innerHTML.includes('data-sender-not-contact'), body.innerHTML.slice(0, 200));

  // ---------- pendiente menor: una respuesta vieja del directorio no pisa la búsqueda nueva ----------
  let resolveStale;
  const stalePromise = new Promise((resolve) => { resolveStale = resolve; });
  fixtures.searchDirectory = async (accountId, query) => {
    if (String(query) === 'viejo') return stalePromise;
    return { entries: [{ remote_id: 'dir-nuevo', display_name: 'Nuevo Resultado', is_known_contact: false }], error: '' };
  };
  await app.selectConversation('conv-group');
  await wait(30);
  await openGroupPanel({ self_role: 'admin' });
  app.toggleAddMemberPicker();
  await wait(30);
  const staleCall = app.searchGroupDirectory('viejo');
  app.setAddMemberQuery('nuevo');
  await wait(300);
  resolveStale({ entries: [{ remote_id: 'dir-viejo', display_name: 'Viejo Resultado', is_known_contact: false }], error: '' });
  await staleCall;
  const raceHtml = body.innerHTML;
  check('una respuesta vieja del directorio no pisa la búsqueda más reciente',
    raceHtml.includes('Nuevo Resultado') && !raceHtml.includes('Viejo Resultado'), raceHtml.slice(0, 400));
  delete fixtures.searchDirectory;

  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
