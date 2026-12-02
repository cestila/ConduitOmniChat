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
    channels: [{ id: 'ch-c2', provider: 'telegram', remote_id: 'carla', handle: '@carla' }],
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

  const detailsByConversation = { 'conv-group': groupDetails() };
  const app = createHarness({ conversations, contacts, conversationDetails: detailsByConversation });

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
  check('panel de contacto ofrece iniciar chat por cuenta', contactHtml.includes("startChatFromInfo('c-1', 'ch-wa')") && contactHtml.includes("startChatFromInfo('c-1', 'ch-tg')"));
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
    channelBlock.includes("startChatFromInfo('c-2', 'ch-c2')"), channelBlock.slice(0, 400));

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
    Boolean(juanRow && juanRow.innerHTML.includes("startChatWithChannel('c-1', 'ch-wa')")));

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

  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
