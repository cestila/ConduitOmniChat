// Prueba de Fase 3 en la GUI: filtros rápidos, carpetas, menú contextual y búsqueda en chat.
const { createHarness, createChecker } = require('./dom-harness');

const conversations = [
  { id: 'c1', title: 'Ana', provider: 'telegram', contact_phone: '1001', last_message_at_unix: 300, unread_count: 2 },
  { id: 'c2', title: 'Beto', provider: 'telegram', contact_phone: '1002', last_message_at_unix: 200, pinned: true },
  { id: 'c3', title: 'Caro', provider: 'whatsapp', last_message_at_unix: 100, archived: true },
  { id: 'c4', title: 'Dani', provider: 'telegram', last_message_at_unix: 50, unread_marked: true },
];

(async () => {
  const app = createHarness({
    conversations,
    folders: [
      { id: 'f-work', provider: 'telegram', account_id: 'acc', remote_id: '2', title: 'Trabajo', position: 1, filter_json: JSON.stringify({ include: ['1001'] }) },
    ],
  });
  await app.start();
  const { check, finish } = createChecker();
  const convIds = () => (app.el.conversationList.children || []).map(child => child.dataset && child.dataset.convId).filter(Boolean);

  // S3: filtros rápidos.
  app.sandbox.setQuickFilter('all');
  check('filtro Todos excluye archivados', !convIds().includes('c3') && convIds().includes('c1'), JSON.stringify(convIds()));
  app.sandbox.setQuickFilter('unread');
  check('filtro No leídos muestra con unread_count o marcados', convIds().includes('c1') && convIds().includes('c4') && !convIds().includes('c2'), JSON.stringify(convIds()));
  app.sandbox.setQuickFilter('pinned');
  check('filtro Fijados muestra sólo fijados', convIds().length === 1 && convIds()[0] === 'c2', JSON.stringify(convIds()));
  app.sandbox.setQuickFilter('archived');
  check('filtro Archivados muestra sólo archivados', convIds().length === 1 && convIds()[0] === 'c3', JSON.stringify(convIds()));
  app.sandbox.setQuickFilter('all');

  // S3: carpeta de Telegram filtra por peers incluidos.
  app.state.folders = [
    { id: 'f-work', provider: 'telegram', account_id: 'acc', remote_id: '2', title: 'Trabajo', position: 1, filter_json: JSON.stringify({ include: ['1001'] }) },
  ];
  app.sandbox.setActiveFolder('f-work');
  check('carpeta activa filtra a los peers incluidos', convIds().length === 1 && convIds()[0] === 'c1', JSON.stringify(convIds()));
  app.sandbox.setActiveFolder('f-work');
  check('volver a la misma carpeta la desactiva', app.state.activeFolderId === null);

  // S3: menú contextual de chat → API updateConversationState.
  app.sandbox.openConversationMenu('c2');
  check('menú contextual se abre para la conversación', app.state.conversationMenu.open === true && app.state.conversationMenu.conversationId === 'c2');
  check('menú contextual ofrece acciones', String(app.documentStub.getElementById('conversation-menu-modal').innerHTML).includes('Silenciar siempre'));
  await app.sandbox.applyConversationMenuAction('archive');
  const firstState = app.calls.updateConversationState[0];
  check('Archivar llama updateConversationState con archived', firstState && firstState[0] === 'c2' && firstState[1].archived === true, JSON.stringify(firstState));
  check('Archivar actualiza el estado local', app.state.conversations.find(c => c.id === 'c2').archived === true);
  await app.sandbox.updateConversationStateUI('c2', { muted_until_unix: -1 });
  check('Silenciar siempre persiste muted_until_unix=-1', app.state.conversations.find(c => c.id === 'c2').muted_until_unix === -1);
  check('isConversationMuted detecta silencio forever', app.sandbox.isConversationMuted({ muted_until_unix: -1 }) === true);

  app.sandbox.openConversationMenu('c2');
  await app.sandbox.applyConversationMenuAction('clear');
  check('Vaciar chat llama clearConversation', app.calls.clearConversation.length === 1 && app.calls.clearConversation[0][0] === 'c2', JSON.stringify(app.calls.clearConversation));
  app.sandbox.openConversationMenu('c1');
  await app.sandbox.applyConversationMenuAction('delete');
  check('Eliminar chat llama deleteConversation y quita la conversación local', app.calls.deleteConversation.length === 1 && !app.state.conversations.some(c => c.id === 'c1'), JSON.stringify(app.calls.deleteConversation));

  // S3: búsqueda dentro del chat.
  app.state.activeConversationId = 'c2';
  app.state.messageCache.set('c2', { messages: [
    { id: 'm1', body: 'hola mundo' },
    { id: 'm2', body: 'otra cosa' },
    { id: 'm3', body: 'MUNDO entero' },
  ] });
  app.sandbox.openInChatSearch();
  const barBeforeSearch = String(app.documentStub.getElementById('in-chat-search-bar').innerHTML);
  app.sandbox.runInChatSearch('mundo');
  check('búsqueda en chat encuentra coincidencias sin distinguir mayúsculas', app.state.inChatSearch.matches.join(',') === 'm1,m3', JSON.stringify(app.state.inChatSearch));
  check('contador muestra 1/2', String(app.documentStub.getElementById('in-chat-search-counter').textContent) === '1/2', String(app.documentStub.getElementById('in-chat-search-counter').textContent));
  check('buscar no re-renderiza la barra (no se pierde el foco al escribir)', String(app.documentStub.getElementById('in-chat-search-bar').innerHTML) === barBeforeSearch);
  app.sandbox.stepInChatSearch(1);
  check('step avanza el índice y vuelve a 0 al final', app.state.inChatSearch.index === 1);
  app.sandbox.stepInChatSearch(1);
  check('step enrolla al inicio', app.state.inChatSearch.index === 0);
  app.sandbox.closeInChatSearch();
  check('cerrar búsqueda limpia el estado', app.state.inChatSearch.open === false && app.state.inChatSearch.matches.length === 0);

  check('cssEscapeId escapa comillas para selectores', app.sandbox.cssEscapeId('m"1') !== 'm"1', String(app.sandbox.cssEscapeId('m"1')));

  // S4: atajos de teclado.
  app.state.activeConversationId = 'c2';
  const ordered = app.sandbox.visibleConversationsForShortcuts().map(c => c.id);
  check('atajo Ctrl+1 ordena por actividad reciente', ordered[0] === 'c2' || ordered[0] === 'c4', JSON.stringify(ordered));
  const beforeId = app.state.activeConversationId;
  app.sandbox.cycleConversationShortcut(1);
  check('Alt+↓ cambia de conversación', app.state.activeConversationId !== beforeId, `${beforeId} -> ${app.state.activeConversationId}`);

  // S4: shell Tauri — ajustes (tray/GPU/idioma/timezone) y badge de no leídos.
  app.sandbox.applySettingsUI({ theme: 'dark', language: 'en', timezone: 'UTC', minimize_to_tray: true, start_minimized: false, show_unread_badge: true, hardware_acceleration: false });
  const lastShell = app.calls.applyShellSettings[app.calls.applyShellSettings.length - 1];
  check('applySettingsUI notifica applyShellSettings al shell', !!lastShell && lastShell[0].language === 'en' && lastShell[0].hardware_acceleration === false && lastShell[0].minimize_to_tray === true, JSON.stringify(app.calls.applyShellSettings));
  check('language se aplica al documento', app.documentStub.documentElement.lang === 'en', String(app.documentStub.documentElement.lang));
  const utcExpected = new Date(1700000000 * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  check('formatClockTime respeta la zona horaria configurada', app.sandbox.formatClockTime(1700000000) === utcExpected, `${app.sandbox.formatClockTime(1700000000)} != ${utcExpected}`);
  check('setUnreadBadge refleja el total de no leídos', app.calls.setUnreadBadge.some(call => call[0] === 2), JSON.stringify(app.calls.setUnreadBadge));

  finish();
})();
