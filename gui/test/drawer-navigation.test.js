// El drawer de detalles no debe quedar pegado al cambiar de vista (por ejemplo
// al abrir la administración con "+"), Escape sigue cerrandolo y el header del
// chat / panel recorta títulos largos sin solaparse.
// Ejecutar con: node test/drawer-navigation.test.js

const fs = require('fs');
const path = require('path');
const { createHarness, createChecker } = require('./dom-harness');

const accounts = [
  { id: 'acc-wa', provider: 'whatsapp', label: 'WA Personal', identifier: '+5491100000001', status: 'connected' },
];
const contacts = [
  {
    id: 'c-1',
    display_name: 'Juan Pérez',
    phone: '+5491100000001',
    channels: [{ id: 'ch-1', provider: 'whatsapp', remote_id: '5491100000001', handle: '', account_id: 'acc-wa' }],
  },
];
const conversations = [
  { id: 'conv-dm', contact_id: 'c-1', title: 'Juan Pérez', provider: 'whatsapp', is_group: false, active_channel_id: 'ch-1', last_message_at_unix: 3000, unread_count: 0, last_message_preview: 'hola' },
];

(async () => {
  const app = createHarness({ conversations, contacts, accounts });
  await app.start();

  const { check, finish } = createChecker();
  const el = app.el;
  const tick = () => new Promise(r => setTimeout(r, 15));
  const drawerHidden = () => el.chatInfoDrawer.classList.contains('hidden');

  await app.selectConversation('conv-dm');
  el.btnChatInfo.click();
  await tick();
  check('el header abre el drawer de detalles', app.state.infoPanel.open === true && !drawerHidden());

  // Cambiar a la vista de administración (botón "+") debe cerrar el drawer
  el.btnOpenAccounts.click();
  await tick();
  check('abrir administración con "+" cierra el drawer', app.state.infoPanel.open === false, JSON.stringify(app.state.infoPanel));
  check('el drawer queda oculto tras navegar', drawerHidden());
  check('la vista de administración quedó activa', app.documentStub.getElementById('view-accounts').classList.contains('active'));

  // Escape sigue cerrando el drawer abierto
  await app.selectConversation('conv-dm');
  el.btnChatInfo.click();
  await tick();
  check('el drawer vuelve a abrirse', app.state.infoPanel.open === true && !drawerHidden());
  app.fireWindowEvent('keydown', { key: 'Escape' });
  check('Escape sigue cerrando el drawer', app.state.infoPanel.open === false && drawerHidden());

  // Cerrar un panel de administración con el filtro de cuenta activo conserva el filtro y su pill
  el.accountsPills.children[0].click();
  await tick();
  check('el filtro de cuenta quedó activo', app.state.activeAccountId === 'acc-wa', String(app.state.activeAccountId));
  el.btnOpenAccounts.click();
  await tick();
  check('la vista de administración está activa antes de cerrar', app.documentStub.getElementById('view-accounts').classList.contains('active'));
  app.closeSidePanelToChat();
  await tick();
  check('cerrar el panel vuelve al chat y conserva el filtro de cuenta',
    app.state.activeAccountId === 'acc-wa' && !el.tabAllConvs.classList.contains('active'), String(app.state.activeAccountId));
  check('la pill de la cuenta sigue marcada como activa', el.accountsPills.children[0].classList.contains('active'));

  // CSS: títulos largos con ellipsis y header de panel sin recorte
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8');
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
    return match ? match[1] : '';
  };
  const headerInfo = rule('.chat-header-info');
  const headerDetails = rule('.chat-header-details');
  const detailsH2 = rule('.chat-header-details h2') || rule('.chat-title-row h2');
  const subtitle = rule('.chat-subtitle');
  const panelH2 = rule('.panel-header h2');

  check('.chat-header-info puede encogerse', /min-width\s*:\s*0/.test(headerInfo), headerInfo);
  check('.chat-header-details recorta overflow', /min-width\s*:\s*0/.test(headerDetails) && /overflow\s*:\s*hidden/.test(headerDetails), headerDetails);
  check('el título del chat usa ellipsis', /text-overflow\s*:\s*ellipsis/.test(detailsH2) && /white-space\s*:\s*nowrap/.test(detailsH2) && /overflow\s*:\s*hidden/.test(detailsH2), detailsH2);
  check('.chat-subtitle usa ellipsis', /text-overflow\s*:\s*ellipsis/.test(subtitle) && /white-space\s*:\s*nowrap/.test(subtitle), subtitle);
  check('.panel-header h2 no agrega margen que recorte el título', /margin\s*:\s*0/.test(panelH2), panelH2);

  // Cableado real de .btn-close-panel y limpieza de .provider-pill (incluye el botón +)
  const wiring = createHarness({ conversations, contacts, accounts });
  const closeBtn = wiring.documentStub.createElement('button');
  closeBtn.classList.add('btn-close-panel');
  [wiring.el.tabAllConvs, wiring.el.btnOpenAccounts].forEach(p => p.classList.add('provider-pill'));
  const origQsa = wiring.documentStub.querySelectorAll.bind(wiring.documentStub);
  wiring.documentStub.querySelectorAll = (sel) => {
    if (sel === '.provider-pill') return [wiring.el.tabAllConvs, wiring.el.btnOpenAccounts, ...wiring.el.accountsPills.children];
    if (sel === '.btn-close-panel') return [closeBtn];
    if (sel === '.view-panel') return ['view-chat', 'view-accounts'].map(id => wiring.documentStub.getElementById(id));
    return origQsa(sel);
  };
  await wiring.start();
  await wiring.selectConversation('conv-dm');
  wiring.el.accountsPills.children[0].click();
  await tick();
  wiring.el.btnOpenAccounts.click();
  await tick();
  check('el botón + queda resaltado en la vista de administración', wiring.el.btnOpenAccounts.classList.contains('active'));
  closeBtn.click();
  await tick();
  check('click en .btn-close-panel quita .active de "+", conserva cuenta activa y no marca Todos',
    !wiring.el.btnOpenAccounts.classList.contains('active')
      && wiring.el.accountsPills.children[0].classList.contains('active')
      && !wiring.el.tabAllConvs.classList.contains('active')
      && wiring.state.activeAccountId === 'acc-wa');

  finish();
})();
