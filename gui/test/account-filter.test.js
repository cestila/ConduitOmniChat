// Click en la cuenta del rail: filtra la lista de chats de esa cuenta en vez
// de abrir la administración de cuentas; administrar sigue siendo sólo con "+".
// Ejecutar con: node test/account-filter.test.js

const { createHarness, createChecker } = require('./dom-harness');

const accounts = [
  { id: 'acc-wa', provider: 'whatsapp', label: 'WA Personal', identifier: '+5491100000001', status: 'connected' },
  { id: 'acc-tg', provider: 'telegram', label: 'TG Personal', identifier: '+5491100000002', status: 'connected' },
];

const contacts = [
  {
    id: 'c-wa',
    display_name: 'Contacto WA',
    channels: [{ id: 'ch-wa-1', provider: 'whatsapp', remote_id: '5491100000011', handle: '', account_id: 'acc-wa' }],
  },
  {
    id: 'c-tg',
    display_name: 'Contacto TG',
    channels: [{ id: 'ch-tg-1', provider: 'telegram', remote_id: 'u1', handle: '', account_id: 'acc-tg' }],
  },
];

const conversations = [
  { id: 'conv-wa', contact_id: 'c-wa', title: 'Chat WA', provider: 'whatsapp', is_group: false, active_channel_id: 'ch-wa-1', last_message_at_unix: 3000, unread_count: 0, last_message_preview: 'hola' },
  { id: 'conv-tg', contact_id: 'c-tg', title: 'Chat TG', provider: 'telegram', is_group: false, active_channel_id: 'ch-tg-1', last_message_at_unix: 2000, unread_count: 0, last_message_preview: 'hola' },
  { id: 'conv-fallback', contact_id: 'c-x', title: 'Chat Fallback', provider: 'whatsapp', is_group: false, last_message_at_unix: 1000, unread_count: 0, last_message_preview: 'hola' },
];

(async () => {
  const app = createHarness({ conversations, contacts, accounts });
  await app.start();

  const { check, finish } = createChecker();
  const state = app.state;
  const el = app.el;

  const tick = () => new Promise(r => setTimeout(r, 15));
  const listHtml = () => {
    const node = el.conversationList;
    if (node._html && node._html.includes('No hay conversaciones activas')) return node._html;
    if (node.children && node.children.length > 0) return node.children.map(c => c.innerHTML || '').join('\n');
    return node._html || '';
  };
  const renderList = async () => { app.renderConversations(); await tick(); };

  const waPill = el.accountsPills.children[0];
  const tgPill = el.accountsPills.children[1];
  check('el rail renderiza una pill por cuenta', el.accountsPills.children.length === 2, String(el.accountsPills.children.length));

  // 1. Click en cuenta WhatsApp: filtra sus chats y no abre administración
  waPill.click();
  await tick();
  check('click en cuenta activa el filtro de esa cuenta', state.activeAccountId === 'acc-wa', String(state.activeAccountId));
  check('sólo quedan los chats de la cuenta (canal + fallback de proveedor único)',
    listHtml().includes('Chat WA') && listHtml().includes('Chat Fallback') && !listHtml().includes('Chat TG'), listHtml().slice(0, 400));
  check('la pill de la cuenta queda marcada como activa', waPill.classList.contains('active'));
  check('la pill inactiva no queda marcada', !tgPill.classList.contains('active'));
  check('el click en la cuenta NO abre la vista de administración',
    !app.documentStub.getElementById('view-accounts').classList.contains('active'));

  // 2. Click en la otra cuenta: cambia el filtro y resetea el filtro de proveedor
  state.activeFilter = 'telegram';
  tgPill.click();
  await tick();
  check('click en la otra cuenta cambia el filtro', state.activeAccountId === 'acc-tg', String(state.activeAccountId));
  check('al elegir una cuenta el filtro de proveedor vuelve a "all"', state.activeFilter === 'all', String(state.activeFilter));
  check('sólo queda el chat de Telegram', listHtml().includes('Chat TG') && !listHtml().includes('Chat WA') && !listHtml().includes('Chat Fallback'), listHtml().slice(0, 400));

  // 3. Click en la cuenta activa: limpia el filtro
  tgPill.click();
  await tick();
  check('click de nuevo en la cuenta activa limpia el filtro', state.activeAccountId === null, String(state.activeAccountId));
  check('sin filtro de cuenta vuelven todos los chats',
    listHtml().includes('Chat WA') && listHtml().includes('Chat TG') && listHtml().includes('Chat Fallback'), listHtml().slice(0, 400));
  check('al limpiar el filtro la pill vuelve a Todos', el.tabAllConvs.classList.contains('active') || !tgPill.classList.contains('active'));

  // 4. El botón "+" sigue abriendo la administración de cuentas
  waPill.click();
  await tick();
  el.btnOpenAccounts.click();
  check('el botón "+" abre la vista de administración',
    app.documentStub.getElementById('view-accounts').classList.contains('active'));
  check('el botón "+" no pisa el filtro de cuenta activo', state.activeAccountId === 'acc-wa', String(state.activeAccountId));

  // 5. Filtro de proveedor convivio con el de cuenta (AND)
  await renderList();
  state.activeFilter = 'telegram';
  await renderList();
  check('con filtro de cuenta WA + proveedor Telegram no queda ningún chat',
    !listHtml().includes('Chat WA') && !listHtml().includes('Chat TG') && !listHtml().includes('Chat Fallback'), listHtml().slice(0, 400));
  state.activeFilter = 'all';
  await renderList();
  check('al volver el proveedor a "all" reaparecen los chats de la cuenta',
    listHtml().includes('Chat WA') && listHtml().includes('Chat Fallback') && !listHtml().includes('Chat TG'), listHtml().slice(0, 400));

  // 6. Multi-cuenta del mismo proveedor: account_id directo, canal del contacto y sin fallback ambiguo
  const multiApp = createHarness({
    accounts: [
      { id: 'acc-wa-1', provider: 'whatsapp', label: 'WA 1', identifier: '+1', status: 'connected' },
      { id: 'acc-wa-2', provider: 'whatsapp', label: 'WA 2', identifier: '+2', status: 'connected' },
      { id: 'acc-tg-1', provider: 'telegram', label: 'TG 1', identifier: '+3', status: 'connected' },
    ],
    contacts: [
      { id: 'c2', display_name: 'C2', channels: [{ id: 'ch-wa2', provider: 'whatsapp', remote_id: '2', handle: '', account_id: 'acc-wa-2' }] },
    ],
    conversations: [
      { id: 'conv-direct', contact_id: 'c1', account_id: 'acc-wa-1', title: 'Direct WA1', provider: 'whatsapp', is_group: false, last_message_at_unix: 3000, unread_count: 0, last_message_preview: 'hi' },
      { id: 'conv-ch2', contact_id: 'c2', active_channel_id: 'ch-wa2', title: 'Channel WA2', provider: 'whatsapp', is_group: false, last_message_at_unix: 2000, unread_count: 0, last_message_preview: 'hi' },
      { id: 'conv-ambig', contact_id: 'cx', title: 'Ambiguous WA', provider: 'whatsapp', is_group: false, last_message_at_unix: 1000, unread_count: 0, last_message_preview: 'hi' },
    ],
  });
  await multiApp.start();
  const multiHtml = () => {
    const node = multiApp.el.conversationList;
    if (node._html && node._html.includes('No hay conversaciones activas')) return node._html;
    if (node.children && node.children.length > 0) return node.children.map(c => c.innerHTML || '').join('\n');
    return node._html || '';
  };
  const multiPills = multiApp.el.accountsPills.children;
  multiPills[0].click();
  await tick();
  check('conv.account_id directo filtra a su cuenta sin fallback ambiguo',
    multiApp.state.activeAccountId === 'acc-wa-1' && multiHtml().includes('Direct WA1') && !multiHtml().includes('Channel WA2') && !multiHtml().includes('Ambiguous WA'), multiHtml().slice(0, 300));
  multiPills[1].click();
  await tick();
  check('el canal activo del contacto resuelve la segunda cuenta del mismo proveedor',
    multiApp.state.activeAccountId === 'acc-wa-2' && multiHtml().includes('Channel WA2') && !multiHtml().includes('Direct WA1') && !multiHtml().includes('Ambiguous WA'), multiHtml().slice(0, 300));
  multiApp.el.tabAllConvs.click();
  await tick();
  check('click en "Todos" (tab-all-convs) limpia el filtro de cuenta',
    multiApp.state.activeAccountId === null && multiApp.el.tabAllConvs.classList.contains('active')
      && multiHtml().includes('Direct WA1') && multiHtml().includes('Channel WA2') && multiHtml().includes('Ambiguous WA'), multiHtml().slice(0, 300));

  // 7. Contactos que llegan después resuelven el mapeo; recargar sin cambios no reescribe el DOM
  let delayedContacts = [];
  const delayedApp = createHarness({
    accounts: [
      { id: 'acc-a', provider: 'whatsapp', label: 'WA A', identifier: '+1', status: 'connected' },
      { id: 'acc-b', provider: 'whatsapp', label: 'WA B', identifier: '+2', status: 'connected' },
    ],
    contacts: [],
    listContacts: () => delayedContacts,
    conversations: [
      { id: 'conv-b', contact_id: 'cb', active_channel_id: 'ch-b', title: 'Chat B', provider: 'whatsapp', is_group: false, last_message_at_unix: 2000, unread_count: 0, last_message_preview: 'hi' },
    ],
  });
  await delayedApp.start();
  const delayedHtml = () => {
    const node = delayedApp.el.conversationList;
    if (node._html && node._html.includes('No hay conversaciones activas')) return node._html;
    if (node.children && node.children.length > 0) return node.children.map(c => c.innerHTML || '').join('\n');
    return node._html || '';
  };
  delayedApp.el.accountsPills.children[1].click();
  await tick();
  check('sin contactos cargados una cuenta entre varias del mismo proveedor no adivina dueño',
    delayedApp.state.activeAccountId === 'acc-b' && !delayedHtml().includes('Chat B'), delayedHtml().slice(0, 200));
  delayedContacts = [{ id: 'cb', display_name: 'Contacto B', channels: [{ id: 'ch-b', provider: 'whatsapp', remote_id: '2', handle: '', account_id: 'acc-b' }] }];
  await delayedApp.loadContacts();
  await tick();
  check('cuando llegan los contactos el chat aparece bajo su cuenta', delayedHtml().includes('Chat B'), delayedHtml().slice(0, 300));
  const childrenBefore = delayedApp.el.conversationList.children.slice();
  await delayedApp.loadContacts();
  await tick();
  const childrenAfter = delayedApp.el.conversationList.children;
  check('recargar contactos sin cambios no reescribe la lista',
    childrenBefore.length > 0 && childrenAfter.length === childrenBefore.length && childrenBefore.every((n, i) => n === childrenAfter[i]));

  finish();
})();
