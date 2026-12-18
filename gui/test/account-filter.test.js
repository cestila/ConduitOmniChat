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

  finish();
})();
